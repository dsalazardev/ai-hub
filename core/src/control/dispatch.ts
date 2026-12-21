import { flagString } from '../cli/args.js';
import type { CliContext, ParsedArgs } from '../cli/types.js';
import { loadManifestContext, type DispatchConfig, type ProjectManifest } from '../manifest/manifest.js';
import { updateManifestBlock } from '../manifest/write.js';
import { labelPermit } from './label-policy.js';
import { resealManifest } from './onboard.js';
import { adoptIssue, readRegistry } from './dispatch-registry.js';
import { JOB_NAME_MAX, profiles } from './profiles.js';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { defaultTrackerFetch, trackerFromHarness, type TrackerFetch } from './tracker.js';
import { hostGit, processAlive, runDispatcher, type DeliveryResult, type DispatchEnv } from './dispatch-engine.js';
import { DEFAULT_HARNESS_ORDER, HARNESS_DECLARATIONS, selectHarness, type DiscoveryDeps } from '../runner/discovery.js';
import { hostDiscoveryDeps } from '../runner/host.js';
import { dockerHost, isolationStatus, verifyIsolation, type ProbeEnvironment, type ProviderHost } from '../runner/isolation.js';
import { hostProbeEnvironment } from './isolation-probe.js';
import { verifyCanonicalContext } from '../runner/execution.js';
import { speckitEligible } from '../cli/orchestrate.js';

/**
 * `ai-hub control dispatch` (issue-driven-orchestration D1): despacho desde issues, opt-in por proyecto.
 * `--enable` / `--disable` / `--adopt <iid>` los ejecuta el propietario; sin bandera es la ejecución del job
 * `--no-agent`, determinista y sin LLM. Ningún camino de este módulo hace push, abre ni fusiona un cambio.
 */
export const DISPATCH_USAGE = '     ai-hub control dispatch [--enable | --disable | --adopt <iid> | --verify-isolation]';

/** Job del despacho de un proyecto: `<perfil>-dispatch-<proyecto>`, recortado a 63 como el del poll (H23). */
export function dispatchJobName(profile: string, projectId: string): string {
  const full = `${profile}-dispatch-${projectId}`;
  if (full.length <= JOB_NAME_MAX) {
    return full;
  }
  const hash = createHash('sha256').update(projectId).digest('hex').slice(0, 8);
  return `${full.slice(0, JOB_NAME_MAX - hash.length - 1).replace(/-+$/, '')}-${hash}`;
}

/** Script del despacho de un proyecto en `scripts/` del perfil de control. */
export function dispatchScriptName(projectId: string): string {
  return `control-dispatch-${projectId}.sh`;
}

/** Configuración efectiva del despacho; `null` si el proyecto no lo activó. */
export function dispatchConfig(manifest: ProjectManifest): (DispatchConfig & { since: string }) | null {
  const dispatch = manifest.control?.dispatch;
  return dispatch?.enabled === true && dispatch.since !== undefined ? { ...dispatch, since: dispatch.since } : null;
}

async function manifestOf(ctx: CliContext): Promise<ProjectManifest> {
  return (await loadManifestContext(ctx.root)).manifest;
}

/**
 * Escribe `control.dispatch` y re-sella `sync.lock.json` por la misma ruta que el paso de control (B2): sin el
 * sellado, doctor, drift y la comprobación del contexto canónico verían el lock vencido. Si el sellado falla, el
 * bloque anterior se restaura (y se vuelve a sellar) para no dejar el manifiesto presentado como cambiado.
 */
async function setDispatch(ctx: CliContext, next: (previous: DispatchConfig | undefined) => DispatchConfig): Promise<'written' | 'unchanged' | string> {
  let before: unknown;
  const update = await updateManifestBlock(ctx.root, 'control', (previous: unknown) => {
    const control = (typeof previous === 'object' && previous !== null ? previous : {}) as Record<string, unknown>;
    before = control.dispatch;
    return { ...control, dispatch: next(control.dispatch as DispatchConfig | undefined) };
  });
  if (update.state !== 'written' && update.state !== 'unchanged') {
    return `manifest.yaml no se pudo actualizar (${update.state})`;
  }
  try {
    await resealManifest(ctx.root, update.state);
  } catch (error) {
    if (update.state === 'written') {
      await updateManifestBlock(ctx.root, 'control', (previous: unknown) => {
        const control = { ...((typeof previous === 'object' && previous !== null ? previous : {}) as Record<string, unknown>) };
        if (before === undefined) {
          delete control.dispatch;
        } else {
          control.dispatch = before;
        }
        return control;
      });
      await resealManifest(ctx.root, 'written').catch(() => undefined);
    }
    return `lock_stale: sync.lock.json no se pudo sellar tras escribir manifest.yaml (${(error as Error).message}); el cambio de control.dispatch se revirtió`;
  }
  return update.state;
}

