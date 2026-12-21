import fs from 'node:fs/promises';
import { replaceManagedScript, scriptState } from './scripts.js';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { parseDotenv, readHarnessEnv } from '../env/dotenv.js';
import { checkTrackerProject, defaultTrackerKeysPresent } from '../env/doctor.js';
import { SET_PROJECT_ACTION } from './tracker.js';
import { readTemplate } from '../harness/local.js';
import { loadManifestContext, type ProjectManifest } from '../manifest/manifest.js';
import { dispatchConfig, dispatchJobName, dispatchScriptName } from './dispatch.js';
import { labelPermit } from './label-policy.js';
import { ControlConfigError, requireSettings } from './decide.js';
import { HermesNotFoundError, HermesVersionError, hermesHome, resolveHermes, type HermesCli, type ResolverHost } from './hermes.js';
import {
  GATEWAY_INSTALL_ACTION,
  GATEWAY_RESTART_ACTION,
  SECRET_OVERRIDE_NOTICE,
  WEBHOOK_PIECES,
  sharedRestartWarning,
  webhookPhase,
} from './enroll-webhook.js';
import { listed, ownerLine, resolveListener } from './listener.js';
import { DEFAULT_WEBHOOK_PORT, WEBHOOK_WAIT_ENV, probeWebhook, waitForWebhook, webhookWaitCap } from './webhook-config.js';
import { ensureSoulIdentity, inspectSoulIdentity, setAsideSoulAction, soulNeedsSetAside } from './identity.js';
import { redactedCause } from './redact.js';
import { DECLARE_TRACKER_ACTION, ENROLL_ACTION, RETAKE_ACTION, RETAKE_PROVIDE } from '../cli/integrations.js';
import type { RunResult } from '../speckit/runner.js';
import { findingLine, scanPollScripts } from './orphans.js';
import { DEFAULT_CONTROL_PROFILE, LEGACY_HOST_NAMES, profiles, projectHostNames, type ProjectHostNames } from './profiles.js';
import { recordedRepo, sameRoot } from './unenroll.js';
import { installationRoot } from './root.js';
import { shellRow } from './shell.js';
import { bindingConflict } from './skill-guard.js';

/**
 * `ai-hub control enroll`: instala en Hermes el lado operativo del plano de control (perfil, skill, scripts,
 * ruta del webhook y cron), siempre opt-in. `--dry-run` imprime el plan sin cambiar nada; `--yes` crea solo
 * lo que falta; `--check` comprueba las credenciales de Discord del perfil por presencia. Nunca imprime ni
 * escribe secretos: ni el token del bot, ni el secreto del webhook (Hermes lo genera y lo guarda él).
 */
/** Nombre por defecto del perfil de control; el efectivo sale de `profiles(manifest)` (named-hermes-profiles). */
export const PROFILE = DEFAULT_CONTROL_PROFILE;
/** Comprobación que espera a un gateway que acaba de reiniciarse (fabrica-verificable §D2). */
export const CHECK_WAIT_ACTION = 'ai-hub control enroll --check --wait';
export const DISCORD_KEYS = ['DISCORD_BOT_TOKEN', 'DISCORD_ALLOWED_USERS', 'DISCORD_ALLOWED_CHANNELS'] as const;

/** Paso de `core/README.md` › "Provisión de Discord" que obtiene cada clave. */
export const DISCORD_STEPS: Record<(typeof DISCORD_KEYS)[number], string> = {
  DISCORD_BOT_TOKEN: 'core/README.md › Provisión de Discord › pasos 1–3 (app, bot y token)',
  DISCORD_ALLOWED_USERS: 'core/README.md › Provisión de Discord › paso 5 (ids de los aprobadores)',
  DISCORD_ALLOWED_CHANNELS: 'core/README.md › Provisión de Discord › pasos 4 y 5 (invitar el bot e id del canal)',
};

export type EnrollMode = 'dry-run' | 'yes' | 'check';

export interface EnrollOptions {
  mode: EnrollMode;
  hermes?: string;
  host: ResolverHost;
  /** Valores en memoria que tampoco deben salir en una causa (p. ej. el token recién tecleado). */
  secrets?: readonly string[];
  /** `--webhook-owner <perfil>`: consentimiento que nombra al dueño del listener cuando es otro perfil (design §D9). */
  webhookOwner?: string;
  /** Consentimiento interactivo equivalente: la pregunta que nombra al dueño del listener. */
  confirmOwner?: (owner: string) => Promise<boolean>;
  /** Avisos que deben verse antes de la acción que anuncian (el reinicio de un gateway compartido). */
  notify?: (line: string) => void;
  /** `--check --wait[=s]`: espera, solo lectura, a un listener que aún no responde. `true` = tope por defecto. */
  wait?: boolean | number;
}

export interface EnrollOutcome {
  code: number;
  lines: string[];
  /** init-fiabilidad: etapa que falló (ids de design.md §8), lo listo, lo que falta y la causa redactada. */
  stage?: string;
  ready?: string[];
  missing?: string[];
  /** Piezas cuya presencia no se pudo comprobar todavía (no son ausencias): «sin verificar». */
  unverified?: string[];
  cause?: string[];
  /** La conexión está guardada (token del perfil + `manifest.control`): decide la acción (HC-12). */
  saved?: boolean;
  action?: string;
  /** Identidad sin adoptar, dueño del listener sin consentir o gateway parado: `pendiente`, no fallo inesperado. */
  pending?: boolean;
  /** El enrolamiento ya reinició el gateway en esta ejecución (no se reinicia otra vez). */
  restarted?: boolean;
  /** El tope de la espera se agotó con el gateway vivo: sigue arrancando. */
  starting?: boolean;
  /** Estado final del webhook: escuchando, o no verificable por no haber gateway instalado. */
  webhook?: 'listening' | 'no-verificable';
}

