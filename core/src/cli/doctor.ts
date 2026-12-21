import fs from 'node:fs/promises';
import { checkPendingProposals, listProposals } from '../writes/proposals.js';
import { checkSensitiveCopies } from '../writes/sensitive-copies.js';
import { checkCompatibility } from '../harness/compat.js';
import { checkLeftovers } from '../writes/leftovers.js';
import { checkReadCoverage } from '../harness/guards/adapters/read-coverage.js';
import { advisorDoctor } from '../advisor/doctor.js';
import { describeLimit, verificationLimits } from '../harness/limits.js';
import { profiles, projectHostNames } from '../control/profiles.js';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readAiHubRc } from '../paths.js';
import { auditSelection } from '../catalog.js';
import { ENGINE_COUNTS, ENGINE_LANES } from '../engine/engine.js';
import {
  formatFinding,
  scanCatalogReferences,
  scanCoupling,
  scanLegacyArtifacts,
  scanReservedNamespace,
  scanRetiredStates,
} from '../engine/gates.js';
import {
  checkInventory,
  loadManifestContext,
  type ProjectManifest,
} from '../manifest/manifest.js';
import type { EngineManifest } from '../engine/engine.js';
import type { ResolvedPreset } from '../presets/resolve.js';
import { checkLock, runSync } from '../sync/sync.js';
import { CONTEXT_RELATIVE, contextHash } from './context.js';
import { TARGETS, TOOL_IDS, isToolId } from '../sync/targets.js';
import { sourceCheckout } from './source.js';
import { speckitDoctorChecks, speckitNotApplicable } from '../speckit/doctor.js';
import type { CliContext } from './types.js';
import { missingClaudeHooks } from '../sync/hooks.js';
import { checkAgentCapabilities } from '../agents/doctor.js';
import { checkEnvIgnored, checkEnvKeys, checkTrackerProject, checkTrackerScope, checkTrackerToken, type EnvDoctorOptions } from '../env/doctor.js';
import { checkControl, checkControlDispatch, checkControlLabels, checkControlScripts, checkControlWebhook } from '../control/doctor.js';
import { hermesHome, resolveHermes } from '../control/hermes.js';
import { contextHost } from '../control/onboard-step.js';
import { controlSettings } from '../control/ledger.js';

export interface DoctorCheck {
  id: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  root: string;
  source: string;
  checks: DoctorCheck[];
  ok: boolean;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** Presupuesto del AGENTS.md raíz (E2): por encima, doctor avisa. */
export const AGENTS_MD_BUDGET = 32 * 1024;
const COUPLING_FILE = path.join(__dirname, '..', '..', 'engine', 'coupling.json');

interface CouplingRules {
  terms: string[];
  legacySkillPrefix: string;
}

async function couplingRules(): Promise<CouplingRules> {
  const raw = await fs.readFile(COUPLING_FILE, 'utf8').catch(() => '{"terms":[],"legacySkillPrefix":""}');
  const parsed = JSON.parse(raw) as { terms?: unknown; legacySkillPrefix?: unknown };
  return {
    terms:
      Array.isArray(parsed.terms) && parsed.terms.every((term) => typeof term === 'string')
        ? (parsed.terms as string[])
        : [],
    legacySkillPrefix:
      typeof parsed.legacySkillPrefix === 'string' ? parsed.legacySkillPrefix : '',
  };
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

function gitOutput(root: string, args: string[]): { status: number; text: string } {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    shell: false,
  });
  return {
    status: result.status ?? 1,
    text: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(),
  };
}

function versionedDestinations(root: string): { applicable: boolean; tracked: string[] } {
  const inside = gitOutput(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.text !== 'true') {
    return { applicable: false, tracked: [] };
  }
  const listed = gitOutput(root, [
    'ls-files',
    '--',
    '.claude',
    '.opencode',
    '.pi',
    '.cursor',
    '.github/skills',
    '.github/agents',
    '.github/instructions',
    '.mcp.json',
    '.cursor/mcp.json',
    '.vscode/mcp.json',
    'opencode.json',
  ]);
  if (listed.status !== 0) {
    return { applicable: false, tracked: [] };
  }
  return {
    applicable: true,
    tracked: listed.text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== ''),
  };
}

