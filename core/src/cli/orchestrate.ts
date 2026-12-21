import fs from 'node:fs/promises';
import path from 'node:path';
import { invalidEffect } from '../control/dispatch-effects.js';
import { removeTaskFile, taskSha256 } from '../control/dispatch-task.js';
import { readRequests, type ExecutionRequest } from '../control/requests.js';
import { readAssociations } from '../delivery/association.js';
import { readHarnessEnv } from '../env/dotenv.js';
import { loadManifestContext, type ProjectManifest } from '../manifest/manifest.js';
import { DEFAULT_HARNESS_ORDER, HARNESS_DECLARATIONS, describeNoCandidate, selectHarness, type DiscoveryDeps } from '../runner/discovery.js';
import { hostDiscoveryDeps } from '../runner/host.js';
import { dockerHost, isolationStatus, prepareWorkspace, type ProviderHost } from '../runner/isolation.js';
import { verifyCanonicalContext } from '../runner/execution.js';
import { executeGrantedRun, processLauncher, recordLaunchRefusal, targetFor, type ExecutionDeps, type ExecutionOutcome } from '../runner/orchestrate.js';
import { TARGETS, isToolId } from '../sync/targets.js';
import { featureSeal, featureSealAtRef } from '../speckit/seal.js';
import { LOCK_PATH, readLock } from '../sync/lock.js';
import { flagString } from './args.js';
import type { CliContext, ParsedArgs } from './types.js';