export interface DispatchDeps {
  now?: () => Date;
  trackerFetch?: TrackerFetch;
  discovery?: DiscoveryDeps;
  provider?: ProviderHost;
  probes?: (root: string) => Promise<ProbeEnvironment>;
  /** HOME real que la verificación comprueba intacto (pruebas: un directorio temporal). */
  realHome?: string;
  /** Piezas del motor sustituibles en pruebas (lanzamiento, entrega, git, contexto). */
  engine?: Partial<Pick<DispatchEnv, 'launch' | 'deliver' | 'git' | 'context' | 'alive' | 'host' | 'isolation' | 'project'>>;
}

/** Ruta del binario del paquete para los procesos hijos (runner y entrega). */
export function cliPath(): string {
  return fileURLToPath(new URL('../bin/ai-hub.js', import.meta.url));
}

/** Harness de escritura elegible para el despacho (modo escritura y Spec Kit, 5.9). */
/** Selección del harness de las ejecuciones despachadas: modo escritura y elegibilidad por Spec Kit (5.9). */
export function dispatchHarnessSelection(manifest: ProjectManifest, discovery: DiscoveryDeps): ReturnType<typeof selectHarness> {
  const order = manifest.runner?.order ?? [...DEFAULT_HARNESS_ORDER];
  return selectHarness(HARNESS_DECLARATIONS, discovery, order, 'write', { speckit: speckitEligible(manifest) });
}

export async function dispatchHarness(manifest: ProjectManifest, discovery: DiscoveryDeps): Promise<{ id: string; binary: string } | null> {
  const selection = await dispatchHarnessSelection(manifest, discovery);
  if (selection.selected === null) {
    return null;
  }
  const declaration = HARNESS_DECLARATIONS.find((item) => item.id === selection.selected?.id);
  return { id: selection.selected.id, binary: declaration?.binary ?? selection.selected.id };
}

