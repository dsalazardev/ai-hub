import path from 'node:path';
import { readState, StateCorruptError, StateVersionError, updateState } from '../harness/state-store.js';
import { TEMPLATE_EFFECTS } from './dispatch-effects.js';

/**
 * Registro de despacho (issue-driven-orchestration D2): `.ai-hub/runs/control/state/dispatch.json`, escrito solo por
 * el despachador (`ai-hub control dispatch`) y leído en solo lectura por tick, decide y apply. Mapea una issue a su
 * pista, feature, rama y worktree sin editar su descripción. Esquema cerrado: identificadores, estados, rutas
 * relativas, hashes y fechas; nunca el texto de la issue ni el del task file.
 */

export const TRACKS = ['feature', 'bug', 'constitution', 'assessment'] as const;
export type Track = (typeof TRACKS)[number];

export const RUN_STATES = ['launching', 'running', 'ended'] as const;
export type RunState = (typeof RUN_STATES)[number];

export const REQUEST_STATES = ['pending', 'approved', 'rejected', 'consumed', 'revoked', 'expired'] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

/** Cierre de un run de la ronda: solo uno aceptado habilita las decisiones de esa ronda (D20). */
export interface DispatchClosing {
  run: string;
  state: string;
  accepted: boolean;
  at: string;
}

export interface DispatchEntry {
  iid: number;
  project: string;
  track: Track | null;
  triage: 'marker' | 'template' | null;
  template: string | null;
  stage: string | null;
  round: number;
  feature: string | null;
  branch: string | null;
  worktree: string | null;
  requestId: string | null;
  requestState: RequestState | null;
  run: string | null;
  runState: RunState | null;
  closings: Record<string, DispatchClosing>;
  lease: { owner: string; expiresAt: string } | null;
  attempts: number;
  nextAttemptAt: string | null;
  lastReason: string | null;
  clarifyNoteId: number | null;
  humanSignalAt: string | null;
  taskPath: string | null;
  taskSha256: string | null;
  taskNonce: string | null;
  adopted: boolean;
  createdAt: string;
  updatedAt: string;
  /** Paso del despachador (máquina de estados de design.md); ausente en entradas solo adoptadas. */
  step?: DispatchStep;
  /** Claim reanudable (D7): 1 entrada, 2 asociación, 3 etiqueta, 4 nota. */
  claimStep?: number;
  /** Slug de bug o assessment validado (D3). */
  subject?: string | null;
  /** Etiqueta `ai::` vista al bloquear: un cambio humano posterior la desbloquea (D12). */
  labelAtBlock?: string | null;
  /** Hash del cuerpo al empezar a esperar una nota humana o un cambio de descripción (D14). */
  bodySha256?: string | null;
  /** Ids de las notas humanas que son evidencia de la ronda actual (re-render determinista, D21). */
  evidenceNotes?: number[];
  /** Motivo saneado de un rechazo de spec que entra como evidencia de la ronda siguiente. */
  rejection?: string | null;
  /** Cabeza remota de la rama al lanzar (D9: `unexpected_push`, solo detección). */
  remoteHead?: string | null;
  /** Petición de cambio en draft abierta por la entrega. */
  changeRequest?: number | null;
  /**
   * Entradas estables de la petición en curso (D21, idempotencia ante caídas): se guardan ANTES de registrar la
   * petición, así que una invocación que reanuda tras una caída recalcula el mismo hash (misma caducidad, base y nonce)
   * en vez de crear una segunda petición pendiente.
   */
  draft?: RequestDraft | null;
  /** Paso en el que se produjo el bloqueo: un bloqueo del reclamo se reanuda por el reclamo (D7, D12). */
  blockedFrom?: DispatchStep | null;
}

export interface RequestDraft {
  round: number;
  template: string;
  requestId: string;
  nonce: string;
  taskSha256: string;
  expiresAt: string;
  base: string;
  seal: string | null;
  maxMinutes: number;
  taskPath: string;
}

export const DISPATCH_STEPS = ['claim', 'request', 'grant', 'run', 'spec', 'proposal', 'clarify', 'note', 'deliver', 'review', 'blocked', 'done'] as const;
export type DispatchStep = (typeof DISPATCH_STEPS)[number];

