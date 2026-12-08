import { spawnSync } from 'node:child_process';
import { HARNESS_ENV_FILE, readHarnessEnv } from '../env/dotenv.js';
import type { FetchLike } from '../env/doctor.js';
import {
  MANIFEST_PROJECT_SOURCE,
  PROJECT_RULE_MESSAGES,
  legacyProjectSource,
  resolveProject,
  trackerDescriptor,
  TRACKER_DESCRIPTORS,
  validateProject,
  type ProjectRule,
  type TrackerKind,
} from '../control/tracker.js';
import { readManifestDocument } from '../manifest/write.js';
import { flagString } from './args.js';
import { DECLARE_TRACKER_ACTION } from './integrations.js';
import { declareTracker, DEFAULT_TRACKER, inspectManifestTracker } from './onboarding.js';
import type { CliContext, ParsedArgs } from './types.js';

/**
 * tracker-project-path: la ruta del proyecto del tracker en `manifest.tracker.project`. Aquí viven el prellenado desde
 * `git remote` (D7), la verificación opcional (D8) y los pasos comunes de `ai-hub tracker set-project` y de
 * `init --yes --declare-tracker --tracker-project` (D8, pasos 2-5). Nunca se escribe `.ai-hub/.env`.
 */

const VERIFY_TIMEOUT_MS = 10_000;

/** `fetch` de la verificación; los tests lo sustituyen por uno grabado y nunca tocan la red. */
let verifyFetch: FetchLike | null = null;

export function setProjectVerifyFetch(next: FetchLike | null): void {
  verifyFetch = next;
}

/** `manifest.tracker` tal como está escrito (tipo y nombres de variables); por defecto, los de GitLab. */
async function declaredTracker(root: string): Promise<{ kind: TrackerKind; urlEnv: string; tokenEnv: string }> {
  const loaded = await readManifestDocument(root);
  const block = 'state' in loaded ? null : (loaded.doc.toJS() as { tracker?: Record<string, unknown> } | null)?.tracker;
  return {
    // R-019: el tipo se reconoce por los descriptores, nunca comparándolo con un nombre de producto.
    kind: typeof block?.kind === 'string' && Object.hasOwn(TRACKER_DESCRIPTORS, block.kind) ? (block.kind as TrackerKind) : DEFAULT_TRACKER.kind,
    urlEnv: typeof block?.urlEnv === 'string' ? block.urlEnv : DEFAULT_TRACKER.urlEnv,
    tokenEnv: typeof block?.tokenEnv === 'string' ? block.tokenEnv : DEFAULT_TRACKER.tokenEnv,
  };
}