/** 8.12: borra un espacio aislado que no llegó a prepararse (el runner no escribe en disco, R-103). */
async function discardWorkspace(workspace: string): Promise<void> {
  await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

const USAGE = [
  'uso: ai-hub orchestrate discover [--json]',
  '     ai-hub orchestrate run --grant <id> --task-file <archivo> [--task-file-consume] [--target <destino>] [--feature specs/<NNN-slug>] [--json]',
].join('\n');

/** Dependencias inyectables (pruebas): descubrimiento, lanzador y proveedor; por defecto, los reales. */
export interface OrchestrateDeps {
  discovery?: DiscoveryDeps;
  launch?: ExecutionDeps['launch'];
  lockFresh?: (worktree: string) => Promise<boolean>;
  now?: () => Date;
  provider?: ProviderHost;
  /** Directorio padre de los espacios aislados (pruebas). */
  workspaceParent?: string;
  /** Punto de prueba: tras leer y comprobar el task file y antes de consumir la concesión (caída simulada). */
  beforeConsume?: () => Promise<void> | void;
}

let deps: OrchestrateDeps = {};
export function setOrchestrateDeps(next: OrchestrateDeps): void {
  deps = next;
}

/** Una etapa con Spec Kit solo elige harnesses cuyo destino nativo lo proyecta y está en `manifest.targets` (5.9). */
export function speckitEligible(manifest: ProjectManifest): (id: string) => boolean {
  return (id) => isToolId(id) && TARGETS[id].speckit !== null && manifest.targets.includes(id);
}

/** Sello de una concesión: desde la rama de la asociación concedida (5.10) o, sin asociación, desde el checkout. */
async function grantSeal(root: string, grant: ExecutionRequest, feature: string | null): Promise<string | null> {
  if (feature === null) {
    return null;
  }
  const association = Object.values(await readAssociations(root)).find((item) => item.iid === grant.iid && item.worktree === grant.worktree);
  try {
    return association ? await featureSealAtRef(root, association.branch, feature) : await featureSeal(root, feature);
  } catch {
    return null;
  }
}

/** Ruta de la proyección relativa y sin escapes: sin absolutas, sin `..`, sin `\\` ni unidades. */
function safeRelative(file: string): boolean {
  return file !== '' && !path.isAbsolute(file) && !/^[A-Za-z]:/.test(file) && !file.includes('\\') && !file.split('/').some((part) => part === '' || part === '.' || part === '..');
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * La proyección del destino (reglas, agentes, skills y los comandos de Spec Kit) está ignorada en git y no viaja en el
 * clon: se copia del worktree al espacio aislado. Es la canónica del worktree, fail-closed (D18, 8.12): el lock de sync
 * tiene que leerse; cada fuente tiene que existir; ningún destino puede salir del espacio (ni por `..` ni por un enlace
 * versionado en la rama); y el destino se sobrescribe aunque la rama traiga un archivo con ese nombre. El lock también
 * se copia, así que la verificación posterior del contexto compara la proyección con el mismo lock del worktree; la
 * función devuelve cómo restaurar el lock de la rama (o quitarlo si la rama no lo tenía), que se llama tras verificar
 * para que el lock no cuente como un cambio sin confirmar del run.
 */
export async function copyProjection(worktree: string, workspace: string): Promise<() => Promise<void>> {
  const lock = await readLock(worktree);
  if (lock === null) {
    throw new Error(`projection_missing: el worktree no tiene ${LOCK_PATH}`);
  }
  const root = await fs.realpath(workspace);
  const lockTarget = path.join(root, LOCK_PATH);
  const branchLock = await fs.lstat(lockTarget).then(
    (stat) => (stat.isFile() ? fs.readFile(lockTarget) : null),
    () => null,
  );
  const restore = async (): Promise<void> => {
    if (branchLock === null) {
      await fs.rm(lockTarget, { force: true });
    } else {
      await fs.writeFile(lockTarget, branchLock);
    }
  };
  for (const file of [...Object.keys(lock.files), LOCK_PATH]) {
    if (!safeRelative(file)) {
      throw new Error(`projection_unsafe: ${file} no es una ruta relativa del proyecto`);
    }
    const from = path.join(worktree, ...file.split('/'));
    const source = await fs.lstat(from).catch(() => null);
    if (source === null || !source.isFile()) {
      throw new Error(`projection_missing: falta la fuente ${file} en el worktree (ejecuta ai-hub sync)`);
    }
    const to = path.join(root, ...file.split('/'));
    if (!inside(root, to)) {
      throw new Error(`projection_unsafe: ${file} sale del espacio aislado`);
    }
    await fs.mkdir(path.dirname(to), { recursive: true });
    // Un directorio intermedio versionado como enlace podría sacar la copia del espacio: se comprueba la ruta real.
    if (!inside(root, path.join(await fs.realpath(path.dirname(to)), path.basename(to)))) {
      throw new Error(`projection_unsafe: ${file} resuelve fuera del espacio aislado`);
    }
    const existing = await fs.lstat(to).catch(() => null);
    if (existing !== null && !existing.isFile()) {
      // Un enlace o un directorio versionado con el nombre de la proyección se reemplaza, nunca se sigue.
      await fs.rm(to, { recursive: true, force: true });
    }
    await fs.copyFile(from, to);
  }
  return restore;
}

function report(ctx: CliContext, args: ParsedArgs, outcome: ExecutionOutcome): number {
  if (args.flags.json) {
    ctx.io.out(JSON.stringify(outcome, null, 2));
  } else if (outcome.state === 'completed') {
    ctx.io.out(`run ${outcome.run}: ${outcome.harness} terminó; cierre ${outcome.accepted ? `aceptado (${outcome.closing})` : `no aceptado (${outcome.closing})`}`);
  } else if (outcome.state === 'held') {
    ctx.io.out(`run ${outcome.run}: ${outcome.harness} falló tras arrancar; retenido para reconciliar (reconcile_required)`);
  } else if (outcome.state === 'exhausted') {
    ctx.io.out(`run ${outcome.run}: ningún harness arrancó (${outcome.detail})`);
  } else {
    ctx.io.err(`orchestrate: ${outcome.reason}: ${outcome.detail}`);
  }
  return outcome.state === 'completed' && outcome.accepted ? 0 : 1;
}

/**
 * `ai-hub orchestrate` (#11-C1, R-091–R-103): punto de entrada del runner. `discover` informa presencia, compatibilidad y
 * operabilidad de cada harness sin leer credenciales; `run` ejecuta una concesión aprobada del registro de control con
 * el harness elegido por el orden configurado (`manifest.runner.order`), con lock, contexto canónico, fallback solo
 * antes del arranque y cierre vinculado al run. Nunca aprueba: sin concesión aprobada no se ejecuta nada.
 *
 * `--task-file-consume` es la ejecución despachada (issue-driven-orchestration D10, D18, D21): lee el task file, comprueba
 * su SHA-256 contra el vinculado (`grant_task`), exige el vocabulario cerrado de efectos y el proveedor de aislamiento
 * verificado, consume la concesión, registra el run y solo entonces borra el archivo. Un fallo antes del registro deja
 * el archivo y la concesión intactos.
 */
export async function cmdOrchestrate(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [sub] = args.positionals;
  const { manifest } = await loadManifestContext(ctx.root);
  const order = manifest.runner?.order ?? [...DEFAULT_HARNESS_ORDER];
  const discovery = deps.discovery ?? hostDiscoveryDeps();
  if (sub === 'discover') {
    const selection = await selectHarness(HARNESS_DECLARATIONS, discovery, order);
    if (args.flags.json) {
      ctx.io.out(JSON.stringify({ order, eligible: selection.eligible, skipped: selection.skipped }, null, 2));
    } else {
      for (const item of selection.eligible) {
        ctx.io.out(`[OK]   ${item.id} ${item.version ?? '?'}: operativo y compatible`);
      }
      for (const item of selection.skipped) {
        ctx.io.out(`[--]   ${item.id}: ${item.reason}`);
      }
      ctx.io.out(selection.selected ? `seleccionado: ${selection.selected.id}` : 'ningún harness elegible');
    }
    return selection.selected ? 0 : 1;
  }
  if (sub !== 'run') {
    ctx.io.err(USAGE);
    return 2;
  }
  const grantId = flagString(args, 'grant');
  const taskFile = flagString(args, 'task-file');
  if (!grantId || !taskFile) {
    ctx.io.err(USAGE);
    return 2;
  }
  const grant = (await readRequests(ctx.root))[grantId];
  if (grant === undefined) {
    ctx.io.err(`orchestrate: la concesión ${grantId.slice(0, 8)} no está en el registro de control; no se ejecuta nada`);
    return 1;
  }
  const feature = flagString(args, 'feature');
  if (grant.seal !== null && feature === null) {
    ctx.io.err('orchestrate: la concesión está ligada a un sello; indica --feature specs/<NNN-slug> para recalcularlo');
    return 2;
  }
  const now = deps.now?.() ?? new Date();
  const approvers = manifest.control?.approvers ?? [];
  const timeoutMs = (manifest.runner?.timeoutMinutes ?? grant.limits.maxMinutes) * 60_000;
  const consume = Boolean(args.flags['task-file-consume']);
  const file = path.resolve(ctx.cwd, taskFile);
  const stripKeys = Object.keys((await readHarnessEnv(ctx.root)) ?? {});
  const claimBase = { iid: grant.iid, grantId, project: grant.project, worktree: grant.worktree, effects: grant.effects, approvers, now };
  const explicitTarget = flagString(args, 'target') ?? undefined;
  const base = {
    root: ctx.root,
    contextProject: manifest.project.id,
    worktreePath: path.resolve(ctx.root, grant.worktree),
    // El contexto se verifica contra el destino del harness seleccionado (lo resuelve el runner); `--target` solo puede
    // confirmarlo, y el primero de `manifest.targets` vale solo para un harness sin destino nativo.
    ...(explicitTarget !== undefined ? { target: explicitTarget } : {}),
    ...(manifest.targets[0] !== undefined ? { defaultTarget: manifest.targets[0] } : {}),
    order,
    now,
  };
  if (!consume && grant.taskSha256 !== undefined) {
    // D10, D21: una concesión despachada (con task file vinculado) solo se ejecuta por --task-file-consume, con el
    // aislamiento verificado y todas sus comprobaciones. Sin la bandera no se consume, no se lanza y no se registra.
    ctx.io.err('orchestrate: task_file_consume_required: la concesión es de un despacho (tiene task file vinculado); ejecútala con --task-file-consume. No se consume ni se lanza nada');
    return 1;
  }
  if (!consume) {
    const task = await fs.readFile(file, 'utf8');
    const outcome = await executeGrantedRun(
      { ...base, claim: { ...claimBase, seal: await grantSeal(ctx.root, grant, feature) }, task },
      {
        declarations: HARNESS_DECLARATIONS,
        discovery,
        launch: deps.launch ?? processLauncher(HARNESS_DECLARATIONS, discovery.resolveBinary, timeoutMs, { stripKeys }),
        ...(deps.lockFresh ? { context: { lockFresh: deps.lockFresh } } : {}),
      },
    );
    return report(ctx, args, outcome);
  }
  // Ejecución despachada: cada rechazo previo al consumo deja el archivo y la concesión intactos y queda registrado
  // para que el despachador lo clasifique (D12).
  const refuse = async (reason: string, detail: string): Promise<number> => {
    await recordLaunchRefusal(ctx.root, grantId, reason, now);
    return report(ctx, args, { state: 'refused', reason, detail, run: null });
  };
  // D21 paso 1: leer el archivo entero en memoria.
  let task: string;
  try {
    task = await fs.readFile(file, 'utf8');
  } catch {
    return refuse('task_file_missing', `el task file ${taskFile} no existe; la concesión sigue aprobada y sin consumir`);
  }
  // D21 paso 2: su SHA-256 es el vinculado en la concesión.
  if (grant.taskSha256 === undefined || taskSha256(task) !== grant.taskSha256) {
    return refuse('grant_task', 'el contenido del task file no es el que vincula la concesión; no se consume');
  }
  const invalid = invalidEffect(grant.effects);
  if (invalid !== null) {
    return refuse('effects_invalid', `efecto fuera del vocabulario cerrado: ${invalid}`);
  }
  const association = Object.values(await readAssociations(ctx.root)).find((item) => item.iid === grant.iid && item.worktree === grant.worktree);
  if (association === undefined) {
    return refuse('grant_scope', `#${grant.iid}: la concesión no corresponde a la asociación de la issue`);
  }
  const selection = await selectHarness(HARNESS_DECLARATIONS, discovery, order, 'write', { speckit: speckitEligible(manifest) });
  if (selection.selected === null) {
    return refuse('no_eligible_harness', describeNoCandidate(selection.skipped));
  }
  const selected = selection.selected.id;
  const declaration = HARNESS_DECLARATIONS.find((item) => item.id === selected);
  const provider = deps.provider ?? dockerHost();
  const isolation = await isolationStatus(ctx.root, manifest, provider, { id: selection.selected.id, binary: declaration?.binary ?? selection.selected.id });
  if (!isolation.verified) {
    return refuse('isolation_unverified', isolation.detail);
  }
  const config = manifest.control?.dispatch?.isolation;
  if (config === undefined) {
    return refuse('isolation_unverified', 'sin proveedor declarado');
  }
  let seal: string | null = null;
  if (feature !== null) {
    try {
      seal = await featureSealAtRef(ctx.root, association.branch, feature);
    } catch {
      seal = null;
    }
  }
  await deps.beforeConsume?.();
  const outcome = await executeGrantedRun(
    { ...base, claim: { ...claimBase, seal }, task },
    {
      declarations: HARNESS_DECLARATIONS,
      discovery,
      selection,
      launch:
        deps.launch ??
        processLauncher(HARNESS_DECLARATIONS, discovery.resolveBinary, timeoutMs, {
          mode: 'write',
          stripKeys,
          wrap: ({ binary, args: harnessArgs, cwd }) => provider.harnessCommand(config, { workspace: cwd, binary, args: harnessArgs }),
        }),
      ...(deps.lockFresh ? { context: { lockFresh: deps.lockFresh } } : {}),
      // D21 pasos 4 y 5: el run ya consta en el índice; se borra el archivo y se prepara el espacio aislado. Un fallo
      // de la preparación, de la proyección o del contexto borra el espacio y lo devuelve al runner, que cierra el run
      // como `workspace_unprepared` sin lanzar nada.
      afterRegistered: async (run) => {
        await removeTaskFile(file);
        const worktreePath = path.resolve(ctx.root, association.worktree);
        const prepared = await prepareWorkspace(worktreePath, association.branch, run, {
          ...(deps.workspaceParent ? { parent: deps.workspaceParent } : {}),
          discard: discardWorkspace,
        });
        try {
          const restoreLock = await copyProjection(worktreePath, prepared.workspace);
          const target = targetFor(selected, base);
          if (!target.ok) {
            throw new Error(`${target.reason}: ${target.detail}`);
          }
          const context = await verifyCanonicalContext(
            { worktree: prepared.workspace, project: manifest.project.id, target: target.target },
            deps.lockFresh ? { lockFresh: deps.lockFresh } : {},
          );
          if (!context.ok) {
            throw new Error(`${context.reason}: ${context.detail}`);
          }
          await restoreLock();
        } catch (error) {
          await discardWorkspace(prepared.workspace).catch(() => undefined);
          throw error;
        }
        return { cwd: prepared.workspace, index: { workspace: prepared.workspace, startHead: prepared.head } };
      },
    },
  );
  if (outcome.state === 'refused') {
    await recordLaunchRefusal(ctx.root, grantId, outcome.reason, now);
  }
  return report(ctx, args, outcome);
}