/** Avisos únicos del despachador (D16): caída del tracker y aislamiento sin verificar. Clave reservada `_notices`. */
export interface DispatchNotices {
  outage: string | null;
  isolation: string | null;
  /** Parada por configuración (política de etiquetas, identidad del bot): huella del último aviso. */
  stop?: string | null;
}

export const NOTICES_KEY = '_notices';

export type RegistryRead =
  | { ok: true; entries: Map<number, DispatchEntry> }
  | { ok: false; reason: 'dispatch_registry'; detail: string };

const HEX64 = /^[a-f0-9]{64}$/;
const NONCE = /^[a-f0-9]{24}$/;

const isString = (value: unknown): value is string => typeof value === 'string';
const isInt = (value: unknown): value is number => Number.isInteger(value);
const nullable = <T>(value: unknown, check: (item: unknown) => item is T): boolean => value === null || check(value);
const optional = <T>(value: unknown, check: (item: unknown) => item is T): boolean => value === undefined || value === null || check(value);
const isDate = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isHex = (value: unknown): value is string => typeof value === 'string' && HEX64.test(value);
const isNonce = (value: unknown): value is string => typeof value === 'string' && NONCE.test(value);
const oneOf =
  <T extends string>(allowed: readonly T[]) =>
  (value: unknown): value is T =>
    typeof value === 'string' && (allowed as readonly string[]).includes(value);
const isTemplate = (value: unknown): value is string => typeof value === 'string' && Object.prototype.hasOwnProperty.call(TEMPLATE_EFFECTS, value);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Ruta relativa dentro del proyecto: sin absolutas, sin `..` y sin separadores de Windows ambiguos. */
const isRelative = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && !path.isAbsolute(value) && !/^[A-Za-z]:/.test(value) && !value.split(/[\\/]/).includes('..');

/**
 * Ruta de un task file despachado (D21): absoluta, `…/ai-hub-task-<sufijo>/task.md`. Los limpiadores borran el
 * directorio padre de esta ruta, así que una ruta de otra forma no se acepta nunca.
 */
export function isTaskPath(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value) && path.basename(value) === 'task.md' && /^ai-hub-task-[A-Za-z0-9]+$/.test(path.basename(path.dirname(value)));
}

function isClosing(value: unknown): value is DispatchClosing {
  return isObject(value) && isString(value.run) && isString(value.state) && typeof value.accepted === 'boolean' && isDate(value.at);
}

function isLease(value: unknown): value is { owner: string; expiresAt: string } {
  return isObject(value) && isString(value.owner) && isDate(value.expiresAt);
}

function isDraft(value: unknown): value is RequestDraft {
  return (
    isObject(value) &&
    isInt(value.round) &&
    (value.round as number) >= 1 &&
    isTemplate(value.template) &&
    isHex(value.requestId) &&
    isNonce(value.nonce) &&
    isHex(value.taskSha256) &&
    isDate(value.expiresAt) &&
    isString(value.base) &&
    nullable(value.seal, isHex) &&
    isInt(value.maxMinutes) &&
    (value.maxMinutes as number) > 0 &&
    isTaskPath(value.taskPath)
  );
}

/**
 * Una entrada leída de un archivo: se valida campo a campo, con los objetos anidados, contra la forma de D2. Una
 * entrada con cualquier campo fuera del esquema detiene el registro entero (`dispatch_registry`) sin reescribirlo:
 * los limpiadores usan sus rutas, así que nada no verificado llega a borrarse.
 */