export interface DoctorOptions extends EnvDoctorOptions {}

export async function diagnose(ctx: CliContext, options: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (id: string, ok: boolean, detail: string): void => {
    checks.push({ id, ok, detail });
  };
  const source = await sourceCheckout(ctx.root);

  let manifest: ProjectManifest | null = null;
  let engine: EngineManifest | null = null;
  let preset: ResolvedPreset | null = null;
  try {
    const context = await loadManifestContext(ctx.root);
    manifest = context.manifest;
    engine = context.engine;
    preset = context.preset;
    add('manifest', true, `manifest.yaml válido (proyecto ${manifest.project.id})`);
  } catch (error) {
    add('manifest', false, error instanceof Error ? error.message : String(error));
  }

  if (manifest && engine && preset) {
    add('preset', true, `${manifest.preset.id}@${manifest.preset.version} (${manifest.preset.source})`);
    add(
      'engine:roles',
      engine.roles.length === ENGINE_COUNTS.roles,
      `${engine.roles.length}/${ENGINE_COUNTS.roles}`,
    );
    add(
      'engine:commands',
      engine.commands.length === ENGINE_COUNTS.commands,
      `${engine.commands.length}/${ENGINE_COUNTS.commands}`,
    );
    add(
      'engine:labels',
      engine.labels.length === ENGINE_COUNTS.labels,
      `${engine.labels.length}/${ENGINE_COUNTS.labels}`,
    );
    for (const [lane, expected] of Object.entries(ENGINE_LANES)) {
      const actual = engine.commands.filter((command) => command.lane === lane).length;
      add(`lane:${lane}`, actual === expected, `${actual}/${expected}`);
    }

    const unknownTargets = manifest.targets.filter((target) => !isToolId(target));
    add(
      'targets:declared',
      unknownTargets.length === 0,
      unknownTargets.length === 0
        ? manifest.targets.join(', ')
        : `desconocidos: ${unknownTargets.join(', ')}`,
    );
    add(
      'targets:registry',
      TOOL_IDS.length >= 5,
      `${TOOL_IDS.length} destinos por defecto (${TOOL_IDS.join(', ')}) + codex opt-in`,
    );
    // advisor-shared-token-and-codex-init D7: con codex declarado, una fila informativa (nunca falla) con sus límites.
    if (manifest.targets.includes('codex')) {
      add('targets:codex', true, 'codex declarado (opt-in): sin hooks, sin Spec Kit (sus pasos van en otro cliente o por la CLI) y capacidades de agente no aplicadas; instrucciones en AGENTS.md');
    }
    add('policy:trunk', true, manifest.policy.trunk);
    add('policy:guardMode', true, manifest.policy.guardMode);
    add(
      'policy:optOuts',
      true,
      manifest.policy.optOuts.length === 0
        ? 'ninguno'
        : `opt-outs activos: ${manifest.policy.optOuts.join(', ')}`,
    );

    const audit = await auditSelection(ctx.root, manifest, preset, engine);
    const missingProjectSkills = audit.missing
      .filter((item) => item.startsWith('skill:'))
      .map((item) => item.slice('skill:'.length));
    add(
      'skills',
      missingProjectSkills.length === 0,
      missingProjectSkills.length === 0
        ? `${manifest.skills.publish.length} skills de proyecto + ${engine.commands.length} comandos Spec Kit (${audit.modes.skills})`
        : missingProjectSkills.map((id) => `${id} -> ${manifest.skills.source}`).join(', '),
    );
    const missingAgents = audit.missing
      .filter((item) => item.startsWith('agent:'))
      .map((item) => item.slice('agent:'.length));
    add(
      'agents',
      missingAgents.length === 0,
      missingAgents.length === 0
        ? `${manifest.agents.publish.length} agentes (${audit.modes.agents})`
        : `faltan: ${missingAgents.join(', ')}`,
    );
    const missingRules = audit.missing
      .filter((item) => item.startsWith('rule:'))
      .map((item) => item.slice('rule:'.length));
    add(
      'rules',
      missingRules.length === 0,
      missingRules.length === 0
        ? `${manifest.rules.publish.length + 1} reglas universales (${audit.modes.rules})`
        : `faltan: ${missingRules.join(', ')}`,
    );
    const primaryError =
      audit.errors.find((error) => error.includes('publish editado')) ?? audit.errors[0];
    add(
      'completeness',
      audit.errors.length === 0,
      audit.errors.length === 0
        ? `skills=${audit.modes.skills} agents=${audit.modes.agents} rules=${audit.modes.rules}`
        : primaryError,
    );
    if (Object.values(audit.modes).includes('full')) {
      add(
        'full',
        true,
        audit.warnings.length > 0 ? audit.warnings.join('; ') : 'catálogo al día',
      );
    }
    if (!manifest.mcp) {
      add('mcp', true, 'MCP: no configurado');
    } else {
      const direct = path.join(ctx.root, manifest.mcp.source);
      const project = path.join(ctx.root, '.ai-hub', path.basename(manifest.mcp.source));
      const present = (await exists(direct)) || (await exists(project));
      add('mcp', present, present ? `MCP configurado (${manifest.mcp.source})` : `MCP: falta ${manifest.mcp.source}`);
    }

    const speckitChecks = source.isSource
      ? speckitNotApplicable()
      : await speckitDoctorChecks(ctx.root, manifest, engine, ctx.exec);
    for (const check of speckitChecks) {
      add(check.id, check.ok, check.detail);
    }

    if (source.isSource) {
      const required = ['dist', 'schema', 'manifest.json', 'engine', 'presets', 'rules', 'agents', 'skills'];
      const missing = required.filter((entry) => !source.files.includes(entry));
      add(
        'package:files',
        missing.length === 0,
        missing.length === 0 ? required.join(', ') : `faltan: ${missing.join(', ')}`,
      );
      add(
        'package:entry',
        await exists(path.join(ctx.root, 'core', 'dist', 'bin', 'ai-hub.js')),
        'core/dist/bin/ai-hub.js',
      );
      add(
        'engine:source-layout',
        (await exists(path.join(ctx.root, 'core', 'agents'))) &&
          (await exists(path.join(ctx.root, 'core', 'presets'))) &&
          (await exists(path.join(ctx.root, 'core', 'skills', 'shared'))),
        'core/agents + core/presets + core/skills',
      );
      for (const id of ['env:ignored', 'env:keys', 'tracker:token', 'control', 'control:webhook']) {
        add(id, true, 'no aplica en el checkout del motor');
      }
    } else {
      // G-01: hooks REALES (ejecutables) por destino; la regla en prosa no cuenta como hook.
      const missingHooks: string[] = [];
      const surfaces: string[] = [];
      for (const target of manifest.targets) {
        if (!isToolId(target)) {
          continue;
        }
        const spec = TARGETS[target];
        if (spec.hookFormat === 'none' || spec.hookPath === null) {
          if (spec.hook === null) {
            // R-089 (4.81): sin formato de hooks verificado para la versión, no se proyecta ninguno.
            surfaces.push(`${target}: sin hooks (formato no verificado para la versión soportada; la política se declara en la región de AGENTS.md)`);
            continue;
          }
          surfaces.push(`${target}: solo regla (el host no admite hooks)`);
          if (!(await exists(path.join(ctx.root, spec.hook)))) {
            missingHooks.push(spec.hook);
          }
          continue;
        }
        if (spec.hookFormat === 'plugin') {
          // OpenCode 2.x documenta `execute.before` para inspeccionar o reemplazar la entrada, pero no el bloqueo
          // (opencode.ai/docs/build/plugins/server): el plugin intenta denegar, sin que eso cuente como protección.
          surfaces.push(`${target}: plugin (opencode_block_unverified: bloqueo verificado solo con la API 1.x; en 2.x no documentado)`);
          if (!(await exists(path.join(ctx.root, spec.hookPath)))) {
            missingHooks.push(spec.hookPath);
          }
          continue;
        }
        surfaces.push(`${target}: hooks en ${spec.hookPath}`);
        const raw = await fs.readFile(path.join(ctx.root, spec.hookPath), 'utf8').catch(() => null);
        let settings: Record<string, unknown> = {};
        try {
          settings = raw === null ? {} : (JSON.parse(raw) as Record<string, unknown>);
        } catch {
          missingHooks.push(`${spec.hookPath} (JSON inválido)`);
          continue;
        }
        missingHooks.push(...missingClaudeHooks(settings).map((item) => `${spec.hookPath}: ${item}`));
      }
      add(
        'hooks',
        missingHooks.length === 0,
        missingHooks.length === 0
          ? surfaces.join('; ')
          : `faltan: ${missingHooks.join(', ')} (${(await listProposals(ctx.root)).some((item) => item.capability === 'claude-hooks') ? 'pending_application: aplica la propuesta y ejecuta ai-hub sync' : 'ejecuta ai-hub sync'})`,
      );
      // R-048 (4.35): cobertura de la política de lectura por host, incluido el evaluador ausente.
      {
        const coverage = await checkReadCoverage({
          root: ctx.root,
          targets: manifest.targets,
          guardMode: manifest.policy.guardMode,
          optOuts: manifest.policy.optOuts,
          claudeHooks: !missingHooks.some((item) => item.startsWith('.claude/')),
        });
        add(coverage.id, coverage.ok, coverage.detail);
      }
      // D-65 (R-118): una capacidad pendiente de aplicación degrada la instalación y nunca se informa como sana.
      {
        const pendingCheck = await checkPendingProposals(ctx.root);
        add(pendingCheck.id, pendingCheck.ok, pendingCheck.detail);
        // R-040: copias sensibles adyacentes de versiones previas, solo por presencia (nunca su contenido).
        const copiesCheck = await checkSensitiveCopies(ctx.root, process.env.HERMES_HOME ?? hermesHome({ platform: process.platform, env: process.env, home: os.homedir() }));
        add(copiesCheck.id, copiesCheck.ok, copiesCheck.detail);
        // R-085 (4.77): con el perfil del advisor inscrito, cada capacidad desactivada y la prueba que falta.
        {
          const home = process.env.HERMES_HOME ?? hermesHome({ platform: process.platform, env: process.env, home: os.homedir() });
          // named-hermes-profiles 8.5: inscrito e inerte con su .env por presencia, o declarado sin perfil.
          // installation-context-and-advisor-write 4.4: el nivel local se compara con la versión real de Hermes.
          const advisorHost = contextHost(ctx);
          const advisorHome = ctx.controlHost ? hermesHome(ctx.controlHost) : home;
          const advisorPresent = await fs.access(path.join(advisorHome, 'profiles', profiles(manifest).advisor)).then(() => true, () => false);
          const hermesVersion = advisorPresent ? await resolveHermes(advisorHost).then((cli) => cli.version, () => null) : null;
          for (const row of await advisorDoctor(ctx.root, manifest, advisorHome, { host: advisorHost.hostname ?? os.hostname(), hermesVersion }, advisorHost)) {
            add(row.id, row.ok, row.detail);
          }
        }
        // R-115 (4.87): límites declarados con capacidad, configuración y observación; sin observación, evidence_missing.
        add('limits', true, (await verificationLimits(ctx.root, manifest)).map(describeLimit).join('; '));
        // R-025 (4.5): una escritura interrumpida se informa al arrancar.
        const leftoverCheck = await checkLeftovers(ctx.root, process.env.HERMES_HOME ?? hermesHome({ platform: process.platform, env: process.env, home: os.homedir() }));
        add(leftoverCheck.id, leftoverCheck.ok, leftoverCheck.detail);
        // R-114: la versión mínima compatible (fuente única: engine.yaml) y el estado más nuevo encontrado.
        const compatCheck = await checkCompatibility(ctx.root);
        add(compatCheck.id, compatCheck.ok, compatCheck.detail);
      }
      // Aviso del backlog (design D11): informativo como el de la constitución
      // (speckit/doctor.ts), nunca un gate. La semilla es un activo opcional del
      // proyecto: su ausencia no puede fallar doctor.
      add(
        'backlog',
        true,
        (await exists(path.join(ctx.root, 'backlog', 'seed.md')))
          ? 'semilla presente; ejecuta el pre-prompt de backlog/pre-prompt.md en tu agente'
          : 'sin semilla de backlog (opcional: el asistente de init la escribe con una idea)',
      );
      // E2: presupuesto de contexto del AGENTS.md raíz; aviso informativo, nunca degrada.
      const agentsMdSize = await fs.stat(path.join(ctx.root, 'AGENTS.md')).then((stat) => stat.size, () => null);
      add(
        'agents-md:size',
        true,
        agentsMdSize === null
          ? 'sin AGENTS.md raíz'
          : agentsMdSize > AGENTS_MD_BUDGET
            ? `aviso: AGENTS.md ocupa ${Math.round(agentsMdSize / 1024)} KB (presupuesto ${AGENTS_MD_BUDGET / 1024} KB); cada agente lo carga entero en su contexto`
            : `AGENTS.md ${Math.round(agentsMdSize / 1024)} KB (dentro del presupuesto)`,
      );
      for (const check of [
        await checkEnvIgnored(ctx.root),
        await checkEnvKeys(ctx.root, manifest),
        await checkTrackerProject(ctx.root, manifest),
        await checkTrackerToken(ctx.root, manifest, options),
        // 5.3: los privilegios del token solo se miran con --online (sin red, la salida no cambia).
        ...(options.online ? [await checkTrackerScope(ctx.root, manifest, options)] : []),
        checkControl(manifest),
        ...(checkControlLabels(manifest) ? [checkControlLabels(manifest)!] : []),
        // issue-driven-orchestration 9.3: estado del despacho y del aislamiento, sin sondas.
        ...[await checkControlDispatch(ctx.root, manifest)].filter((check): check is NonNullable<typeof check> => check !== null),
        // webhook-operativo 4.3: con plano de control, el webhook declarado debe escuchar; sin bloque es opcional.
        ...(manifest && controlSettings(manifest) !== null
          ? [
              await checkControlWebhook({
                // Hermes aísla su hogar con HERMES_HOME (su propio CLI lo fija); sin host inyectado se respeta igual.
                home: ctx.controlHost
                  ? hermesHome(ctx.controlHost)
                  : (process.env.HERMES_HOME ?? hermesHome({ platform: process.platform, env: process.env, home: os.homedir() })),
                ...(ctx.controlHost?.probeWebhook ? { probe: ctx.controlHost.probeWebhook } : {}),
                // Con un host inyectado se pregunta al CLI por el dueño del listener; sin él deciden los archivos y el puerto.
                cli: ctx.controlHost ? await resolveHermes(ctx.controlHost).catch(() => null) : null,
                profile: profiles(manifest).control,
                route: projectHostNames(profiles(manifest).control, manifest.project.id).route,
              }),
            ]
          : []),
        // named-hermes-profiles 4.1: scripts de poll huérfanos o desactualizados, leídos del propio script.
        ...(manifest
          ? [
              await checkControlScripts({
                home: ctx.controlHost
                  ? hermesHome(ctx.controlHost)
                  : (process.env.HERMES_HOME ?? hermesHome({ platform: process.platform, env: process.env, home: os.homedir() })),
                root: ctx.root,
                manifest,
              }),
            ].filter((check): check is NonNullable<typeof check> => check !== null)
          : []),
      ]) {
        add(check.id, check.ok, check.detail);
      }
    }

    if (manifest) {
      const capabilities = await checkAgentCapabilities({
        root: source.isSource ? null : ctx.root,
        source: source.isSource ? null : manifest.agents.source,
        agents: manifest.agents.publish,
        targets: manifest.targets,
      });
      add(capabilities.id, capabilities.ok, capabilities.detail);
    }

    const references = await scanCatalogReferences(ctx.root, source.isSource ? 'published' : 'project');
    const broken = [...references.violations, ...references.expired];
    add(
      'catalog:references',
      broken.length === 0,
      broken.length === 0
        ? `rutas, comandos, agentes y enlaces resuelven${references.baselined.length > 0 ? ` · ${references.baselined.length} heredadas en línea base (caducan ${references.nextExpiry})` : ''}`
        : broken.slice(0, 5).map(formatFinding).join('; ') + (broken.length > 5 ? ` (+${broken.length - 5})` : '') + (references.expired.length > 0 ? ` · ${references.expired.length} excepciones caducadas` : ''),
    );

    const reserved = await scanReservedNamespace();
    add(
      'catalog:reserved-namespace',
      reserved.length === 0,
      reserved.length === 0
        ? 'ningún activo del catálogo usa el espacio speckit-*/speckit.* de Spec Kit'
        : reserved.slice(0, 5).join('; ') + (reserved.length > 5 ? ` (+${reserved.length - 5})` : ''),
    );

    const legacy = await scanLegacyArtifacts(ctx.root);
    // E1 F2: convivencia temporal declarada (policy.legacy.openspec: archive) → aviso hasta la fecha.
    const coexistence = manifest?.policy.legacy;
    const today = new Date().toISOString().slice(0, 10);
    if (legacy.length > 0 && coexistence !== undefined && !source.isSource) {
      const active = today <= coexistence.until;
      add(
        'engine:no-legacy-prefix',
        active,
        `${active ? 'aviso' : 'caducada'}: convivencia con la metodología anterior hasta ${coexistence.until} (policy.legacy.openspec: archive); ${legacy.length} artefactos: ${legacy.slice(0, 3).join('; ')}${legacy.length > 3 ? ` (+${legacy.length - 3})` : ''}`,
      );
    } else add(
      'engine:no-legacy-prefix',
      legacy.length === 0,
      legacy.length === 0
        ? source.isSource
          ? 'sin artefactos OpenSpec en el catálogo publicado'
          : 'sin artefactos OpenSpec en catálogo y destinos'
        : legacy.slice(0, 5).join('; '),
    );

    try {
      const inventory = await checkInventory(ctx.root);
      add(
        'inventory',
        inventory.ok,
        inventory.ok ? 'manifest.json actualizado' : 'manifest.json desactualizado; ejecuta npm run manifest:build',
      );
    } catch (error) {
      add('inventory', false, error instanceof Error ? error.message : String(error));
    }

    // ci-verde 4.6: `.planning/` está gitignoreado; un clon limpio del motor (CI, o cualquiera que clone el repo)
    // no lo trae. Sin `.planning/` el contexto no aplica; con él, falta de archivo, de hash o hash viejo son fallo.
    const hasPlanning = source.isSource
      ? await fs.stat(path.join(ctx.root, '.planning')).then((stat) => stat.isDirectory(), () => false)
      : false;
    if (source.isSource && !hasPlanning) {
      add('context', true, 'no aplica: sin .planning/; ai-hub context lo crea');
    } else if (source.isSource) {
      try {
        const content = await fs.readFile(path.join(ctx.root, CONTEXT_RELATIVE), 'utf8').catch(() => null);
        if (content === null) {
          add('context', false, `${CONTEXT_RELATIVE} no existe; ejecuta ai-hub context`);
        } else {
          const match = /<!-- context-hash: ([a-f0-9]{64}) -->/.exec(content);
          if (match === null) {
            add('context', false, 'falta <!-- context-hash -->; ejecuta ai-hub context');
          } else {
            const expected = await contextHash(ctx.root);
            add(
              'context',
              match[1] === expected,
              match[1] === expected ? 'contexto fresco' : 'contexto desactualizado; ejecuta ai-hub context',
            );
          }
        }
      } catch (error) {
        add('context', false, error instanceof Error ? error.message : String(error));
      }
    } else {
      add('context', true, 'no aplica en instalación');
    }

    if (source.isSource) {
      add('lock', true, 'no aplica en el checkout del motor');
      add('drift', true, 'no aplica en el checkout del motor');
    } else {
      try {
        const result = await checkLock(ctx.root);
        add(
          'lock',
          result.ok,
          result.ok
            ? `versión 2, ${result.actualCount} destinos, sources OK`
            : `esperados ${result.expectedCount} / actuales ${result.actualCount}; faltan ${result.missing.length}, sobran ${result.extra.length}, difieren ${result.different.length}, sources inválidas ${result.invalidSources.length}${result.error !== null ? `; ${result.error}` : ''}`,
        );
      } catch (error) {
        add('lock', false, error instanceof Error ? error.message : String(error));
      }

      try {
        const result = await runSync(ctx.root, { check: true });
        const count = (prefix: string): number =>
          result.problems.filter((problem) => problem.startsWith(prefix)).length;
        add(
          'drift',
          result.problems.length === 0,
          `faltan ${count('falta ')} · desactualizados ${count('desactualizado: ')} · editados ${count('editado a mano: ')} · obsoletos ${count('destino obsoleto: ')}`,
        );
      } catch (error) {
        add('drift', false, error instanceof Error ? error.message : String(error));
      }
    }
  }

  if (!source.isSource) {
    try {
      const rc = readAiHubRc(ctx.root);
      add('rc', true, rc === null ? '.ai-hubrc.json opcional, no presente' : `v${rc.version} dir=${rc.dir ?? '.'} preset=${rc.preset ?? '-'}`);
    } catch (error) {
      add('rc', false, error instanceof Error ? error.message : String(error));
    }
  }

  if (await exists(path.join(ctx.root, '.git'))) {
    const ignore = await fs.readFile(path.join(ctx.root, '.gitignore'), 'utf8').catch(() => '');
    const ignored = ignore.split(/\r?\n/).includes('.worktrees/');
    add(
      'worktrees:ignored',
      ignored,
      ignored ? '.worktrees/ ignorado' : 'añade .worktrees/ a .gitignore',
    );
  }

  const versioning = versionedDestinations(ctx.root);
  if (!versioning.applicable) {
    add('versionado', true, 'no aplica (sin repositorio git)');
  } else if (versioning.tracked.length === 0) {
    add('versionado', true, 'sin destinos generados versionados');
  } else {
    add(
      'versionado',
      true,
      `aviso: destinos generados versionados: ${versioning.tracked.slice(0, 5).join(', ')}${versioning.tracked.length > 5 ? ` (+${versioning.tracked.length - 5})` : ''}`,
    );
  }

  const coupling = await couplingRules();
  if (source.isSource) {
    const retired = await scanRetiredStates(undefined, ctx.root);
    add(
      'engine:retired-states',
      retired.length === 0,
      retired.length === 0
        ? 'sin vocabulario de estados retirado (ROOT_CAUSE, FIXED, READY…)'
        : retired.slice(0, 5).join('; ') + (retired.length > 5 ? ` (+${retired.length - 5})` : ''),
    );

    const findings = await scanCoupling(ctx.root, coupling.terms);
    add(
      'engine:no-coupling',
      findings.length === 0,
      findings.length === 0
        ? 'sin términos de dominio en el motor'
        : findings.slice(0, 5).join('; '),
    );
  }

  const sharedSkills = path.join(ctx.root, 'core', 'skills', 'shared');
  if (await exists(sharedSkills)) {
    const entries = await fs.readdir(sharedSkills).catch(() => []);
    const legacy =
      coupling.legacySkillPrefix === ''
        ? []
        : entries.filter((entry) => entry.startsWith(coupling.legacySkillPrefix));
    add(
      'engine:no-legacy-skills',
      legacy.length === 0,
      legacy.length === 0 ? 'sin skills de la metodología anterior' : legacy.join(', '),
    );
  }

  return {
    root: ctx.root,
    source: ctx.source ?? 'none',
    checks,
    ok: checks.every((check) => check.ok),
  };
}

export function printReport(report: DoctorReport, ctx: CliContext): void {
  ctx.io.out(`ai-hub doctor — ${report.root} (fuente: ${report.source})`);
  for (const check of report.checks) {
    ctx.io.out(`${check.ok ? '[OK]  ' : '[FAIL]'} ${check.id}: ${check.detail}`);
  }
  ctx.io.out(report.ok ? 'Resultado: sano' : 'Resultado: hay comprobaciones fallidas');
}