/** Lanza el runner desacoplado (D7): el despachador no espera; el run se reconcilia en la siguiente invocación. */
export function spawnRunner(root: string, cli: string = cliPath()): DispatchEnv['launch'] {
  return (argv) => {
    const child = spawn(process.execPath, [cli, ...argv], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return { pid: child.pid ?? null };
  };
}

/** `ai-hub sync` en el worktree nuevo, como proceso aparte (la proyección del destino no viaja en git). */
export function spawnProjection(cli: string = cliPath()): DispatchEnv['project'] {
  return (worktree) =>
    new Promise((resolve) => {
      execFile(process.execPath, [cli, 'sync'], { cwd: worktree, windowsHide: true, timeout: 600_000 }, (error, _stdout, stderr) => {
        resolve(error ? { ok: false, detail: `ai-hub sync falló en el worktree: ${String(stderr).trim().split('\n').at(-1) ?? error.message}` } : { ok: true, detail: 'proyectado' });
      });
    });
}

/** Ejecuta `ai-hub delivery open <iid>` como proceso aparte (D11) y lee su última línea JSON. */
export function spawnDelivery(root: string, cli: string = cliPath()): DispatchEnv['deliver'] {
  return (iid) =>
    new Promise<DeliveryResult>((resolve) => {
      execFile(process.execPath, [cli, 'delivery', 'open', String(iid)], { cwd: root, windowsHide: true, timeout: 600_000 }, (_error, stdout) => {
        const last = String(stdout).trim().split('\n').at(-1) ?? '';
        try {
          const parsed = JSON.parse(last) as DeliveryResult;
          resolve({ ok: parsed.ok === true, reason: parsed.reason ?? null, changeRequest: typeof parsed.changeRequest === 'number' ? parsed.changeRequest : null });
        } catch {
          resolve({ ok: false, reason: 'delivery_failed', changeRequest: null });
        }
      });
    });
}

async function cmdVerifyIsolation(ctx: CliContext, manifest: ProjectManifest, deps: DispatchDeps, now: Date): Promise<number> {
  const harness = await dispatchHarness(manifest, deps.discovery ?? hostDiscoveryDeps());
  if (harness === null) {
    ctx.io.err('isolation_unverified: ningún harness con escritura verificada y Spec Kit en manifest.targets; no hay nada que verificar');
    return 1;
  }
  const outcome = await verifyIsolation(ctx.root, manifest, {
    host: deps.provider ?? dockerHost(),
    probes: deps.probes ?? hostProbeEnvironment,
    harness,
    now,
    ...(deps.realHome ? { realHome: deps.realHome } : {}),
  });
  if (outcome.state === 'verified') {
    const record = outcome.record;
    ctx.io.out(`aislamiento verificado para ${harness.id}: proveedor ${record.provider} ${record.providerVersion} · harness ${record.harnessVersion} · configHash ${record.configHash.slice(0, 12)}`);
    ctx.io.out('sondas: credential store centinela, push con control positivo fuera (solo store) y fallo dentro, lecturas negativas (.env de proyecto y de perfil), refs idénticas, sin centinelas en la salida, HOME y agente SSH reales intactos');
    ctx.io.out('riesgo residual: el proveedor no limita el egreso de red; el aislamiento cubre archivos y credenciales montadas, no servicios alcanzables por red (host o LAN)');
    return 0;
  }
  ctx.io.err(`${outcome.reason}: falló ${outcome.failed}: ${outcome.detail}`);
  ctx.io.err('el despacho sigue detenido (isolation_unverified): no se reclama, no se pide ni se lanza nada');
  return 1;
}

export async function cmdDispatch(args: ParsedArgs, ctx: CliContext, deps: DispatchDeps = {}): Promise<number> {
  const now = deps.now?.() ?? new Date();
  const enable = Boolean(args.flags.enable);
  const disable = Boolean(args.flags.disable);
  const verify = Boolean(args.flags['verify-isolation']);
  const adoptRaw = flagString(args, 'adopt');
  if ([enable, disable, verify, adoptRaw !== null].filter(Boolean).length > 1 || (args.flags.adopt !== undefined && (adoptRaw === null || !/^\d+$/.test(adoptRaw)))) {
    ctx.io.err(`--enable, --disable, --verify-isolation y --adopt <iid> no se combinan; --adopt necesita un número de issue\n${DISPATCH_USAGE.trim()}`);
    return 2;
  }
  const manifest = await manifestOf(ctx);
  if (manifest.control === undefined) {
    ctx.io.err('el despacho necesita manifest.control (ejecuta ai-hub init con el paso de control, o declara aprobadores y canal)');
    return 2;
  }
  if (verify) {
    return cmdVerifyIsolation(ctx, manifest, deps, now);
  }
  if (enable) {
    // B1 y 9.2: sin una política de etiquetas que permita escribir, el despacho no avanzaría nunca; no se activa.
    if (labelPermit(manifest).kind === 'withheld') {
      ctx.io.err(
        'label_update_unprotected: control.labels.mode no es unprotected y el tracker no ofrece actualización condicional; el despacho no se activa. Acción: declara control.labels.mode: unprotected en manifest.yaml (las transiciones mecánicas se escriben con relectura y nota) y repite --enable.',
      );
      return 2;
    }
    // `since` es la frontera de las issues que se reclaman solas: una vez fijada no se mueve, ni al repetir --enable
    // ni al reactivar tras --disable (las issues creadas entre medias siguen siendo elegibles).
    const state = await setDispatch(ctx, (previous) =>
      previous?.enabled === true && previous.since !== undefined ? previous : { ...(previous ?? {}), enabled: true, since: previous?.since ?? now.toISOString() },
    );
    if (state !== 'written' && state !== 'unchanged') {
      ctx.io.err(state);
      return 1;
    }
    const since = (await manifestOf(ctx)).control?.dispatch?.since ?? now.toISOString();
    const job = dispatchJobName(profiles(manifest).control, manifest.project.id);
    ctx.io.out(`despacho activado: control.dispatch.enabled = true · since ${since}${state === 'unchanged' ? ' (ya estaba activado)' : ''}`);
    ctx.io.out(`ai-hub control enroll --yes creará el job ${job} (script ${dispatchScriptName(manifest.project.id)}).`);
    ctx.io.out('Las issues anteriores a since o sin fecha no se despachan solas: adóptalas con ai-hub control dispatch --adopt <iid>.');
    return 0;
  }
  if (disable) {
    const state = await setDispatch(ctx, (previous) => ({ ...(previous ?? {}), enabled: false }));
    if (state !== 'written' && state !== 'unchanged') {
      ctx.io.err(state);
      return 1;
    }
    ctx.io.out('despacho desactivado: no habrá reclamos, peticiones ni lanzamientos nuevos; un run ya arrancado sigue hasta su fin.');
    return 0;
  }
  if (adoptRaw !== null) {
    const iid = Number.parseInt(adoptRaw, 10);
    try {
      const outcome = await adoptIssue(ctx.root, manifest.project.id, iid, now);
      ctx.io.out(
        outcome === 'adopted'
          ? `#${iid} adoptada: el despacho la reclamará como si se hubiera creado después de since; la issue no se modificó.`
          : `#${iid} ya estaba adoptada; nada cambió.`,
      );
      return 0;
    } catch (error) {
      ctx.io.err(`dispatch_registry: ${(error as Error).message}`);
      return 1;
    }
  }
  // Ejecución del job: sin activar, silencio total (ni tracker ni archivos).
  if (dispatchConfig(manifest) === null) {
    return 0;
  }
  const registry = await readRegistry(ctx.root);
  if (!registry.ok) {
    ctx.io.out(`[ai-hub] despacho detenido (${registry.reason}): ${registry.detail}`);
    return 1;
  }
  const discovery = deps.discovery ?? hostDiscoveryDeps();
  const provider = deps.provider ?? dockerHost();
  // D18 fail-closed: sin un proveedor de aislamiento verificado no se reclama, no se pide ni se lanza nada.
  const isolation: DispatchEnv['isolation'] =
    deps.engine?.isolation ??
    (async () => {
      const harness = await dispatchHarness(manifest, discovery);
      harnessId = harness?.id ?? null;
      if (harness === null) {
        return { verified: false, pieces: ['harness'], detail: 'ningún harness con escritura verificada y Spec Kit en manifest.targets' };
      }
      const status = await isolationStatus(ctx.root, manifest, provider, harness);
      return status.verified ? { verified: true } : { verified: false, pieces: status.pieces, detail: status.detail };
    });
  let tracker;
  try {
    tracker = await trackerFromHarness(ctx.root, manifest, deps.trackerFetch ?? defaultTrackerFetch);
  } catch (error) {
    ctx.io.out(`[ai-hub] despacho detenido (configuration): ${(error as Error).message}`);
    return 1;
  }
  // 8.11: el contexto canónico se comprueba contra el harness de escritura que lanzará el run, no contra el primer
  // destino del manifiesto; el runner recibe el mismo destino con --target.
  let harnessId: string | null = null;
  const harnessOnce = async (): Promise<string | null> => (harnessId ??= (await dispatchHarness(manifest, discovery))?.id ?? null);
  const context: DispatchEnv['context'] = async (worktree) => {
    const target = await harnessOnce();
    return target === null
      ? { ok: false, reason: 'unknown_target', detail: 'ningún harness con escritura verificada y Spec Kit en manifest.targets' }
      : verifyCanonicalContext({ worktree, project: manifest.project.id, target });
  };
  const runner = deps.engine?.launch ?? spawnRunner(ctx.root);
  const outcome = await runDispatcher({
    root: ctx.root,
    manifest,
    now,
    tracker,
    git: deps.engine?.git ?? hostGit,
    isolation,
    project: deps.engine?.project ?? spawnProjection(),
    context: deps.engine?.context ?? context,
    launch: (argv) => runner(harnessId !== null && !argv.includes('--target') ? [...argv, '--target', harnessId] : argv),
    deliver: deps.engine?.deliver ?? spawnDelivery(ctx.root),
    alive: deps.engine?.alive ?? processAlive,
    host: deps.engine?.host ?? os.hostname(),
  });
  if (outcome.message !== null) {
    ctx.io.out(outcome.message);
  }
  return outcome.code;
}