/** Host y ruta de una URL de remoto (https, ssh:// o scp); `null` si no se reconoce. */
export function parseRemote(remote: string): { host: string; path: string } | null {
  const text = remote.trim();
  const url = /^(?:https?|ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(text);
  const scp = url ? null : /^(?:[^@/]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(text);
  const match = url ?? scp;
  if (!match) {
    return null;
  }
  const project = match[2].replace(/\/+$/, '').replace(/\.git$/i, '');
  return { host: match[1].toLowerCase(), path: project };
}

/** Hostname de la URL del tracker, sin puerto ni mayúsculas; `null` si no es una URL. */
function trackerHost(trackerUrl: string): string | null {
  try {
    return new URL(trackerUrl.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Proyecto sugerido desde `git remote get-url origin` cuando su host es el del tracker; sin red y solo lectura. */
export function remoteDefault(root: string, trackerUrl: string, kind: TrackerKind = 'gitlab'): string | null {
  const result = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', shell: false, windowsHide: true });
  if (result.error || result.status !== 0) {
    return null;
  }
  const remote = parseRemote(result.stdout ?? '');
  const host = trackerHost(trackerUrl);
  if (remote === null || host === null || remote.host !== host) {
    return null;
  }
  const checked = validateProject(kind, remote.path);
  return checked.ok ? checked.raw : null;
}

export type VerifyOutcome =
  | { outcome: 'ok'; canonical: string }
  | { outcome: 'unauthorized' | 'not_found' | 'unreachable' | 'timeout'; status?: number };

/** Una lectura GET del proyecto con el token configurado (D8); el token nunca sale en un mensaje. */
export async function verifyProject(
  kind: TrackerKind,
  base: string,
  token: string,
  raw: string,
  doFetch: FetchLike = verifyFetch ?? ((target, init) => fetch(target, init)),
): Promise<VerifyOutcome> {
  const descriptor = trackerDescriptor(kind);
  // El segmento sale del resolvedor compartido: la misma codificación que el resto de URLs del tracker.
  const resolution = resolveProject({ tracker: { kind, urlEnv: '', tokenEnv: '', project: raw } }, {}, descriptor);
  const segment = resolution.state === 'resolved' ? resolution.segment : raw;
  try {
    const response = await doFetch(descriptor.projectUrl(base, segment), {
      headers: descriptor.authHeaders(token),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      return { outcome: 'unauthorized', status: response.status };
    }
    if (response.status !== 200) {
      return { outcome: response.status === 404 ? 'not_found' : 'unreachable', status: response.status };
    }
    const canonical = descriptor.canonicalProject(await response.json().catch(() => null));
    return typeof canonical === 'string' && canonical !== '' ? { outcome: 'ok', canonical } : { outcome: 'unreachable', status: 200 };
  } catch (error) {
    return { outcome: (error as { name?: string }).name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

/** Aviso de una verificación fallida: nunca cambia el código de salida ni bloquea la escritura. */
export function verifyWarning(result: Exclude<VerifyOutcome, { outcome: 'ok' }>): string {
  const reason =
    result.outcome === 'unauthorized'
      ? `el token no está autorizado (HTTP ${result.status})`
      : result.outcome === 'not_found'
        ? 'HTTP 404: el proyecto no existe o el token no lo ve'
        : result.outcome === 'timeout'
          ? 'sin respuesta en 10 s'
          : `sin respuesta válida del tracker${result.status !== undefined ? ` (HTTP ${result.status})` : ''}`;
  return `aviso: no se pudo verificar el proyecto (${reason}); se guarda tal como lo escribiste`;
}

/** Pregunta del proyecto (tracker-project-path D5): genérica, sin nombres de proyectos reales (gate de acoplamiento). */
export const PROJECT_QUESTION =
  'Ruta del proyecto en GitLab: la parte de la URL del proyecto después del host, sin .git (puede incluir subgrupos). ' +
  'Ejemplo: grupo/subgrupo/proyecto para https://gitlab.example.com/grupo/subgrupo/proyecto. ' +
  'En GitLab: página del proyecto › Code/Clone › copia la URL HTTPS.';

export const PROJECT_VERIFY_OFFER = '¿Comprobar ahora que el token ve ese proyecto? (escribe "s"; vacío = no)';

/** Marca que deja el proyecto pendiente cuando la pregunta trae un valor por defecto (Enter lo acepta). */
export const PROJECT_SKIP = '-';

export function projectPrompt(suggested: string | null): string {
  return suggested === null
    ? `${PROJECT_QUESTION} Vacío = dejarlo pendiente.`
    : `${PROJECT_QUESTION} Enter = ${suggested} (de git remote origin); escribe ${PROJECT_SKIP} para dejarlo pendiente.`;
}

/** Respuestas de la pregunta: `null` cancela, `''` deja pendiente, o la ruta validada (cruda). */
export async function askProject(
  ask: (message: string) => Promise<string | null>,
  say: (line: string) => void,
  suggested: string | null,
  kind: TrackerKind = 'gitlab',
): Promise<string | null> {
  for (;;) {
    const answer = await ask(projectPrompt(suggested));
    if (answer === null) {
      return null;
    }
    const typed = answer.trim();
    if (typed === '' && suggested !== null) {
      return suggested;
    }
    if (typed === '' || typed === PROJECT_SKIP) {
      return '';
    }
    const checked = validateProject(kind, typed);
    if (checked.ok) {
      return checked.raw;
    }
    say(`tracker: la ruta no es válida (${ruleMessage(checked.rule)}); escríbela de nuevo`);
  }
}

export function ruleMessage(rule: ProjectRule): string {
  return `${rule}: ${PROJECT_RULE_MESSAGES[rule]}`;
}

export type SetProjectResult =
  | { state: 'written' | 'unchanged'; raw: string; warning: string | null }
  | { state: 'no-tracker' }
  | { state: 'invalid'; rule: ProjectRule }
  | { state: 'conflict'; message: string }
  | { state: 'manifest'; problem: string };

export interface SetProjectOptions {
  verify?: boolean;
  notify?: (line: string) => void;
  /** Sin bloque `tracker`: declararlo con el proyecto (`--declare-tracker`) en vez de rechazar. */
  declare?: boolean;
}

/**
 * Pasos 1-5 de D8: sin bloque se rechaza (o se declara con `declare`); se valida; con `verify` se verifica y la ruta
 * canónica sustituye a la escrita; se compara con la variable heredada de `.ai-hub/.env` (solo lectura); se escribe solo
 * `manifest.tracker.project` y se re-sella el lock.
 */
export async function setTrackerProject(root: string, input: string, options: SetProjectOptions = {}): Promise<SetProjectResult> {
  const declared = await inspectManifestTracker(root);
  if (declared.state === 'absent') {
    return { state: 'manifest', problem: 'no hay manifest.yaml' };
  }
  if (declared.state === 'invalid') {
    return { state: 'manifest', problem: `manifest.yaml ${declared.problem}` };
  }
  if (declared.state === 'missing' && !options.declare) {
    return { state: 'no-tracker' };
  }
  // El bloque se lee del documento, no del cargador: un proyecto inválido ya guardado no impide repararlo.
  const tracker = declared.state === 'missing' ? { ...DEFAULT_TRACKER } : await declaredTracker(root);
  const checked = validateProject(tracker.kind, input);
  if (!checked.ok) {
    return { state: 'invalid', rule: checked.rule };
  }
  const env = (await readHarnessEnv(root)) ?? {};
  let candidate = checked.raw;
  let warning: string | null = null;
  if (options.verify) {
    const base = env[tracker.urlEnv];
    const token = env[tracker.tokenEnv];
    const result =
      base && token
        ? await verifyProject(tracker.kind, base, token, candidate)
        : ({ outcome: 'unreachable' } as const);
    if (result.outcome === 'ok') {
      candidate = result.canonical;
    } else {
      warning = base && token ? verifyWarning(result) : `aviso: no se verificó el proyecto (faltan ${tracker.urlEnv} o ${tracker.tokenEnv} en ${HARNESS_ENV_FILE}); se guarda tal como lo escribiste`;
    }
  }
  const descriptor = trackerDescriptor(tracker.kind);
  const resolution = resolveProject({ tracker: { ...tracker, project: candidate } }, env, descriptor);
  if (resolution.state === 'invalid') {
    return {
      state: 'conflict',
      message: `${resolution.source} no es válida (${ruleMessage(resolution.rule)}); quita ${descriptor.projectEnvKey} de ${HARNESS_ENV_FILE} a mano y repite`,
    };
  }
  if (resolution.state === 'conflict') {
    const advice =
      resolution.caseOnly && !options.verify
        ? 'solo cambian las mayúsculas: repite con --verify para guardar la forma canónica del tracker'
        : `quita ${descriptor.projectEnvKey} de ${HARNESS_ENV_FILE} a mano o escribe el mismo proyecto`;
    return {
      state: 'conflict',
      message: `la ruta no coincide con ${legacyProjectSource(descriptor)} (${MANIFEST_PROJECT_SOURCE} no se escribió); ${advice}`,
    };
  }
  const outcome = await declareTracker(root, options.notify, { project: candidate });
  if (outcome.state === 'invalid') {
    return { state: 'manifest', problem: `manifest.yaml ${outcome.problem}` };
  }
  if (outcome.state === 'absent') {
    return { state: 'manifest', problem: 'no hay manifest.yaml' };
  }
  return { state: outcome.state === 'kept' ? 'unchanged' : 'written', raw: candidate, warning };
}

const TRACKER_USAGE = 'Uso: ai-hub tracker set-project <ruta> [--verify]';

/** `ai-hub tracker set-project <ruta> [--verify]`: 0 escrito o igual; 2 en cualquier rechazo; nunca 1. */
export async function cmdTracker(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [sub, value, extra] = args.positionals;
  if (sub !== 'set-project' || value === undefined || extra !== undefined || flagString(args, 'verify') !== null) {
    ctx.io.err(TRACKER_USAGE);
    return 2;
  }
  const result = await setTrackerProject(ctx.root, value, {
    verify: args.flags.verify === true,
    notify: (line) => ctx.io.err(line),
  });
  switch (result.state) {
    case 'no-tracker':
      ctx.io.err(`tracker: manifest.yaml no declara el tracker; decláralo con ${DECLARE_TRACKER_ACTION} --tracker-project <ruta> (no se escribió nada)`);
      return 2;
    case 'invalid':
      ctx.io.err(`tracker: la ruta no es válida (${ruleMessage(result.rule)}); no se escribió nada`);
      return 2;
    case 'conflict':
      ctx.io.err(`tracker: ${result.message}`);
      return 2;
    case 'manifest':
      ctx.io.err(`tracker: ${result.problem}; no se escribió nada`);
      return 2;
    default:
      if (result.warning) {
        ctx.io.err(`tracker: ${result.warning}`);
      }
      ctx.io.out(
        result.state === 'unchanged'
          ? `tracker: ${MANIFEST_PROJECT_SOURCE} ya era ${result.raw}; nada que cambiar`
          : `tracker: ${MANIFEST_PROJECT_SOURCE} = ${result.raw}; sync.lock.json sellado y ${HARNESS_ENV_FILE} sin tocar`,
      );
      return 0;
  }
}