interface Step {
  /** Id de etapa (design.md §8) y nombre corto para «listo/falta». */
  stage: string;
  piece: string;
  label: string;
  present: boolean;
  /** Devuelve el resultado del comando de Hermes que falló, o nada si creó la pieza. */
  create?: () => Promise<RunResult | void>;
}

/** HC-13: sin `manifest.control` la conexión no está guardada; `enroll` no puede retomarla (no escribe tokens). */
export function notSavedLines(root: string): string[] {
  return [
    `[FAIL] la conexión del plano de control no está guardada: falta manifest.control en ${root}; enroll no escribe tokens ni puede retomarla`,
    `Siguiente: ${RETAKE_ACTION} (o ai-hub init en una terminal) · aporta de nuevo: ${RETAKE_PROVIDE.join(', ')}`,
  ];
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function scriptsDir(profileDir: string): string {
  return path.join(profileDir, 'scripts');
}

async function readEnv(file: string): Promise<Record<string, string>> {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  return text === null ? {} : parseDotenv(text);
}

/**
 * ¿Otro perfil (o el perfil por defecto) usa el mismo token de bot? Se compara en memoria; ningún valor sale
 * de esta función, solo el nombre del perfil que colisiona.
 */
async function tokenCollision(home: string, profileDir: string): Promise<string | null> {
  const own = (await readEnv(path.join(profileDir, '.env'))).DISCORD_BOT_TOKEN;
  if (!own) {
    return null;
  }
  const others: Array<[string, string]> = [['default', path.join(home, '.env')]];
  const profiles = await fs.readdir(path.join(home, 'profiles'), { withFileTypes: true }).catch(() => []);
  for (const entry of profiles) {
    if (entry.isDirectory() && entry.name !== path.basename(profileDir)) {
      others.push([entry.name, path.join(home, 'profiles', entry.name, '.env')]);
    }
  }
  for (const [name, file] of others) {
    if ((await readEnv(file)).DISCORD_BOT_TOKEN === own) {
      return name;
    }
  }
  return null;
}

/** Variables de una plantilla de Hermes además del repositorio: perfil, job y marca de aviso único del poll. */
export interface TemplateVars {
  profile?: string;
  job?: string;
  mark?: string;
  /** Skill y canal del proyecto (named-hermes-profiles D3: una skill por proyecto en el perfil). */
  skill?: string;
  channel?: string;
  /** Id del proyecto que la skill pasa con `--project` (installation-context-and-advisor-write D1). */
  project?: string;
}

export async function render(template: string, repo: string, vars: TemplateVars = {}): Promise<string> {
  const slash = (value: string) => value.replace(/\\/g, '/');
  let text = (await readTemplate(template)).split('__AI_HUB_REPO__').join(slash(repo));
  for (const [key, value] of [['__AI_HUB_PROFILE__', vars.profile], ['__AI_HUB_JOB__', vars.job], ['__AI_HUB_MARK__', vars.mark], ['__AI_HUB_SKILL__', vars.skill], ['__AI_HUB_CHANNEL__', vars.channel], ['__AI_HUB_PROJECT__', vars.project]] as const) {
    if (value !== undefined) {
      text = text.split(key).join(slash(value));
    }
  }
  return text;
}

/** Marca de aviso único del script de poll (host-profiles › Retiring is part of the installation). */
export function orphanMark(scripts: string, script: string): string {
  return path.join(scripts, `.${script}.orphan-notified`);
}

/** Variables del script de poll de esta raíz. */
export function pollVars(profileDir: string, profile: string, job: string, script = 'control-poll.sh'): TemplateVars {
  return { profile, job, mark: orphanMark(path.join(profileDir, 'scripts'), script) };
}

/** Variables de la skill de este proyecto: su nombre y el canal de control que atiende. */
export function skillVars(names: ProjectHostNames, channelId: string | undefined, projectId: string): TemplateVars {
  return { skill: names.skill, channel: channelId ?? '(sin canal declarado en manifest.control.channelId)', project: projectId };
}

/** Script y job del despacho de un proyecto (issue-driven-orchestration D1): ninguno si el despacho no está activado. */
async function dispatchSteps(
  manifest: ProjectManifest,
  profile: string,
  profileDir: string,
  scripts: string,
  repo: string,
  pollMinutes: number,
  crons: { ok: boolean; stdout: string },
  run: (args: string[]) => Promise<RunResult | void>,
): Promise<Step[]> {
  const dispatch = dispatchConfig(manifest);
  if (dispatch === null) {
    return [];
  }
  const job = dispatchJobName(profile, manifest.project.id);
  const script = dispatchScriptName(manifest.project.id);
  const minutes = dispatch.everyMinutes ?? pollMinutes;
  return [
    {
      stage: 'scripts',
      piece: 'scripts',
      ...(await scriptStep(path.join(scripts, script), await render('hermes/control-dispatch.sh', repo, pollVars(profileDir, profile, job, script)), repo)),
    },
    {
      stage: 'cron',
      piece: 'cron',
      label: `despacho: ${job} cada ${minutes} min → discord (sin agente, script ${script})`,
      present: crons.ok && listed(crons.stdout, job),
      create: () => run(['-p', profile, 'cron', 'create', `every ${minutes}m`, '--name', job, '--no-agent', '--script', script, '--deliver', 'discord']),
    },
  ];
}

/** Paso de un script gestionado: crea si falta, sustituye con copia si está desactualizado y respeta uno ajeno. */
async function scriptStep(file: string, rendered: string, repo: string, kind = 'script', targetId = 'hermes-profile-scripts'): Promise<{ label: string; present: boolean; create: () => Promise<void> }> {
  const { state, text } = await scriptState(file, rendered, repo);
  const suffix = state === 'outdated' ? ' (desactualizado: se sustituye con copia previa)' : state === 'unmanaged' ? ' (no gestionado: sin marca de AI-Hub; se deja intacto)' : '';
  return {
    label: `${kind}: ${file}${suffix}`,
    present: state === 'current' || state === 'unmanaged',
    create: async () => (state === 'outdated' && text !== null ? replaceManagedScript(file, rendered, text, targetId) : writeIfMissing(file, rendered)),
  };
}

async function writeIfMissing(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, { encoding: 'utf8', flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  });
}