function isEntry(value: unknown): value is DispatchEntry {
  if (!isObject(value)) {
    return false;
  }
  const entry = value;
  return (
    isInt(entry.iid) &&
    (entry.iid as number) > 0 &&
    isString(entry.project) &&
    isInt(entry.round) &&
    (entry.round as number) >= 1 &&
    nullable(entry.track, oneOf(TRACKS)) &&
    nullable(entry.triage, oneOf(['marker', 'template'] as const)) &&
    nullable(entry.template, isTemplate) &&
    nullable(entry.stage, oneOf(['authoring', 'bug-fix', 'implementation'] as const)) &&
    nullable(entry.feature, isString) &&
    nullable(entry.branch, isString) &&
    nullable(entry.worktree, isRelative) &&
    nullable(entry.requestId, isHex) &&
    nullable(entry.requestState, oneOf(REQUEST_STATES)) &&
    nullable(entry.run, isString) &&
    nullable(entry.runState, oneOf(RUN_STATES)) &&
    isObject(entry.closings) &&
    Object.entries(entry.closings).every(([round, closing]) => /^[1-9][0-9]*$/.test(round) && isClosing(closing)) &&
    nullable(entry.lease, isLease) &&
    isInt(entry.attempts) &&
    (entry.attempts as number) >= 0 &&
    nullable(entry.nextAttemptAt, isDate) &&
    nullable(entry.lastReason, isString) &&
    nullable(entry.clarifyNoteId, isInt) &&
    nullable(entry.humanSignalAt, isDate) &&
    nullable(entry.taskPath, isTaskPath) &&
    nullable(entry.taskSha256, isHex) &&
    nullable(entry.taskNonce, isNonce) &&
    typeof entry.adopted === 'boolean' &&
    isDate(entry.createdAt) &&
    isDate(entry.updatedAt) &&
    optional(entry.step, oneOf(DISPATCH_STEPS)) &&
    (entry.claimStep === undefined || (isInt(entry.claimStep) && (entry.claimStep as number) >= 1 && (entry.claimStep as number) <= 4)) &&
    optional(entry.subject, isString) &&
    optional(entry.labelAtBlock, isString) &&
    optional(entry.bodySha256, isHex) &&
    (entry.evidenceNotes === undefined || (Array.isArray(entry.evidenceNotes) && entry.evidenceNotes.every(isInt))) &&
    optional(entry.rejection, isString) &&
    optional(entry.remoteHead, isString) &&
    optional(entry.changeRequest, isInt) &&
    optional(entry.draft, isDraft) &&
    optional(entry.blockedFrom, oneOf(DISPATCH_STEPS))
  );
}

/**
 * Lee el registro. Uno corrupto, de versión más nueva o con una entrada fuera del esquema no se reescribe: quien lo
 * lee se detiene con `dispatch_registry` (3.1) y lo nombra.
 */
export async function readRegistry(root: string): Promise<RegistryRead> {
  let records: Record<string, unknown>;
  try {
    records = (await readState<unknown>(root, 'dispatch')).records;
  } catch (error) {
    if (error instanceof StateCorruptError || error instanceof StateVersionError) {
      return { ok: false, reason: 'dispatch_registry', detail: error.message };
    }
    throw error;
  }
  const entries = new Map<number, DispatchEntry>();
  for (const [key, value] of Object.entries(records)) {
    if (key === NOTICES_KEY) {
      continue;
    }
    if (!isEntry(value) || String(value.iid) !== key) {
      return { ok: false, reason: 'dispatch_registry', detail: `la entrada ${key} del registro de despacho no tiene la forma esperada; se conserva sin tocar` };
    }
    entries.set(value.iid, value);
  }
  return { ok: true, entries };
}

/** Entrada nueva de una issue, sin pista ni feature: las fija el cierre aceptado de la autoría (D3). */
export function newEntry(project: string, iid: number, now: Date, adopted: boolean): DispatchEntry {
  const at = now.toISOString();
  return {
    iid,
    project,
    track: null,
    triage: null,
    template: null,
    stage: null,
    round: 1,
    feature: null,
    branch: null,
    worktree: null,
    requestId: null,
    requestState: null,
    run: null,
    runState: null,
    closings: {},
    lease: null,
    attempts: 0,
    nextAttemptAt: null,
    lastReason: null,
    clarifyNoteId: null,
    humanSignalAt: null,
    taskPath: null,
    taskSha256: null,
    taskNonce: null,
    adopted,
    createdAt: at,
    updatedAt: at,
  };
}

/** Escritura del registro: solo el despachador la llama. Un registro ilegible detiene la escritura sin tocarlo. */
export async function updateRegistry(root: string, mutate: (entries: Map<number, DispatchEntry>) => void): Promise<void> {
  const current = await readRegistry(root);
  if (!current.ok) {
    throw new Error(`${current.reason}: ${current.detail}`);
  }
  await updateState<DispatchEntry | DispatchNotices>(root, 'dispatch', (records) => {
    const entries = new Map<number, DispatchEntry>(
      Object.entries(records)
        .filter(([key]) => key !== NOTICES_KEY)
        .map(([, entry]) => [(entry as DispatchEntry).iid, entry as DispatchEntry]),
    );
    mutate(entries);
    const notices = records[NOTICES_KEY];
    return {
      ...Object.fromEntries([...entries.entries()].sort(([a], [b]) => a - b).map(([iid, entry]) => [String(iid), entry])),
      ...(notices !== undefined ? { [NOTICES_KEY]: notices } : {}),
    };
  });
}

export async function readNotices(root: string): Promise<DispatchNotices> {
  const records = (await readState<DispatchNotices>(root, 'dispatch')).records;
  const notices = records[NOTICES_KEY];
  return { outage: notices?.outage ?? null, isolation: notices?.isolation ?? null, stop: notices?.stop ?? null };
}

/** Actualiza los avisos únicos; devuelve el valor anterior. */
export async function updateNotices(root: string, patch: Partial<DispatchNotices>): Promise<DispatchNotices> {
  let previous: DispatchNotices = { outage: null, isolation: null };
  await updateState<DispatchEntry | DispatchNotices>(root, 'dispatch', (records) => {
    previous = (records[NOTICES_KEY] as DispatchNotices | undefined) ?? previous;
    return { ...records, [NOTICES_KEY]: { ...previous, ...patch } };
  });
  return previous;
}

/**
 * `--adopt <iid>` (D1): incorpora una issue anterior a `since` o sin fecha. Solo registra el iid como adoptado; no
 * reclama ni toca la issue. Idempotente: adoptar dos veces deja una sola entrada.
 */
export async function adoptIssue(root: string, project: string, iid: number, now: Date): Promise<'adopted' | 'already'> {
  let outcome: 'adopted' | 'already' = 'already';
  await updateRegistry(root, (entries) => {
    const existing = entries.get(iid);
    if (existing === undefined) {
      entries.set(iid, newEntry(project, iid, now, true));
      outcome = 'adopted';
    } else if (!existing.adopted) {
      entries.set(iid, { ...existing, adopted: true, updatedAt: now.toISOString() });
      outcome = 'adopted';
    }
  });
  return outcome;
}

/** Cierre aceptado de la ronda actual, si lo hay. Un cierre de otra ronda nunca cuenta (D20). */
export function acceptedClosing(entry: DispatchEntry): DispatchClosing | null {
  const closing = entry.closings[String(entry.round)];
  return closing !== undefined && closing.accepted ? closing : null;
}

/**
 * Por qué decide no publica ninguna decisión para una issue del registro (D20), o `null` si puede: una petición
 * pendiente o aprobada sin consumir, un run activo, o ningún cierre aceptado de la ronda actual. Una petición
 * consumida no habilita nada por sí sola; una rechazada, revocada o vencida tampoco.
 */
export function decisionHold(entry: DispatchEntry): string | null {
  if (entry.requestState === 'pending' || entry.requestState === 'approved') {
    return `petición de la ronda ${entry.round} ${entry.requestState === 'pending' ? 'pendiente' : 'aprobada sin consumir'}`;
  }
  if (entry.requestState === 'rejected' || entry.requestState === 'revoked' || entry.requestState === 'expired') {
    return `petición de la ronda ${entry.round} ${entry.requestState}: la aplica el despachador`;
  }
  if (entry.runState === 'launching' || entry.runState === 'running') {
    return `run de la ronda ${entry.round} en ${entry.runState}`;
  }
  if (acceptedClosing(entry) === null) {
    return `sin cierre aceptado de la ronda ${entry.round}`;
  }
  return null;
}

/** Ronda de una decisión despachada frente al registro: `null` si sigue vigente, o el motivo de `stale_round`. */
export function staleRound(entry: DispatchEntry | undefined, round: number): string | null {
  if (entry === undefined) {
    return 'la issue ya no está en el registro de despacho';
  }
  if (entry.round !== round) {
    return `la decisión es de la ronda ${round} y la actual es la ${entry.round}`;
  }
  if (entry.runState === 'launching' || entry.runState === 'running') {
    return `la ronda ${round} tiene un run en ${entry.runState}`;
  }
  if (acceptedClosing(entry) === null) {
    return `la ronda ${round} no tiene un cierre aceptado`;
  }
  return null;
}