/** Valores que nunca deben salir en una causa: los de los `.env` de Hermes (perfil y por defecto). */
async function knownSecrets(home: string, envFile: string, extra: readonly string[] = []): Promise<string[]> {
  const values = [...Object.values(await readEnv(envFile)), ...Object.values(await readEnv(path.join(home, '.env')))];
  return [...values, ...extra].filter((value) => value.trim() !== '');
}

async function profileCommand(cli: HermesCli, profile: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  const result = await cli.run(['-p', profile, ...args]);
  return { ok: result.status === 0, stdout: result.stdout };
}

export async function runEnroll(root: string, options: EnrollOptions): Promise<EnrollOutcome> {
  const manifest = (await loadManifestContext(root)).manifest;
  const profile = profiles(manifest).control;
  let settings: Awaited<ReturnType<typeof requireSettings>>;
  try {
    settings = await requireSettings(manifest);
  } catch (error) {
    if (error instanceof ControlConfigError && options.mode !== 'dry-run') {
      return { code: 1, lines: notSavedLines(root), stage: 'manifest', saved: false, action: RETAKE_ACTION };
    }
    throw error;
  }
  // installation-context-and-advisor-write D1: las skills y el script llevan la raíz canónica de la instalación
  // (realpath, `/`, sin separador final). Una raíz que no se puede citar en sh se rechaza antes de escribir en Hermes.
  const canonical = await installationRoot(root);
  if (!canonical.ok && options.mode !== 'check') {
    return { code: 2, lines: [`[FAIL] ${canonical.message}`], stage: 'root', action: 'mueve el proyecto a una carpeta sin comillas, saltos de línea ni caracteres de control' };
  }
  const repo = canonical.ok ? canonical.root : root;
  // named-hermes-profiles D3: el script y el job de poll y la ruta de GitLab de ESTE proyecto; el par heredado no se toca.
  const names = projectHostNames(profile, manifest.project.id, settings.pollJob);
  // webhook-operativo 4.1: Hermes ausente o viejo es una etapa con su código, no una excepción.
  let cli: HermesCli;
  try {
    cli = await resolveHermes(options.host, options.hermes);
  } catch (error) {
    if (error instanceof HermesNotFoundError || error instanceof HermesVersionError) {
      const notFound = error instanceof HermesNotFoundError;
      const cause = [notFound ? `exit 2 · ${error.message.split('\n')[0]}` : `exit 1 · ${error.message}`];
      return {
        code: notFound ? 2 : 1,
        lines: [`[FAIL] Hermes: ${error.message}`, `Siguiente: ${notFound ? 'instala Hermes (o indica --hermes <ruta>) y repite' : 'hermes update'}`],
        stage: 'resolver',
        cause,
        action: notFound ? 'instala Hermes o indica --hermes <ruta>' : 'hermes update',
      };
    }
    throw error;
  }
  const home = hermesHome(options.host);
  const profileDir = path.join(home, 'profiles', profile);
  const envFile = path.join(profileDir, '.env');
  const lines = [`Hermes ${cli.version} · ${cli.path}`, `Perfil ${profile} · ${profileDir}`, `  .env del perfil: ${envFile} (lo rellena la persona; ai-hub no lo lee ni lo escribe salvo para comprobar claves)`];

  if (options.mode === 'check') {
    type CheckState = 'ok' | 'fail' | 'nv';
    interface CheckRow {
      component: string;
      state: CheckState;
      line: string;
      stage: string;
      action?: string;
    }
    const rows: CheckRow[] = [];
    const add = (component: string, state: CheckState, line: string, stage: string, action?: string): void => {
      rows.push({ component, state, line, stage, ...(action ? { action } : {}) });
    };
    const profilePresent = await exists(profileDir);
    add('perfil', profilePresent ? 'ok' : 'fail', profilePresent ? 'perfil: presente' : 'perfil: no existe', 'profile', ENROLL_ACTION);

    const envText = await fs.readFile(envFile, 'utf8').catch(() => null);
    const env = envText === null ? {} : parseDotenv(envText);
    add(
      'configuración',
      envText === null ? 'fail' : 'ok',
      envText === null ? 'configuración: .env del perfil ausente o ilegible' : 'configuración: .env del perfil legible',
      'env',
      ENROLL_ACTION,
    );
    for (const key of DISCORD_KEYS) {
      add(
        key,
        env[key] ? 'ok' : 'fail',
        env[key] ? `${key}: presente` : `${key}: falta en ${envFile} · obténla en ${DISCORD_STEPS[key]}`,
        'env',
        ENROLL_ACTION,
      );
    }
    const collision = profilePresent ? await tokenCollision(home, profileDir) : null;
    if (collision !== null) {
      add('DISCORD_BOT_TOKEN', 'fail', `DISCORD_BOT_TOKEN: es el mismo bot que el perfil "${collision}"; crea un bot propio para ${profile}`, 'env', ENROLL_ACTION);
    }

    const channelId = settings.channelId;
    const homeChannel = env.DISCORD_HOME_CHANNEL?.trim();
    const allowedChannels = (env.DISCORD_ALLOWED_CHANNELS ?? '').split(/[\s,;]+/).filter(Boolean);
    // named-hermes-profiles D3: el perfil puede servir a varios proyectos; basta con que este canal sea uno de los suyos.
    const channelOk = channelId !== undefined && Boolean(homeChannel) && allowedChannels.includes(channelId);
    add(
      'canal',
      channelOk ? 'ok' : 'fail',
      channelOk
        ? `canal: ${channelId} está en DISCORD_ALLOWED_CHANNELS`
        : channelId === undefined
          ? 'canal: falta manifest.control.channelId'
          : `canal: manifest.control.channelId=${channelId} no está en DISCORD_ALLOWED_CHANNELS o falta DISCORD_HOME_CHANNEL`,
      'env',
      ENROLL_ACTION,
    );
    const allowedUsers = (env.DISCORD_ALLOWED_USERS ?? '').split(/[\s,;]+/).filter(Boolean).sort();
    const expectedUsers = [...settings.approvers].sort();
    const approversOk = expectedUsers.length > 0 && expectedUsers.every((user) => allowedUsers.includes(user));
    add(
      'aprobadores',
      approversOk ? 'ok' : 'fail',
      approversOk
        ? `aprobadores: los ${expectedUsers.length} de manifest.control están en DISCORD_ALLOWED_USERS`
        : 'aprobadores: falta en DISCORD_ALLOWED_USERS algún id de manifest.control.approvers',
      'env',
      ENROLL_ACTION,
    );

    const skillFile = path.join(profileDir, 'skills', names.skill, 'SKILL.md');
    const { state: skillState } = await scriptState(skillFile, await render('hermes/SKILL.md', repo, skillVars(names, settings.channelId, manifest.project.id)), repo);
    add(
      'skill',
      skillState === 'current' || skillState === 'unmanaged' ? 'ok' : 'fail',
      skillState === 'current' ? `skill: ${skillFile}` : skillState === 'absent' ? `skill: falta ${skillFile}` : skillState === 'outdated' ? `skill: ${skillFile} desactualizada` : `skill: ${skillFile} no gestionada (sin marca de AI-Hub; no se toca)`,
      'skill',
      ENROLL_ACTION,
    );
    // named-hermes-profiles D3: la skill única de 0.17–0.18 atiende cualquier canal del perfil; se informa, nunca se
    // reemplaza, y solo `unenroll --legacy` la retira si es de esta raíz.
    const legacySkill = await recordedRepo(path.join(profileDir, 'skills', LEGACY_HOST_NAMES.skill, 'SKILL.md'));
    if (legacySkill?.managed) {
      const own = legacySkill.repo !== null && sameRoot(legacySkill.repo, repo);
      add(
        'skill heredada',
        'ok',
        own
          ? `skill heredada: skills/${LEGACY_HOST_NAMES.skill} es la de 0.17–0.18 de esta raíz y atiende todos los canales; no se reemplaza: retírala con ai-hub control unenroll --legacy`
          : `skill heredada: skills/${LEGACY_HOST_NAMES.skill} pertenece a ${legacySkill.repo ?? '(sin raíz)'}; no se toca`,
        'skill',
      );
    }
    // R-013 (4.26): ausente o desactualizado falla; sin marca es de la persona y se informa sin tocarlo.
    const scriptNotes: string[] = [];
    let scriptsOk = true;
    for (const [name, template, vars] of [
      [names.script, 'control-poll.sh', pollVars(profileDir, profile, settings.pollJob, names.script)],
      [names.routeScript, 'gitlab-route.sh', {}],
    ] as const) {
      const { state } = await scriptState(path.join(scriptsDir(profileDir), name), await render(`hermes/${template}`, repo, vars), repo);
      if (state === 'absent' || state === 'outdated') {
        scriptsOk = false;
      }
      scriptNotes.push(state === 'current' ? name : `${name} ${state === 'absent' ? 'falta' : state === 'outdated' ? 'desactualizado' : 'no gestionado (sin marca de AI-Hub; no se toca)'}`);
    }
    add('scripts', scriptsOk ? 'ok' : 'fail', `scripts: ${scriptNotes.join(', ')}`, 'scripts', ENROLL_ACTION);
    // installation-context-and-advisor-write D1/D2: la raíz que registra la skill del proyecto y el bash que usa Hermes.
    const recorded = await recordedRepo(skillFile);
    if (!canonical.ok) {
      add('root', 'fail', `root: ${canonical.message}`, 'root', 'mueve el proyecto a una carpeta sin comillas, saltos de línea ni caracteres de control');
    } else if (recorded === null) {
      add('root', 'fail', `root: la skill del proyecto no existe todavía (raíz actual ${repo})`, 'skill', ENROLL_ACTION);
    } else if (recorded.repo !== null && sameRoot(recorded.repo, repo)) {
      add('root', 'ok', `root: ${repo}`, 'skill');
    } else {
      add('root', 'fail', `root: la skill registra ${recorded.repo ?? '(sin raíz)'} y la raíz actual es ${repo}`, 'skill', ENROLL_ACTION);
    }
    const shell = await shellRow(options.host);
    add('shell', shell.ok ? 'ok' : 'fail', shell.line, 'shell', shell.ok ? undefined : 'instala bash (Git for Windows en Windows)');
    // named-hermes-profiles 4.1: scripts de poll de otra raíz. Uno de este proyecto con otra raíz falla; uno huérfano
    // de otro proyecto se informa con su limpieza manual. Solo lectura de los scripts gestionados.
    for (const finding of await scanPollScripts(home, [profile], repo, manifest.project.id)) {
      const line = findingLine(finding);
      if (line !== null) {
        const component = finding.kind === 'stale' ? 'raíz del script' : finding.kind === 'legacy' ? 'par heredado' : 'script huérfano';
        add(component, finding.kind === 'stale' ? 'fail' : 'ok', line, 'scripts', finding.kind === 'stale' ? ENROLL_ACTION : undefined);
      }
    }
    const identity = await inspectSoulIdentity(profileDir);
    const identityFile = path.join(profileDir, 'SOUL.md');
    const identitySaved = Boolean(env.DISCORD_BOT_TOKEN);
    const identityAction = (await soulNeedsSetAside(profileDir))
      ? setAsideSoulAction(identityFile, identitySaved, RETAKE_ACTION)
      : identitySaved
        ? ENROLL_ACTION
        : RETAKE_ACTION;
    add(
      'identidad',
      identity === 'present' ? 'ok' : 'fail',
      identity === 'present' ? 'identidad: SOUL.md con el bloque actual' : 'identidad: SOUL.md ausente, editado o sin adoptar',
      'identity',
      identityAction,
    );

    // fabrica-verificable §D1: dueño, bloque, salud y ruta salen del resolvedor compartido con el enrolamiento y
    // `doctor`. La ruta se lee del store del dueño; `webhook list` es un contraste y su fallo, un aviso. Nada de esto
    // escribe ni reinicia. Sin gateway instalado (o con él parado y sin evidencia) el webhook no es verificable.
    const probe = options.host.probeWebhook ?? ((port: number) => probeWebhook(port));
    let view = await resolveListener({ cli: profilePresent ? cli : null, home, profile: profile, route: names.route, probe });
    const waiting = options.wait !== undefined && options.wait !== false;
    if (waiting && view.gateway === 'running' && view.block.kind === 'enabled' && view.health !== 'listening' && view.health !== 'foreign') {
      // fabrica-verificable §D2: la misma espera del enrolamiento, sin escribir ni reiniciar nada.
      const cap =
        typeof options.wait === 'number'
          ? { ms: options.wait * 1000, notice: null }
          : options.host.webhookWaitMs !== undefined
            ? { ms: options.host.webhookWaitMs, notice: null }
            : webhookWaitCap(options.host.env);
      if (cap.notice !== null) {
        lines.push(cap.notice);
      }
      await waitForWebhook(probe, view.block.port, { totalMs: cap.ms, onProgress: options.notify ?? ((line: string) => lines.push(line)) });
      view = await resolveListener({ cli, home, profile: profile, route: names.route, probe });
    }
    const gatewayState = profilePresent ? view.gateway : 'not-installed';
    const notices: string[] = [...view.notices];
    if (gatewayState !== 'running') {
      add(
        'webhook',
        'nv',
        gatewayState === 'not-installed'
          ? `webhook: no verificable sin gateway instalado (${GATEWAY_INSTALL_ACTION})`
          : 'webhook: no verificable con el gateway parado',
        'webhook-platform',
      );
    } else {
      const block = view.block;
      const enableAction = view.shared ? `${ENROLL_ACTION} --webhook-owner ${view.owner}` : ENROLL_ACTION;
      if (block.kind === 'malformed') {
        add('webhook', 'fail', `webhook: ${view.paths.config} ${block.problem}`, 'webhook-platform', `corrige ${view.paths.config} y repite ${ENROLL_ACTION}`);
      } else if (block.kind !== 'enabled') {
        add('webhook', 'fail', `webhook: plataforma deshabilitada (falta platforms.webhook.enabled en ${view.paths.config})`, 'webhook-platform', enableAction);
      } else if (view.health === 'listening') {
        add('webhook', 'ok', `webhook: plataforma habilitada y escuchando en 127.0.0.1:${block.port}`, 'webhook-platform');
      } else if (view.health === 'foreign') {
        add('webhook', 'fail', `webhook: el puerto ${block.port} está ocupado por otro proceso`, 'webhook-platform', `libera el puerto ${block.port} o elige otro en platforms.webhook.extra.port de ${view.paths.config}`);
      } else {
        add(
          'webhook',
          'fail',
          `webhook: declarado pero no escucha en 127.0.0.1:${block.port} · reinicia con ${view.restartText}; si acaba de reiniciarse, ${CHECK_WAIT_ACTION}`,
          'webhook-platform',
          view.restartText,
        );
        if (view.shared) {
          notices.push(sharedRestartWarning(view.owner));
        }
      }
      if ((await readEnv(view.paths.env)).WEBHOOK_SECRET) {
        notices.push(SECRET_OVERRIDE_NOTICE);
      }
    }
    if (view.route === 'present') {
      add('ruta', 'ok', `ruta: ${names.route}`, 'webhook-route');
    } else if (gatewayState === 'not-installed') {
      add('ruta', 'nv', `ruta: ${names.route} no verificable sin gateway instalado`, 'webhook-route');
    } else {
      add('ruta', 'fail', `ruta: ${names.route} no listada`, 'webhook-route', ENROLL_ACTION);
    }
    const crons = profilePresent ? await profileCommand(cli, profile, ['cron', 'list']) : { ok: false, stdout: '' };
    const cronOk = crons.ok && listed(crons.stdout, settings.pollJob);
    add('cron', cronOk ? 'ok' : 'fail', cronOk ? `cron: ${settings.pollJob}` : `cron: ${settings.pollJob} no listado`, 'cron', ENROLL_ACTION);
    // issue-driven-orchestration 9.2: el job y el script de despacho solo se exigen si el proyecto activó el despacho;
    // apagado se informa explícitamente (nunca se oculta), y activado sin política de etiquetas falla con su acción.
    const dispatchJob = dispatchJobName(profile, manifest.project.id);
    if (dispatchConfig(manifest) === null) {
      add('despacho', 'ok', `dispatch: disabled (${manifest.control?.dispatch === undefined ? 'control.dispatch ausente' : 'control.dispatch.enabled = false'}); el job ${dispatchJob} no se exige`, 'cron');
    } else {
      const dispatchOk = crons.ok && listed(crons.stdout, dispatchJob);
      add('cron', dispatchOk ? 'ok' : 'fail', dispatchOk ? `despacho: ${dispatchJob}` : `despacho: ${dispatchJob} no listado`, 'cron', ENROLL_ACTION);
      const dispatchScript = dispatchScriptName(manifest.project.id);
      const { state: scriptNow } = await scriptState(
        path.join(scriptsDir(profileDir), dispatchScript),
        await render('hermes/control-dispatch.sh', repo, pollVars(profileDir, profile, dispatchJob, dispatchScript)),
        repo,
      );
      add(
        'scripts',
        scriptNow === 'absent' || scriptNow === 'outdated' ? 'fail' : 'ok',
        `script de despacho: ${dispatchScript}${scriptNow === 'current' ? '' : scriptNow === 'absent' ? ' falta' : scriptNow === 'outdated' ? ' desactualizado' : ' no gestionado (sin marca de AI-Hub; no se toca)'}`,
        'scripts',
        ENROLL_ACTION,
      );
      if (labelPermit(manifest).kind === 'withheld') {
        add(
          'despacho',
          'fail',
          'dispatch: label_update_unprotected — activado sin control.labels.mode: unprotected; no reclama, no pide ni lanza nada',
          'cron',
          'declara control.labels.mode: unprotected o ejecuta ai-hub control dispatch --disable',
        );
      }
    }

    let modelState: CheckState = 'nv';
    let modelLine = 'modelo: config.yaml ausente, ilegible o model vacío';
    const configText = await fs.readFile(path.join(profileDir, 'config.yaml'), 'utf8').catch(() => null);
    if (configText !== null) {
      try {
        const data = record(parseYaml(configText));
        const model = data.model;
        const value = typeof model === 'string'
          ? model.trim()
          : typeof model === 'object' && model !== null
            ? String((model as Record<string, unknown>).default ?? (model as Record<string, unknown>).model ?? '').trim()
            : '';
        if (value !== '') {
          modelState = 'ok';
          modelLine = 'modelo: configurado en el perfil';
        }
      } catch {
        // Un config.yaml ilegible no prueba un fallo: Hermes puede resolver el modelo por otras vías.
      }
    }
    add('modelo', modelState, modelLine, 'check');

    if (gatewayState === 'running') {
      add('gateway', 'ok', view.shared ? `gateway: en ejecución (multiplexor del perfil "${view.owner}")` : 'gateway: en ejecución', 'gateway');
    } else if (gatewayState === 'not-installed') {
      add('gateway', 'nv', 'gateway: no instalado (no verificable)', 'gateway');
    } else {
      add('gateway', 'fail', 'gateway: instalado pero no en ejecución', 'gateway', GATEWAY_RESTART_ACTION);
    }
    if (gatewayState === 'running') {
      lines.push(ownerLine(view));
    }

    // tracker-project-path D4: el poll necesita un tracker con proyecto; se lee el manifiesto y .ai-hub/.env, sin red.
    if (!manifest.tracker) {
      const keys = defaultTrackerKeysPresent(await readHarnessEnv(root));
      add(
        'tracker:project',
        'fail',
        'tracker:project: falta manifest.tracker; el poll no puede leer el tablero',
        'tracker',
        keys ? DECLARE_TRACKER_ACTION : 'ai-hub init',
      );
    } else {
      const project = await checkTrackerProject(root, manifest);
      add('tracker:project', project.ok ? 'ok' : 'fail', `tracker:project: ${project.detail}`, 'tracker', SET_PROJECT_ACTION);
    }

    for (const row of rows) {
      const tag = row.state === 'ok' ? '[OK]' : row.state === 'nv' ? '[NO VERIFICABLE]' : '[FAIL]';
      lines.push(`${tag} ${row.line}`);
    }
    lines.push(...notices);
    const failed = rows.find((row) => row.state === 'fail');
    if (failed === undefined) {
      return {
        code: 0,
        lines,
        ready: rows.filter((row) => row.state === 'ok').map((row) => row.component),
        missing: [],
      };
    }
    return {
      code: 1,
      lines,
      stage: failed.stage,
      ready: rows.filter((row) => row.state === 'ok').map((row) => row.component),
      missing: rows.filter((row) => row.state === 'fail').map((row) => row.component),
      action: failed.action ?? ENROLL_ACTION,
    };
  }

  const profileExists = await exists(profileDir);
  // host-profiles › Projects sharing a profile are bound to their own channels: antes de cualquier escritura.
  const conflict = profileExists ? await bindingConflict(profileDir, { profile, project: manifest.project.id, channel: settings.channelId, root: repo }) : null;
  if (conflict !== null) {
    return { code: 1, lines: [...lines, `[FAIL] ${conflict}`], stage: 'skill', action: ENROLL_ACTION };
  }
  let createdThisRun = false;
  let identityPending: string | null = null;
  let identityReason: 'edited' | 'unmarked' | null = null;
  if (profileExists) {
    const collision = await tokenCollision(home, profileDir);
    if (collision !== null) {
      return { code: 1, lines: [...lines, `[FAIL] colisión de token de bot: ${profile} comparte DISCORD_BOT_TOKEN con el perfil "${collision}"; no se escribe nada`] };
    }
  }
  const crons = profileExists ? await profileCommand(cli, profile, ['cron', 'list']) : { ok: false, stdout: '' };
  const scripts = scriptsDir(profileDir);
  const run = async (args: string[]): Promise<RunResult | void> => {
    const result = await cli.run(args);
    return result.status === 0 ? undefined : result;
  };
  const routeLabel = `webhook: ${names.route} → discord (deliver-only, script ${names.routeScript})`;
  // webhook-operativo (design §D5): el cron y control-poll.sh van antes del webhook; si este falla, queda el tick.
  const steps: Step[] = [
    {
      stage: 'profile',
      piece: 'perfil',
      label: `perfil: hermes profile create ${profile} --no-skills`,
      present: profileExists,
      create: async () => {
        const failed = await run(['profile', 'create', profile, '--no-skills']);
        if (!failed) {
          createdThisRun = true;
        }
        return failed;
      },
    },
    {
      stage: 'identity',
      piece: 'identidad',
      label: `identidad: ${path.join(profileDir, 'SOUL.md')} (bloque gestionado)`,
      present: (await inspectSoulIdentity(profileDir)) === 'present',
      create: async () => {
        const env = await readEnv(envFile);
        const soul = await ensureSoulIdentity(profileDir, {
          createdThisRun,
          saved: Boolean(env.DISCORD_BOT_TOKEN),
        });
        if (soul.state === 'pending') {
          identityPending = soul.action;
          identityReason = soul.reason;
          return { status: 1, stdout: '', stderr: soul.action ?? 'identidad pendiente' };
        }
        return undefined;
      },
    },
    {
      stage: 'skill',
      piece: 'skill',
      // 4.15: la skill también es gestionada, para que una instalación existente reciba la confirmación de cuatro palabras.
      ...(await scriptStep(path.join(profileDir, 'skills', names.skill, 'SKILL.md'), await render('hermes/SKILL.md', repo, skillVars(names, settings.channelId, manifest.project.id)), repo, 'skill', 'hermes-profile-skill')),
    },
    {
      stage: 'scripts',
      piece: 'scripts',
      ...(await scriptStep(path.join(scripts, names.script), await render('hermes/control-poll.sh', repo, pollVars(profileDir, profile, settings.pollJob, names.script)), repo)),
    },
    {
      stage: 'scripts',
      piece: 'scripts',
      ...(await scriptStep(path.join(scripts, names.routeScript), await render('hermes/gitlab-route.sh', repo), repo)),
    },
    {
      stage: 'cron',
      piece: 'cron',
      label: `cron: ${settings.pollJob} cada ${settings.pollMinutes} min → discord (sin agente, script ${names.script})`,
      present: crons.ok && listed(crons.stdout, settings.pollJob),
      create: () =>
        run([
          '-p', profile, 'cron', 'create', `every ${settings.pollMinutes}m`,
          '--name', settings.pollJob, '--no-agent', '--script', names.script, '--deliver', 'discord',
        ]),
    },
    // issue-driven-orchestration 9.1: script y job de despacho, solo con control.dispatch.enabled.
    ...(await dispatchSteps(manifest, profile, profileDir, scripts, repo, settings.pollMinutes, crons, run)),
  ];
  const ready: string[] = [];
  /** Fallo con su etapa, lo listo, lo que falta, la causa redactada y la acción (CO-M1, HC-03); nunca se lanza. */
  const failure = async (
    stage: string,
    headline: string,
    cause: string[],
    missing: string[],
    action?: string,
    pending = false,
  ): Promise<EnrollOutcome> => {
    const saved = Boolean((await readEnv(envFile)).DISCORD_BOT_TOKEN);
    const listo = [...new Set(ready.filter((piece) => !missing.includes(piece)))];
    if (saved) {
      listo.splice(listo.indexOf('perfil') + 1, 0, '.env');
    }
    const next = action ?? (saved ? ENROLL_ACTION : RETAKE_ACTION);
    lines.push(`[FAIL] ${headline}`, ...cause.slice(1).map((line) => `  ${line}`), `Siguiente: ${next}`);
    return { code: 1, lines, stage, ready: listo, missing, cause, saved, action: next, ...(pending ? { pending: true } : {}) };
  };
  for (const [index, step] of steps.entries()) {
    lines.push(`${step.present ? '[presente]' : options.mode === 'yes' ? '[creado]  ' : '[crear]   '} ${step.label}`);
    if (!step.present && options.mode === 'yes' && step.create) {
      let failed: RunResult | void;
      try {
        failed = await step.create();
      } catch (error) {
        // IO-01: una excepción dentro de una etapa es un fallo de esa etapa, no un error inesperado de init.
        failed = { status: null, stdout: '', stderr: '', error: (error as Error).message.split('\n')[0] };
      }
      if (failed) {
        const missing = [...new Set([...steps.slice(index).map((item) => item.piece), ...WEBHOOK_PIECES])];
        if (step.stage === 'identity' && identityPending !== null) {
          const saved = Boolean((await readEnv(envFile)).DISCORD_BOT_TOKEN);
          lines[lines.length - 1] = `[PENDIENTE] ${step.label}`;
          // Un bloque marcado cuyo hash no está en SOUL_HISTORY no es «sin adoptar»: está editado.
          const why = identityReason === 'edited' ? 'editado; el bloque no coincide con el historial' : 'sin adoptar';
          lines.push(`[FAIL] identidad: ${why}; ${identityPending}`);
          return {
            code: 1,
            lines,
            stage: 'identity',
            ready: [...new Set(ready)],
            missing,
            cause: [identityPending],
            saved,
            action: identityPending,
            pending: true,
          };
        }
        lines[lines.length - 1] = `[FALLO]   ${step.label}`;
        const cause = redactedCause(failed, await knownSecrets(home, envFile, options.secrets ?? []));
        return failure(step.stage, `${step.label.split(':')[0]}: Hermes devolvió ${cause[0]}`, cause, missing);
      }
    }
    if (step.present || options.mode === 'yes') {
      ready.push(step.piece);
    }
  }
  const checkHint = `Siguiente: ai-hub control enroll --check (credenciales de Discord en ${envFile})`;
  if (!(await exists(profileDir))) {
    // `--dry-run` sin perfil: la topología aún no se puede consultar; se describe el plan sin sondear nada.
    lines.push(
      `[crear]    plataforma webhook: bloque platforms.webhook (enabled, extra.port=${DEFAULT_WEBHOOK_PORT}) en el config.yaml del dueño del listener`,
      `[crear]    ${routeLabel}`,
      'GitLab (Settings > Webhooks del proyecto):',
      `  URL: https://<host-de-hermes>:${DEFAULT_WEBHOOK_PORT}/webhooks/${names.route} (con /p/${profile} delante si el listener es del perfil default)`,
      '  Eventos: Issues events (work items) y Merge request events',
      `  Secret token: el que genere Hermes en webhook_subscriptions.json del dueño del listener (ai-hub no lo imprime)`,
      checkHint,
    );
    return { code: 0, lines };
  }
  const waitCap = options.host.webhookWaitMs !== undefined ? { ms: options.host.webhookWaitMs, notice: null } : webhookWaitCap(options.host.env);
  if (waitCap.notice !== null) {
    lines.push(waitCap.notice);
  }
  let phase: Awaited<ReturnType<typeof webhookPhase>>;
  try {
    phase = await webhookPhase({
      cli,
      home,
      profile: profile,
      route: names.route,
      subscribeArgs: [
        '--events', 'Issue Hook,Merge Request Hook',
        '--script', names.routeScript,
        '--prompt', '{script_output}',
        '--deliver', 'discord',
        '--deliver-only',
        '--description', `ai-hub control ingest (${profile})`,
      ],
      routeLabel,
      mode: options.mode,
      probe: options.host.probeWebhook ?? ((port) => probeWebhook(port)),
      waitMs: waitCap.ms,
      ...(options.webhookOwner !== undefined ? { webhookOwner: options.webhookOwner } : {}),
      ...(options.confirmOwner ? { confirmOwner: options.confirmOwner } : {}),
      profileEnv: await readEnv(envFile),
      ownerEnv: readEnv,
      profileEnvFile: envFile,
      root,
      lines,
      ...(options.notify ? { notify: options.notify } : {}),
      listed,
      enrollAction: ENROLL_ACTION,
    });
  } catch (error) {
    // IO-01 y webhook-operativo 4.1: una excepción en la fase del webhook es un fallo de su etapa, sin pila.
    const first = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    phase = {
      restarted: false,
      port: DEFAULT_WEBHOOK_PORT,
      topology: { state: 'running', owner: profile, shared: false },
      failure: { stage: 'webhook-platform', headline: `plataforma webhook: ${first}`, cause: [first] },
    };
  }
  if (phase.failure) {
    const failed = phase.failure;
    const cause = failed.result
      ? redactedCause(failed.result, await knownSecrets(home, envFile, options.secrets ?? []))
      : (failed.cause ?? [failed.headline]);
    const headline = failed.result && failed.stage !== 'gateway' ? `${failed.headline}: Hermes devolvió ${cause[0]}` : failed.headline;
    const missing = failed.stage === 'webhook-route' ? ['ruta'] : failed.stage === 'gateway' ? ['gateway'] : WEBHOOK_PIECES;
    if (failed.stage === 'webhook-route') {
      ready.push('plataforma webhook');
    }
    const outcome = await failure(failed.stage, headline, cause, missing, failed.action, failed.pending === true);
    return { ...outcome, restarted: phase.restarted };
  }
  if (phase.starting) {
    // fabrica-verificable §D2/§D3: el bloque y la ruta existen; lo único sin verificar es que el puerto responda.
    const saved = Boolean((await readEnv(envFile)).DISCORD_BOT_TOKEN);
    const listo = [...new Set(ready)];
    if (saved) {
      listo.splice(listo.indexOf('perfil') + 1, 0, '.env');
    }
    lines.push(
      `[PENDIENTE] webhook: el gateway sigue arrancando tras ${phase.starting.seconds} s (tope; ${WEBHOOK_WAIT_ENV} lo cambia) · ${CHECK_WAIT_ACTION}`,
      `Siguiente: ${CHECK_WAIT_ACTION}`,
    );
    return {
      code: 1,
      lines,
      stage: 'webhook-platform',
      ready: [...listo, 'plataforma webhook (declarada)', 'ruta'],
      unverified: ['webhook escuchando'],
      missing: [],
      cause: [`GET http://127.0.0.1:${phase.port}/health: sin respuesta tras ${phase.starting.seconds} s`],
      saved,
      action: CHECK_WAIT_ACTION,
      pending: true,
      restarted: true,
      starting: true,
    };
  }
  if (phase.notVerifiable) {
    lines.push(checkHint);
    return { code: 0, lines, webhook: 'no-verificable', action: GATEWAY_INSTALL_ACTION };
  }
  const owner = { urlPath: phase.view!.urlPath, subscriptions: phase.view!.paths.subscriptions };
  lines.push(
    'GitLab (Settings > Webhooks del proyecto):',
    `  URL: https://<host-de-hermes>:${phase.port}${owner.urlPath(names.route)}`,
    '  Eventos: Issues events (work items) y Merge request events',
    `  Secret token: el que generó Hermes, en ${owner.subscriptions} (ai-hub no lo imprime)`,
    checkHint,
  );
  return { code: 0, lines, restarted: phase.restarted, webhook: 'listening' };
}
