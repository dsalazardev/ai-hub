import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { git, readAssociations, ensureAssociation, DeliveryError, type Association } from '../delivery/association.js';
import { inspectLock, LockHeldError, projectLockPath, withLock } from '../harness/lock.js';
import { readState } from '../harness/state-store.js';
import type { ProjectManifest } from '../manifest/manifest.js';
import type { RunIndex } from '../runner/orchestrate.js';
import { worktreeLockPath } from '../runner/process.js';
import type { ContextCheck } from '../runner/execution.js';
import { invalidEffect, scopeViolations, TEMPLATE_EFFECTS, TEMPLATE_STAGE, TRACK_AUTHORING, TRIAGE_TEMPLATE, type DispatchTemplate } from './dispatch-effects.js';
import { acceptedClosing, newEntry, readNotices, readRegistry, updateNotices, updateRegistry, type DispatchEntry, type RequestDraft, type Track } from './dispatch-registry.js';
import { capBytes, neutralize, newTaskNonce, removeTaskFile, renderTask, restoreTaskFile, taskFilePath, taskFileSha, taskSha256, writeTaskFileAt } from './dispatch-task.js';
import { markerTrack, triagePath, validateTrack } from './dispatch-track.js';
import { revokeGrant } from './grants.js';
import { decisionId, DEFAULT_POLL_MINUTES, openDecisionsFor, readDecisions, recordDecision, withLedgerLock, type Decision } from './ledger.js';
import { labelPermit, UNPROTECTED_TEXT, withIssueLock } from './label-policy.js';
import { MIN_HASH_PREFIX } from './reply.js';
import { readRequests, requestHash, submitRequest, type ExecutionRequest, type ExecutionRequestInput } from './requests.js';
import { approvedHashFrom, FEATURE_MARKER, sealFor } from './tick.js';
import { TrackerError, type MergeEvidence, type TrackerIssue, type TrackerNote } from './tracker.js';

/**
 * Motor del despachador (issue-driven-orchestration D1, D4, D5, D7, D9, D12, D14, D16, D19, D20, D21). Determinista y
 * sin LLM: lo ejecuta el job `--no-agent` del perfil de control con `ai-hub control dispatch`. En cada invocación, bajo
 * el lock `dispatch` sin espera, reconcilia el run activo y toma como mucho una acción nueva (claim, petición,
 * lanzamiento, evaluación o entrega) sobre el iid menor, e imprime como mucho un mensaje. Nunca aprueba, nunca escribe
 * `ai::spec-ready` ni `ai::in-dev`, y su propia lógica nunca hace push ni abre un cambio: la entrega es el proceso
 * `ai-hub delivery open`.
 */

const TODO_LABEL = 'ai::todo';
const IN_SPEC = 'ai::in-spec';
const IN_DEV = 'ai::in-dev';
const IN_REVIEW = 'ai::in-review';
const DONE = 'ai::done';
const BLOCKED = 'ai::blocked';
const RETRY_INTERVALS = [1, 2, 4];
const MAX_PRESTART_RETRIES = 3;
const LEASE_EXTRA_MINUTES = 10;
const REQUEST_MAX_MINUTES = 60;

export type FailureClass = 'infrastructure' | 'runner' | 'configuration' | 'policy' | 'specification' | 'logic' | 'tests' | 'limits';

/** Clase de cada código (D12). */
export function classify(reason: string): FailureClass {
  if (['no_eligible_harness', 'exhausted', 'no_harness_started', 'task_file_missing', 'reconcile_required', 'consumed_unregistered', 'worktree_locked', 'workspace_unprepared', 'target_mismatch'].includes(reason)) {
    return 'runner';
  }
  if (['projection_missing', 'lock_stale', 'manifest_unreadable', 'write_unverified', 'unknown_target', 'effects_invalid', 'project_mismatch', 'base_unresolvable', 'branch_foreign', 'branch_shared', 'delivery_base_missing'].includes(reason)) {
    return 'configuration';
  }
  if (['track_undeclared', 'track_ambiguous', 'track_mismatch', 'feature_ambiguous', 'slug_ambiguous', 'slug_preexisting', 'artifact_missing', 'mapping_conflict', 'grant_seal', 'clarification_rounds'].includes(reason)) {
    return 'specification';
  }
  if (['FAILED', 'PARTIAL', 'NEEDS_WORK', 'converge_rounds'].includes(reason)) {
    return 'tests';
  }
  if (['timeout'].includes(reason)) {
    return 'limits';
  }
  if (['git_failed', 'tracker_unreachable'].includes(reason)) {
    return 'infrastructure';
  }
  if (['BLOCKED', 'NOT_APPLIED', 'closing_rejected', 'context_unverified', 'invalid_status', 'run_mismatch', 'NEEDS_REPRODUCTION', 'unexpected_state'].includes(reason)) {
    return 'logic';
  }
  return 'policy';
}

/** Acción siguiente por código (nota de bloqueo). */
function actionFor(reason: string): string {
  switch (reason) {
    case 'projection_missing':
    case 'lock_stale':
      return 'ai-hub sync';
    case 'reconcile_required':
    case 'consumed_unregistered':
      return 'revisa la rama y el worktree (intactos) y mueve la etiqueta para reintentar';
    case 'push_rejected':
      return 'integra la rama remota a mano y mueve la etiqueta para reintentar';
    case 'clarification_rounds':
      return 'aclara la issue y mueve la etiqueta para una ronda nueva';
    default:
      return 'corrige la causa y mueve la etiqueta fuera de ai::blocked para una ronda nueva';
  }
}

export interface DispatchTracker {
  kind: 'gitlab' | 'github';
  baseUrl: string;
  projectPath: string;
  currentUserId(): Promise<number | null>;
  labelledIssues(): Promise<TrackerIssue[]>;
  issue(iid: number): Promise<TrackerIssue>;
  issueNotes(iid: number): Promise<TrackerNote[]>;
  moveLabel(iid: number, add: string, remove: string[]): Promise<void>;
  postIssueNote(iid: number, body: string): Promise<void>;
  mergeEvidence(iid: number): Promise<MergeEvidence>;
}

/** Operaciones de git del despachador sobre el host (inyectables). */
export interface DispatchGit {
  remoteHead(root: string, branch: string): string | null;
  /** Fetch del espacio aislado a la rama del worktree, solo fast-forward. */
  fastForward(worktree: string, workspace: string): 'ok' | 'diverged' | 'failed';
  /** Rutas cambiadas `from..HEAD`, incluidos orígenes de renombrados, borrados y cambios de modo; `null` si git falla. */
  changedPaths(worktree: string, from: string): string[] | null;
  uncommitted(workspace: string): string[];
  tree(root: string, branch: string): string[];
  show(root: string, branch: string, file: string): string | null;
  head(root: string, ref: string): string | null;
}

/** git con salida separada por NUL (`-z`), sin recortar: los tokens no vacíos, o `null` si git falla. */
function gitZ(cwd: string, args: string[]): string[] | null {
  const result = spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? (result.stdout ?? '').split('\0').filter((token) => token !== '') : null;
}

export const hostGit: DispatchGit = {
  remoteHead(root, branch) {
    const result = git(root, ['ls-remote', 'origin', `refs/heads/${branch}`]);
    return result.ok ? (result.out.split(/\s+/)[0] || null) : null;
  },
  fastForward(worktree, workspace) {
    const fetched = git(worktree, ['fetch', '--quiet', workspace, 'HEAD']);
    if (!fetched.ok) {
      return 'failed';
    }
    if (!git(worktree, ['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD']).ok) {
      return 'diverged';
    }
    return git(worktree, ['merge', '--quiet', '--ff-only', 'FETCH_HEAD']).ok ? 'ok' : 'diverged';
  },
  changedPaths(worktree, from) {
    // D9: `--no-renames` convierte un renombrado en borrado + alta, así que la ruta de origen (p. ej. una
    // `specs/*/spec.md` denegada) también se evalúa; `--name-status -z` incluye borrados y cambios de modo y separa
    // con NUL (espacios, comillas y UTF-8 sin citar).
    const tokens = gitZ(worktree, ['diff', '--no-renames', '--name-status', '-z', `${from}..HEAD`]);
    if (tokens === null) {
      return null;
    }
    const paths: string[] = [];
    for (let index = 0; index < tokens.length; index += 2) {
      if (tokens[index + 1] !== undefined) {
        paths.push(tokens[index + 1]);
      }
    }
    return [...new Set(paths)];
  },
  uncommitted(workspace) {
    const tokens = gitZ(workspace, ['status', '--porcelain', '-z', '--untracked-files=all']);
    if (tokens === null) {
      return ['(git status falló en el espacio aislado)'];
    }
    const paths: string[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const entry = tokens[index];
      paths.push(entry.slice(3));
      if (entry[0] === 'R' || entry[0] === 'C') {
        // Renombrado o copia: el siguiente token es la ruta de origen.
        index += 1;
        if (tokens[index] !== undefined) {
          paths.push(tokens[index]);
        }
      }
    }
    return paths;
  },
  tree(root, branch) {
    return gitZ(root, ['ls-tree', '-r', '-z', '--name-only', branch]) ?? [];
  },
  show(root, branch, file) {
    const result = git(root, ['show', `${branch}:${file}`]);
    return result.ok ? result.out : null;
  },
  head(root, ref) {
    const result = git(root, ['rev-parse', '--verify', '--quiet', ref]);
    return result.ok ? result.out : null;
  },
};

export interface DeliveryResult {
  ok: boolean;
  reason: string | null;
  changeRequest: number | null;
}

export interface DispatchEnv {
  root: string;
  manifest: ProjectManifest;
  now: Date;
  tracker: DispatchTracker;
  git: DispatchGit;
  /** Proveedor de aislamiento verificado con la configuración actual (D18). */
  isolation(): Promise<{ verified: true } | { verified: false; pieces: string[]; detail: string }>;
  /**
   * Proyecta el destino en el worktree recién creado (`ai-hub sync` en el worktree): la proyección se ignora en git,
   * así que un checkout nuevo no la tiene y el contexto canónico la exige.
   */
  project(worktree: string): Promise<{ ok: boolean; detail: string }>;
  /** Contexto canónico del worktree antes de pedir (H16, 5.11). */
  context(worktree: string): Promise<ContextCheck>;
  /** Lanza `orchestrate run --task-file-consume` desacoplado; devuelve su pid. */
  launch(argv: string[]): { pid: number | null };
  /** Ejecuta `ai-hub delivery open <iid>` como proceso aparte y espera su resultado. */
  deliver(iid: number): Promise<DeliveryResult>;
  alive(pid: number): boolean;
  host: string;
  /** Tope de minutos de cada petición. */
  maxMinutes?: number;
  /**
   * Punto de control entre los pasos de una petición (`request_submitted`, `task_written`, `grant_saved`) y de la
   * entrega (`delivered`, `review_written`, `review_saved`). Solo lo usan las pruebas de caída: lanzar aquí simula la
   * muerte del proceso en esa frontera.
   */
  checkpoint?(point: 'request_submitted' | 'task_written' | 'grant_saved' | 'delivered' | 'review_written' | 'review_saved'): void;
}

export interface DispatchOutcome {
  code: number;
  message: string | null;
}

type Entries = Map<number, DispatchEntry>;

const aiLabel = (labels: readonly string[]): string | null => labels.find((label) => label.startsWith('ai::')) ?? null;
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function intervalMinutes(manifest: ProjectManifest): number {
  return manifest.control?.dispatch?.everyMinutes ?? manifest.control?.pollMinutes ?? DEFAULT_POLL_MINUTES;
}

function maxRounds(manifest: ProjectManifest): number {
  return manifest.control?.dispatch?.maxRounds ?? 3;
}

function issueMarker(kind: string, iid: number, round: number): string {
  return `<!-- ai-hub:dispatch-${kind}=${iid}:${round} -->`;
}

/** Contexto de una invocación: estado leído una vez y helpers de escritura. */
class Invocation {
  entries: Entries;
  board: Map<number, TrackerIssue>;
  botId: number | null = null;
  constructor(
    readonly env: DispatchEnv,
    entries: Entries,
    board: TrackerIssue[],
  ) {
    this.entries = entries;
    this.board = new Map(board.map((issue) => [issue.iid, issue]));
  }

  get at(): string {
    return this.env.now.toISOString();
  }

  async save(iid: number, patch: Partial<DispatchEntry>): Promise<DispatchEntry> {
    let next: DispatchEntry | undefined;
    await updateRegistry(this.env.root, (entries) => {
      const current = entries.get(iid) ?? newEntry(this.env.manifest.project.id, iid, this.env.now, false);
      next = { ...current, ...patch, updatedAt: this.at };
      entries.set(iid, next);
    });
    this.entries.set(iid, next as DispatchEntry);
    return next as DispatchEntry;
  }

  async bot(): Promise<number | null> {
    if (this.botId === null) {
      this.botId = await this.env.tracker.currentUserId();
    }
    return this.botId;
  }

  /**
   * Nota una sola vez por marcador. Solo cuenta una nota del propio bot: una nota humana con el mismo marcador no la
   * suprime ni la suplanta. La identidad del bot se exige al empezar la invocación (fail-closed).
   */
  async noteOnce(iid: number, marker: string, body: string): Promise<number | null> {
    const bot = await this.bot();
    const own = (notes: TrackerNote[]) => notes.find((note) => bot !== null && note.authorId === bot && note.body.includes(marker));
    const found = own(await this.env.tracker.issueNotes(iid));
    if (found) {
      return found.id;
    }
    await this.env.tracker.postIssueNote(iid, `${body}\n\n${marker}`);
    return own(await this.env.tracker.issueNotes(iid))?.id ?? null;
  }

  /**
   * Transición mecánica de la lista cerrada (D5): relee, respeta la política de etiquetas y escribe una nota. Un cambio
   * humano entre la lectura y la escritura gana: no se escribe nada y se registra `label_changed`.
   */
  async mechanical(iid: number, expected: string | null, to: string, note: string, marker: string): Promise<'written' | 'withheld' | 'changed'> {
    const permit = labelPermit(this.env.manifest);
    const once = async (): Promise<'written' | 'withheld' | 'changed'> => {
      const fresh = await this.env.tracker.issue(iid);
      const current = aiLabel(fresh.labels);
      if (current !== expected && current !== to) {
        await this.save(iid, { lastReason: 'label_changed' });
        return 'changed';
      }
      if (permit.kind === 'withheld') {
        // Fail-closed: con la política retenida no se escribe nada (ni etiqueta ni nota) y quien llama no avanza.
        return 'withheld';
      }
      if (current !== to) {
        await this.env.tracker.moveLabel(iid, to, fresh.labels.filter((label) => label.startsWith('ai::') && label !== to));
      }
      await this.noteOnce(iid, marker, permit.kind === 'unprotected' ? `${note}\n\n${UNPROTECTED_TEXT}` : note);
      return 'written';
    };
    if (permit.kind !== 'unprotected') {
      return once();
    }
    try {
      return await withIssueLock(this.env.tracker.baseUrl, this.env.tracker.projectPath, iid, once);
    } catch (error) {
      if (error instanceof LockHeldError) {
        await this.save(iid, { lastReason: 'label_lock_timeout' });
        return 'changed';
      }
      throw error;
    }
  }

  /** `* → ai::blocked` (D5, D12): una nota con clase, código, run, acción y evidencia redactada. Un mensaje. */
  async block(entry: DispatchEntry, reason: string, detail: string): Promise<DispatchOutcome> {
    const issue = await this.env.tracker.issue(entry.iid);
    const current = aiLabel(issue.labels);
    // Camino terminal (D7, D21): ninguna petición ni concesión de la ronda queda consumible por el job y ningún task
    // file queda en disco. Se hace antes de escribir la etiqueta: si la escritura falla, ya no hay nada que lanzar.
    const open = new Set<string>();
    if (entry.requestId !== null && (entry.requestState === 'pending' || entry.requestState === 'approved')) {
      open.add(entry.requestId);
    }
    if (entry.draft) {
      open.add(entry.draft.requestId);
    }
    let revoked = false;
    for (const id of open) {
      revoked = (await revokeGrant(this.env.root, id, this.env.now)) === 'revoked' || revoked;
    }
    await cleanupTaskFile(entry);
    const klass = classify(reason);
    const note = [
      `**ai-hub · despacho bloqueado** (clase \`${klass}\`, motivo \`${reason}\`)`,
      '',
      `- Run: ${entry.run ?? '-'} · etapa ${entry.stage ?? '-'} · ronda ${entry.round}`,
      `- Detalle: ${redact(detail)}`,
      `- Acción: ${actionFor(reason)}`,
    ].join('\n');
    const written = await this.mechanical(entry.iid, current, BLOCKED, note, issueMarker('block', entry.iid, entry.round));
    if (written === 'changed') {
      return { code: 0, message: null };
    }
    if (written === 'withheld') {
      // El bloqueo no se registra como hecho: la etiqueta no se pudo escribir.
      return withheldOutcome(entry.iid);
    }
    const revokedState = revoked && entry.requestId !== null && open.has(entry.requestId) ? ('revoked' as const) : entry.requestState;
    await this.save(entry.iid, {
      step: 'blocked',
      lastReason: reason,
      labelAtBlock: written === 'written' ? BLOCKED : current,
      blockedFrom: entry.step === 'blocked' ? (entry.blockedFrom ?? null) : (entry.step ?? null),
      // El task file ya se borró: el registro no conserva una ruta obsoleta.
      taskPath: null,
      draft: null,
      requestState: revokedState,
      // El bloqueo cierra el run: con la entrada activa o con la ya evaluada (`runState: ended` y sus cierres), lo
      // registrado deja de ser un run activo y la invocación siguiente no lo reconcilia otra vez.
      ...(entry.runState === 'launching' || entry.runState === 'running' || entry.runState === 'ended'
        ? { runState: 'ended' as const, lease: null, closings: entry.closings, run: entry.run }
        : {}),
    });
    return { code: 0, message: `[ai-hub] #${entry.iid} bloqueada (clase ${klass}, ${reason}): ${redact(detail)} · acción: ${actionFor(reason)}` };
  }
}

/** Ningún valor con forma de credencial ni rutas de sistema en las notas (D12). */
function redact(text: string): string {
  return text
    .replace(/(token|password|secret|pass)=\S+/gi, '$1=<redactado>')
    .replace(/[A-Za-z0-9_-]{32,}/g, (value) => (/^[a-f0-9]{64}$/.test(value) ? `${value.slice(0, 12)}…` : '<redactado>'))
    .slice(0, 400);
}

function templateFor(entry: DispatchEntry, issue: TrackerIssue): DispatchTemplate {
  if (entry.template !== null && (TEMPLATE_EFFECTS as Record<string, readonly string[]>)[entry.template] !== undefined) {
    return entry.template as DispatchTemplate;
  }
  const declared = markerTrack(issue.description);
  return declared === null ? TRIAGE_TEMPLATE : TRACK_AUTHORING[declared];
}

/** Pista que declara una plantilla de autoría (la de triage no declara: la fija `triage.md`). */
function declaredTrack(template: DispatchTemplate, issue: TrackerIssue): Track | null {
  for (const [track, file] of Object.entries(TRACK_AUTHORING)) {
    if (file === template) {
      return track as Track;
    }
  }
  return template === TRIAGE_TEMPLATE ? markerTrack(issue.description) : null;
}

async function grantsOf(root: string): Promise<Record<string, ExecutionRequest & { consumedBy?: string }>> {
  return readRequests(root);
}

async function runIndex(root: string): Promise<Record<string, RunIndex>> {
  return (await readState<RunIndex>(root, 'execution-index')).records;
}

function associationOf(associations: Record<string, Association>, entry: DispatchEntry): Association | undefined {
  return Object.values(associations).find((item) => item.iid === entry.iid && (entry.branch === null || item.branch === entry.branch));
}

/** Evidencia de la ronda: título, cuerpo, motivo de rechazo y las notas humanas registradas. */
async function evidenceFor(inv: Invocation, entry: DispatchEntry, issue: TrackerIssue): Promise<{ title: string; body: string; notes: string[]; rejection: string | null }> {
  const ids = new Set(entry.evidenceNotes ?? []);
  const notes = ids.size === 0 ? [] : (await inv.env.tracker.issueNotes(entry.iid)).filter((note) => ids.has(note.id)).map((note) => note.body);
  return { title: issue.title, body: issue.description, notes, rejection: entry.rejection ?? null };
}

/** Artefacto de la pista validada (D3) que la plantilla nombra como sujeto. */
function subjectPath(entry: DispatchEntry): string | null {
  if (entry.feature !== null) {
    return `specs/${entry.feature}`;
  }
  if (entry.subject === null || entry.subject === undefined) {
    return null;
  }
  return entry.track === 'assessment' ? `.specify/assessments/${entry.subject}` : `.specify/bugs/${entry.subject}`;
}

async function render(inv: Invocation, entry: DispatchEntry, issue: TrackerIssue, template: DispatchTemplate, nonce: string): Promise<string> {
  return renderTask({
    template,
    iid: entry.iid,
    round: entry.round,
    effects: TEMPLATE_EFFECTS[template],
    subject: subjectPath(entry),
    nonce,
    evidence: await evidenceFor(inv, entry, issue),
  });
}


/** Resultado de una transición retenida por la política de etiquetas: nada avanza (fail-closed). */
function withheldOutcome(iid: number): DispatchOutcome {
  return {
    code: 1,
    message: `[ai-hub] #${iid}: label_update_unprotected: la política de etiquetas retiene la escritura; el despacho no avanza (declara control.labels.mode: unprotected o desactiva el despacho)`,
  };
}

/**
 * Etiqueta de origen que exige cada acción (D5): el reclamo desde `ai::todo`; la autoría, el fix de un bug y la entrega
 * de una constitution o de un bug desde `ai::in-spec`; la implementación y su entrega desde `ai::in-dev`; la
 * comprobación del merge desde `ai::in-review`. Nunca una etiqueta de bloqueo o de cierre.
 */
export function expectedLabel(action: 'claim' | 'stage' | 'review', stage: string | null): string {
  if (action === 'claim') {
    return TODO_LABEL;
  }
  if (action === 'review') {
    return IN_REVIEW;
  }
  return stage === 'implementation' ? IN_DEV : IN_SPEC;
}

/**
 * Lectura fresca de la issue (D5, D21): etiqueta, título y descripción del estado actual, nunca del tablero leído al
 * empezar la invocación. Alimenta las transiciones, los task files, los hashes del cuerpo y las propuestas.
 */
async function freshIssue(inv: Invocation, iid: number): Promise<TrackerIssue> {
  const issue = await inv.env.tracker.issue(iid);
  inv.board.set(iid, issue);
  return issue;
}

async function freshLabel(inv: Invocation, iid: number): Promise<string | null> {
  return aiLabel((await freshIssue(inv, iid)).labels);
}

/** Limpia los task files de runs terminados o con el lease vencido (nunca de un `launching` vigente ni de un `running`). */
async function cleanupTaskFile(entry: { taskPath: string | null; draft?: RequestDraft | null }): Promise<void> {
  for (const file of new Set([entry.taskPath, entry.draft?.taskPath ?? null])) {
    if (file !== null && file !== '') {
      await removeTaskFile(file).catch(() => undefined);
    }
  }
}

async function removeWorkspace(workspace: string | undefined): Promise<void> {
  if (workspace !== undefined) {
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
  }
}

/**
 * Una persona movió la etiqueta (D5, «A manual label change wins»): no se escribe ninguna transición automática ni se
 * reintenta. La petición o la concesión abiertas de la ronda se revocan (nada queda consumible por el job), el task
 * file se borra y la issue queda en espera hasta que una persona vuelva a mover la etiqueta. Un solo aviso.
 */
async function humanMoved(inv: Invocation, entry: DispatchEntry, current: string | null, expected: string, action: string): Promise<DispatchOutcome> {
  const { env } = inv;
  const open = new Set<string>();
  if (entry.requestId !== null && (entry.requestState === 'pending' || entry.requestState === 'approved')) {
    open.add(entry.requestId);
  }
  if (entry.draft) {
    open.add(entry.draft.requestId);
  }
  let revoked = false;
  for (const id of open) {
    revoked = (await revokeGrant(env.root, id, env.now)) === 'revoked' || revoked;
  }
  if (entry.runState !== 'launching' && entry.runState !== 'running') {
    await cleanupTaskFile(entry);
  }
  await inv.save(entry.iid, {
    step: 'blocked',
    lastReason: 'label_changed',
    labelAtBlock: current,
    blockedFrom: entry.step === 'blocked' ? (entry.blockedFrom ?? null) : (entry.step ?? null),
    draft: null,
    taskPath: null,
    lease: null,
    ...(entry.runState === 'launching' || entry.runState === 'running' ? { runState: 'ended' as const } : {}),
    ...(revoked && entry.requestId !== null && open.has(entry.requestId) ? { requestState: 'revoked' as const } : {}),
  });
  return {
    code: 0,
    message: `[ai-hub] #${entry.iid}: la etiqueta es ${current ?? '-'} y ${action} exige ${expected}; el cambio humano gana: no se escribe ninguna transición ni se reintenta, y la issue espera a que una persona mueva la etiqueta`,
  };
}

function requestInput(env: DispatchEnv, entry: DispatchEntry, association: Association, stage: string, template: DispatchTemplate, draft: RequestDraft): ExecutionRequestInput {
  return {
    project: env.manifest.project.id,
    iid: entry.iid,
    summary: `etapa ${stage} · plantilla ${template} · ronda ${entry.round}`,
    worktree: association.worktree,
    effects: [...TEMPLATE_EFFECTS[template]],
    base: draft.base,
    seal: draft.seal,
    limits: { maxMinutes: draft.maxMinutes },
    expiresAt: draft.expiresAt,
    taskSha256: draft.taskSha256,
  };
}

/**
 * Petición de la etapa y ronda actuales (D6, D8, D20, D21): una por etapa y ronda, idempotente ante caídas.
 *
 * Orden y consistencia en cada frontera:
 * 1. Se fijan las entradas estables (nonce, caducidad, base, sello, ruta del task file e id = hash) y se guardan en el
 *    registro como `draft`. Caída aquí: nada publicado; la siguiente invocación reutiliza el mismo borrador.
 * 2. Se escribe el task file en su ruta determinista. Caída: el registro ya lo conoce; se reescribe igual.
 * 3. Se registra la petición (idempotente por hash). Caída: la siguiente invocación recalcula el mismo hash y no crea
 *    otra; una petición abierta de la issue que el registro no conoce se revoca antes de seguir.
 * 4. Se guarda el paso `grant`. Caída antes de imprimir: la petición queda pendiente, una sola, y `detalle <iid>` la
 *    muestra; el aviso no se repite.
 * Una petición rechazada, revocada o consumida nunca se convierte en otra automática: la aplica el paso `grant`.
 */
async function submit(inv: Invocation, entry: DispatchEntry, snapshot: TrackerIssue): Promise<DispatchOutcome | null> {
  const { env } = inv;
  let issue = snapshot;
  const decisions = await readDecisions(env.root);
  if (openDecisionsFor(decisions, entry.iid).length > 0) {
    // Un asunto humano por issue (D20): nada mientras haya una decisión abierta.
    return null;
  }
  const associations = await readAssociations(env.root);
  const association = associationOf(associations, entry);
  if (association === undefined) {
    return inv.block(entry, 'reconcile_required', 'la issue no tiene asociación de entrega');
  }
  const template = templateFor(entry, issue);
  const stage = TEMPLATE_STAGE[template];
  const effects = [...TEMPLATE_EFFECTS[template]];
  const invalid = invalidEffect(effects);
  if (invalid !== null) {
    return { code: 1, message: `[ai-hub] #${entry.iid}: effects_invalid: ${invalid}; no se envía ninguna petición` };
  }
  // D5: etiqueta fresca justo antes de pedir; la autoría desde in-spec y la implementación desde in-dev.
  const expected = expectedLabel('stage', stage);
  // La misma lectura fija la etiqueta y la evidencia del task file (título y cuerpo actuales, no los del tablero).
  issue = await freshIssue(inv, entry.iid);
  const current = aiLabel(issue.labels);
  if (current !== expected) {
    return humanMoved(inv, entry, current, expected, `la petición de ${stage}`);
  }
  let seal: string | null = null;
  if (stage === 'implementation') {
    // §5: solo la nota del bot cuenta, y su sello tiene que ser el de la feature en la rama de la asociación.
    const approved = approvedHashFrom(await env.tracker.issueNotes(entry.iid), await inv.bot());
    if (approved === null) {
      return null;
    }
    const onBranch = entry.feature === null ? null : await sealFor(env.root, entry.feature, association.branch);
    if (onBranch !== approved) {
      return inv.block(
        entry,
        'grant_seal',
        `el sello aprobado ${approved.slice(0, 12)}… no es el de specs/${entry.feature ?? '-'} en ${association.branch} (${onBranch === null ? 'sin sello' : `${onBranch.slice(0, 12)}…`})`,
      );
    }
    seal = approved;
  }
  const worktree = path.resolve(env.root, association.worktree);
  const context = await env.context(worktree);
  if (!context.ok) {
    return inv.block(entry, context.reason, context.detail);
  }
  const grants = await grantsOf(env.root);
  let draft = entry.draft && entry.draft.round === entry.round && entry.draft.template === template ? entry.draft : null;
  if (draft !== null) {
    const previous = grants[draft.requestId];
    if (previous !== undefined && previous.status !== 'pending' && previous.status !== 'approved') {
      await inv.save(entry.iid, {
        step: 'grant',
        stage,
        template,
        requestId: draft.requestId,
        requestState: previous.status,
        taskPath: draft.taskPath,
        taskSha256: draft.taskSha256,
        taskNonce: draft.nonce,
      });
      return null;
    }
  }
  const nonce = draft?.nonce ?? entry.taskNonce ?? newTaskNonce();
  const text = await render(inv, entry, issue, template, nonce);
  const digest = taskSha256(text);
  if (draft !== null && (draft.taskSha256 !== digest || draft.seal !== seal)) {
    // La evidencia o el sello cambiaron desde el borrador: la petición sin anunciar se revoca y se rehace.
    if (grants[draft.requestId] !== undefined) {
      await revokeGrant(env.root, draft.requestId, env.now);
    }
    await removeTaskFile(draft.taskPath).catch(() => undefined);
    draft = null;
  }
  // Peticiones despachadas abiertas de esta issue que el registro no conoce: se revocan, así que el job nunca deja
  // una petición consumible fuera del registro.
  for (const other of Object.values(grants)) {
    if (
      other.iid === entry.iid &&
      other.project === env.manifest.project.id &&
      other.taskSha256 !== undefined &&
      (other.status === 'pending' || other.status === 'approved') &&
      other.id !== draft?.requestId
    ) {
      await revokeGrant(env.root, other.id, env.now);
    }
  }
  if (draft === null) {
    const ttl = (env.manifest.control?.ttlHours ?? 24) * 3_600_000;
    const planned: RequestDraft = {
      round: entry.round,
      template,
      requestId: '',
      nonce,
      taskSha256: digest,
      expiresAt: new Date(env.now.getTime() + ttl).toISOString(),
      base: env.git.head(env.root, association.branch) ?? association.base,
      seal,
      maxMinutes: env.maxMinutes ?? env.manifest.runner?.timeoutMinutes ?? REQUEST_MAX_MINUTES,
      taskPath: taskFilePath(nonce),
    };
    planned.requestId = requestHash(requestInput(env, entry, association, stage, template, planned));
    draft = planned;
    await inv.save(entry.iid, { draft, taskNonce: nonce });
  }
  // D21: un task file existente solo se reutiliza si su SHA-256 es el del borrador; uno alterado o parcial se
  // reescribe (atómico y verificado) con el texto renderizado, que es exactamente el que fija el hash de la petición.
  if ((await taskFileSha(draft.taskPath)) !== draft.taskSha256) {
    await writeTaskFileAt(draft.taskPath, text);
  }
  env.checkpoint?.('task_written');
  const request = await submitRequest(env.root, requestInput(env, entry, association, stage, template, draft), env.now);
  env.checkpoint?.('request_submitted');
  await inv.save(entry.iid, {
    step: 'grant',
    stage,
    template,
    requestId: request.id,
    requestState: request.status,
    taskPath: draft.taskPath,
    taskSha256: draft.taskSha256,
    taskNonce: draft.nonce,
    attempts: 0,
    nextAttemptAt: null,
    run: null,
    runState: null,
    lease: null,
  });
  env.checkpoint?.('grant_saved');
  return {
    code: 0,
    message:
      `[ai-hub] #${entry.iid}: petición de ejecución · etapa ${stage} (${template}) · ronda ${entry.round} · ` +
      `efectos ${effects.join(', ')} · caduca ${request.expiresAt} · responde aprobar ${entry.iid} ${request.id.slice(0, MIN_HASH_PREFIX)} o rechazar ${entry.iid} <motivo>`,
  };
}

/** Lanza la concesión aprobada (D7): `launching` con lease antes del spawn; el task file se re-renderiza solo si falta. */
async function launch(inv: Invocation, entry: DispatchEntry, grant: ExecutionRequest): Promise<DispatchOutcome | null> {
  const { env } = inv;
  // D5: etiqueta fresca justo antes del spawn; si una persona la movió, no se lanza y la concesión se revoca.
  const expected = expectedLabel('stage', entry.stage);
  const issue = await freshIssue(inv, entry.iid);
  const current = aiLabel(issue.labels);
  if (current !== expected) {
    return humanMoved(inv, { ...entry, requestState: 'approved' }, current, expected, 'el lanzamiento');
  }
  if (entry.taskPath === null || entry.taskSha256 === null || entry.taskNonce === null) {
    return inv.block(entry, 'task_file_missing', 'el registro no tiene el task file de la petición');
  }
  const onDisk = await taskFileSha(entry.taskPath);
  if (onDisk !== null && onDisk !== entry.taskSha256) {
    // D21: el archivo aprobado cambió en disco; nunca se lanza otro contenido. Se revoca, se borra y se bloquea.
    await revokeGrant(env.root, grant.id, env.now);
    await inv.save(entry.iid, { requestState: 'revoked' });
    return inv.block({ ...entry, requestState: 'revoked' }, 'task_changed', 'el task file en disco no coincide con el hash de la petición aprobada; la concesión se revoca');
  }
  if (onDisk === null) {
    // D21: re-render con el mismo nonce y la misma evidencia; solo vale con el mismo SHA-256.
    const text = await render(inv, entry, issue, (entry.template ?? TRIAGE_TEMPLATE) as DispatchTemplate, entry.taskNonce);
    if (taskSha256(text) !== entry.taskSha256) {
      await revokeGrant(env.root, grant.id, env.now);
      await inv.save(entry.iid, { requestState: 'revoked' });
      return inv.block({ ...entry, requestState: 'revoked' }, 'task_changed', 'la issue cambió después de aprobar la petición; la concesión se revoca');
    }
    await restoreTaskFile(entry.taskPath, text);
  }
  const associations = await readAssociations(env.root);
  const association = associationOf(associations, entry);
  const remoteHead = association ? env.git.remoteHead(env.root, association.branch) : null;
  const expires = new Date(env.now.getTime() + (grant.limits.maxMinutes + LEASE_EXTRA_MINUTES) * 60_000).toISOString();
  await inv.save(entry.iid, { runState: 'launching', requestState: 'approved', lease: { owner: `${env.host}:pending`, expiresAt: expires }, remoteHead, lastReason: null, run: null });
  const argv = ['orchestrate', 'run', '--grant', grant.id, '--task-file', entry.taskPath, '--task-file-consume', ...(entry.feature !== null && grant.seal !== null ? ['--feature', `specs/${entry.feature}`] : [])];
  const child = env.launch(argv);
  await inv.save(entry.iid, { lease: { owner: `${env.host}:${child.pid ?? 'unknown'}`, expiresAt: expires } });
  return { code: 0, message: null };
}

/** Fallo antes del arranque (D12): reintento ×3 con espera de 1, 2 y 4 intervalos; después, bloqueo. */
async function prestartFailure(inv: Invocation, entry: DispatchEntry, reason: string): Promise<DispatchOutcome> {
  const attempts = entry.attempts + 1;
  if (attempts > MAX_PRESTART_RETRIES) {
    await cleanupTaskFile(entry);
    return inv.block({ ...entry, attempts }, reason, `fallo antes del arranque ${attempts} veces`);
  }
  const wait = RETRY_INTERVALS[attempts - 1] * intervalMinutes(inv.env.manifest) * 60_000;
  await inv.save(entry.iid, { attempts, nextAttemptAt: new Date(inv.env.now.getTime() + wait).toISOString(), runState: null, lease: null, lastReason: reason });
  return { code: 0, message: null };
}

function leaseExpired(entry: DispatchEntry, now: Date): boolean {
  return entry.lease === null || Date.parse(entry.lease.expiresAt) <= now.getTime();
}

function leasePid(entry: DispatchEntry): number | null {
  const pid = Number.parseInt(entry.lease?.owner.split(':').at(-1) ?? '', 10);
  return Number.isInteger(pid) ? pid : null;
}

/**
 * Reconciliación del run activo (D7, D21). Devuelve el resultado de una acción o `'active'` si el run sigue vivo. Todo
 * camino terminal borra el task file (y el espacio aislado si el índice lo registró); nunca el de un `launching`
 * vigente ni el de un `running` con lock vivo.
 */
async function reconcile(inv: Invocation, entry: DispatchEntry): Promise<DispatchOutcome | 'active'> {
  const { env } = inv;
  const index = await runIndex(env.root);
  const grants = await grantsOf(env.root);
  const grant = entry.requestId !== null ? grants[entry.requestId] : undefined;
  if (entry.runState === 'launching') {
    const registered = Object.values(index).find((item) => item.grant === entry.requestId && item.state !== 'refused' && item.run !== '');
    if (registered !== undefined) {
      // «Arrancado» = registrado en el índice tras leer el archivo y consumir la concesión (D21).
      entry = await inv.save(entry.iid, { runState: 'running', run: registered.run, requestState: 'consumed' });
    }
  }
  if (entry.runState === 'launching') {
    const refusal = entry.requestId !== null ? index[`refusal-${entry.requestId}`] : undefined;
    const launchedAt = entry.lease ? Date.parse(entry.lease.expiresAt) - ((grant?.limits.maxMinutes ?? 0) + LEASE_EXTRA_MINUTES) * 60_000 : 0;
    if (refusal !== undefined && Date.parse(refusal.createdAt) >= launchedAt && refusal.reason !== undefined) {
      const reason = refusal.reason;
      if (['task_file_missing', 'no_eligible_harness', 'worktree_locked', 'isolation_unverified'].includes(reason)) {
        return prestartFailure(inv, entry, reason);
      }
      await cleanupTaskFile(entry);
      return inv.block(entry, reason, `el runner rechazó la concesión antes de arrancar (${reason})`);
    }
    const pid = leasePid(entry);
    const dead = pid !== null && !env.alive(pid);
    if (!leaseExpired(entry, env.now) && !dead) {
      // Hijo lento: no se lanza nada, no se toca el archivo ni el lease.
      return 'active';
    }
    if (!leaseExpired(entry, env.now) && dead && grant?.status !== 'approved') {
      return 'active';
    }
    if (grant?.status === 'consumed') {
      // D7: consumida por un run que no figura en el índice → consumed_unregistered → reconcile_required. El lease
      // venció o el hijo murió: su task file es un resto y se borra (nunca el de un hijo vivo con lease vigente).
      await cleanupTaskFile(entry);
      return inv.block(entry, 'reconcile_required', `consumed_unregistered: la concesión la consumió el run ${grant.consumedBy ?? '?'}, que no está en el índice`);
    }
    if (grant?.status === 'approved') {
      return prestartFailure(inv, entry, 'launch_lost');
    }
    // Revocada, rechazada o desconocida: camino terminal, el task file se borra.
    await cleanupTaskFile(entry);
    return inv.block(entry, grant?.status === 'revoked' ? 'grant_revoked' : 'reconcile_required', `la concesión está ${grant?.status ?? 'ausente'}`);
  }
  // running
  const item = entry.run !== null ? index[entry.run] : undefined;
  if (item?.state === 'held') {
    await cleanupTaskFile(entry);
    await removeWorkspace(item.workspace);
    return inv.block(entry, 'reconcile_required', `el run ${entry.run} falló tras arrancar`);
  }
  if (item?.state === 'completed') {
    return evaluate(inv, entry, item);
  }
  const associations = await readAssociations(env.root);
  const association = associationOf(associations, entry);
  const lock = association ? await inspectLock(worktreeLockPath(env.root, path.resolve(env.root, association.worktree))) : { kind: 'free' as const };
  if (lock.kind === 'live' || lock.kind === 'foreign-host') {
    return 'active';
  }
  if (leaseExpired(entry, env.now)) {
    await cleanupTaskFile(entry);
    await removeWorkspace(item?.workspace);
    return inv.block(entry, 'reconcile_required', `el run ${entry.run ?? '?'} sigue en running sin lock vivo y con el lease vencido`);
  }
  return 'active';
}

/**
 * D9 y D3 tras el cierre: fetch fast-forward, alcance, sin pendientes, sin push propio, y la pista. El task file y el
 * espacio aislado se borran en todos los caminos, también si la evaluación falla.
 */
async function evaluate(inv: Invocation, entry: DispatchEntry, item: RunIndex): Promise<DispatchOutcome> {
  await cleanupTaskFile(entry);
  try {
    return await evaluateRun(inv, { ...entry, taskPath: null }, item);
  } finally {
    await removeWorkspace(item.workspace);
  }
}

async function evaluateRun(inv: Invocation, entry: DispatchEntry, item: RunIndex): Promise<DispatchOutcome> {
  const { env } = inv;
  const associations = await readAssociations(env.root);
  const association = associationOf(associations, entry);
  if (association === undefined || item.workspace === undefined || item.startHead === undefined) {
    return inv.block(entry, 'reconcile_required', 'el run no registró su espacio aislado');
  }
  const template = (entry.template ?? TRIAGE_TEMPLATE) as DispatchTemplate;
  const stage = TEMPLATE_STAGE[template];
  // D5: si una persona movió la etiqueta durante el run, no se integra el trabajo, no se entrega y no se avanza.
  const expected = expectedLabel('stage', stage);
  // Una sola lectura fresca alimenta la etiqueta, la pista declarada, el hash del cuerpo de una aclaración y el
  // origen de una propuesta de cierre: nada sale del tablero de la invocación.
  const issue = await freshIssue(inv, entry.iid);
  const current = aiLabel(issue.labels);
  if (current !== expected) {
    return humanMoved(inv, { ...entry, requestState: 'consumed' }, current, expected, 'la evaluación del run');
  }
  const worktree = path.resolve(env.root, association.worktree);
  const effects = TEMPLATE_EFFECTS[template];
  const pending = env.git.uncommitted(item.workspace);
  const forward = env.git.fastForward(worktree, item.workspace);
  if (forward !== 'ok') {
    return inv.block(entry, 'workspace_diverged', `el trabajo del espacio aislado no es fast-forward de ${association.branch}`);
  }
  const paths = env.git.changedPaths(worktree, item.startHead);
  if (paths === null) {
    return inv.block(entry, 'git_failed', `no se pudieron listar las rutas confirmadas desde ${item.startHead.slice(0, 12)}`);
  }
  const remote = env.git.remoteHead(env.root, association.branch);
  if ((entry.remoteHead ?? null) !== remote) {
    return inv.block(entry, 'unexpected_push', `la cabeza remota de ${association.branch} cambió durante el run (solo detección)`);
  }
  const violations = scopeViolations(paths, effects);
  if (violations.length > 0) {
    return inv.block(entry, 'scope_violation', `rutas fuera de los efectos de ${template}: ${violations.slice(0, 5).join(', ')}`);
  }
  if (pending.length > 0) {
    return inv.block(entry, 'uncommitted_changes', `sin confirmar: ${pending.slice(0, 5).join(', ')}`);
  }
  const closing = item.closing;
  if (closing === undefined || !closing.accepted || closing.state === undefined) {
    return inv.block(entry, 'closing_rejected', `el cierre del run no se aceptó (${closing?.reasonCode ?? 'sin cierre'})`);
  }
  const state = closing.state;
  const accepted = { ...entry.closings, [String(entry.round)]: { run: item.run, state, accepted: true, at: inv.at } };
  // Un draft de una entrega anterior nunca vale para la entrega de esta ronda.
  const ended = { runState: 'ended' as const, lease: null, requestState: 'consumed' as const, closings: accepted, run: item.run, taskPath: null, draft: null, changeRequest: null };
  if (state === 'BLOCKED' || state === 'NOT_APPLIED') {
    // D12: el agente se detuvo por su lógica; su reasonCode es evidencia, nunca la clase del fallo.
    return inv.block({ ...entry, ...ended }, state, `el agente cerró con ${state}${closing.reasonCode ? ` (reason=${closing.reasonCode})` : ''}`);
  }
  if (stage === 'authoring') {
    if (state === 'NEEDS_CLARIFICATION') {
      return clarify(inv, { ...entry, ...ended, closings: entry.closings }, issue, association.branch);
    }
    const tree = env.git.tree(env.root, association.branch);
    const verdict = validateTrack({
      declared: declaredTrack(template, issue),
      triage: env.git.show(env.root, association.branch, triagePath(entry.iid)),
      paths,
      tree,
      // La base de la asociación (commit resuelto al reclamar): un slug que ya existía ahí no es de esta issue.
      baseTree: env.git.tree(env.root, association.base),
    });
    if (!verdict.ok) {
      return inv.block({ ...entry, ...ended, closings: entry.closings }, verdict.reason, verdict.detail);
    }
    const track = verdict.track;
    const recorded = {
      ...ended,
      track,
      triage: template === TRIAGE_TEMPLATE ? ('template' as const) : ('marker' as const),
      ...(track === 'feature' ? { feature: verdict.subject } : { subject: verdict.subject }),
    };
    if (track === 'feature' && state === 'DONE') {
      await inv.save(entry.iid, { ...recorded, step: 'spec' });
      return { code: 0, message: null };
    }
    if (track === 'constitution' && state === 'DONE') {
      await inv.save(entry.iid, { ...recorded, step: 'deliver' });
      return { code: 0, message: null };
    }
    if (track === 'bug' && state === 'VALID') {
      await inv.save(entry.iid, { ...recorded, step: 'request', template: 'bug-fix.md', stage: 'bug-fix', round: entry.round + 1, taskNonce: null, evidenceNotes: [], rejection: null });
      return { code: 0, message: null };
    }
    if (track === 'assessment' && state === 'GO') {
      await inv.save(entry.iid, { ...recorded, step: 'request', template: 'feature-authoring.md', stage: 'authoring', round: entry.round + 1, taskNonce: null });
      return { code: 0, message: null };
    }
    if ((track === 'bug' && state === 'INVALID') || (track === 'assessment' && state === 'KILL')) {
      await inv.save(entry.iid, { ...recorded, step: 'proposal' });
      return (await proposeClosing(inv, { ...entry, ...recorded }, issue, state)) ?? { code: 0, message: null };
    }
    if (track === 'bug' && state === 'NEEDS_REPRODUCTION') {
      return inv.block({ ...entry, ...recorded }, 'NEEDS_REPRODUCTION', 'faltan datos para reproducir el bug');
    }
    return inv.block({ ...entry, ...recorded }, 'unexpected_state', `estado ${state} no esperado en la autoría de ${track}`);
  }
  if (stage === 'bug-fix') {
    if (state === 'VERIFIED') {
      await inv.save(entry.iid, { ...ended, step: 'deliver' });
      return { code: 0, message: null };
    }
    return inv.block({ ...entry, ...ended }, state === 'FAILED' || state === 'PARTIAL' ? state : 'unexpected_state', `la prueba del bug cerró con ${state}`);
  }
  if (state === 'CONVERGED') {
    await inv.save(entry.iid, { ...ended, step: 'deliver' });
    return { code: 0, message: null };
  }
  if (state === 'NEEDS_WORK') {
    const needsWork = Object.values(accepted).filter((closed) => closed.state === 'NEEDS_WORK').length;
    if (needsWork >= maxRounds(env.manifest)) {
      return inv.block({ ...entry, ...ended }, 'converge_rounds', 'NEEDS_WORK más allá del límite de rondas');
    }
    await inv.save(entry.iid, { ...ended, step: 'request', round: entry.round + 1, taskNonce: null });
    return { code: 0, message: null };
  }
  return inv.block({ ...entry, ...ended }, 'unexpected_state', `estado ${state} no esperado en la implementación`);
}

/** Preguntas de una ronda de aclaración: el agente las confirma en la rama, en este archivo (D14). */
export function questionsPath(iid: number): string {
  return `.ai-hub/work/issue-${iid}/questions.md`;
}

/** Máximo de bytes de preguntas que se citan en la nota. */
const MAX_QUESTION_BYTES = 3000;

/** Cita las preguntas del agente de forma segura: sin marcadores, sin menciones y como bloque citado y acotado. */
export function quoteQuestions(text: string): string {
  return capBytes(neutralize(text.replace(/\r\n/g, '\n').trim()), MAX_QUESTION_BYTES)
    .replace(/@/g, '@\u200b')
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/** D14: nota de aclaración con las preguntas reales del agente (de la rama), citadas y acotadas; límite `maxRounds`. */
async function clarify(inv: Invocation, entry: DispatchEntry, issue: TrackerIssue, branch: string): Promise<DispatchOutcome> {
  const { env } = inv;
  if (entry.round + 1 > maxRounds(env.manifest)) {
    return inv.block(entry, 'clarification_rounds', `la ronda ${entry.round + 1} supera maxRounds ${maxRounds(env.manifest)}`);
  }
  const file = questionsPath(entry.iid);
  const questions = env.git.show(env.root, branch, file);
  if (questions === null || questions.trim() === '') {
    return inv.block(entry, 'artifact_missing', `NEEDS_CLARIFICATION sin preguntas confirmadas en ${file}`);
  }
  const noteId = await inv.noteOnce(
    entry.iid,
    `<!-- ai-hub:clarify=${entry.round} -->`,
    [
      `**ai-hub · aclaración necesaria** (ronda ${entry.round})`,
      '',
      `El agente necesita esta información para continuar (\`${file}\` en la rama \`${branch}\`):`,
      '',
      quoteQuestions(questions),
      '',
      'Responde con una nota en esta issue o edita la descripción.',
    ].join('\n'),
  );
  await inv.save(entry.iid, { ...entry, step: 'clarify', clarifyNoteId: noteId, bodySha256: sha(issue.description) });
  return { code: 0, message: `[ai-hub] #${entry.iid}: necesita aclaración (ronda ${entry.round}); responde con una nota en la issue` };
}

/** KILL o INVALID: solo una propuesta de cierre que confirma un humano. Reanudable: `null` si ya existía. */
async function proposeClosing(inv: Invocation, entry: DispatchEntry, issue: TrackerIssue, state: string): Promise<DispatchOutcome | null> {
  const { env } = inv;
  const from = aiLabel(issue.labels);
  const base = { kind: 'closing' as const, iid: entry.iid, from, to: DONE, state, source: 'local' as const, seal: null, round: entry.round };
  const id = decisionId(base);
  const ttl = (env.manifest.control?.ttlHours ?? 24) * 3_600_000;
  const created = await withLedgerLock(env.root, async () => {
    if ((await readDecisions(env.root)).has(id)) {
      return false;
    }
    const decision: Omit<Decision, 'updatedAt'> = {
      id,
      ...base,
      feature: entry.subject ?? `issue-${entry.iid}`,
      hash: id,
      createdAt: env.now.toISOString(),
      expiresAt: new Date(env.now.getTime() + ttl).toISOString(),
      status: 'pending',
    };
    await recordDecision(env.root, decision);
    return true;
  });
  return created
    ? { code: 0, message: `[ai-hub] #${entry.iid}: ${state}: se propone cerrar la issue (${from ?? '-'} → ${DONE}); confirma con aprobar ${entry.iid} ${id.slice(0, MIN_HASH_PREFIX)} o rechazar ${entry.iid} <motivo>` }
    : null;
}

/** Nota humana posterior a `mark` (autor distinto del bot) o cambio de la descripción. Sin identidad del bot, nada. */
async function humanSignal(inv: Invocation, entry: DispatchEntry, issue: TrackerIssue): Promise<number[] | null> {
  const bot = await inv.bot();
  if (bot === null) {
    return null;
  }
  const notes = await inv.env.tracker.issueNotes(entry.iid);
  const mark = entry.clarifyNoteId ?? 0;
  const human = notes.filter((note) => note.id > mark && note.authorId !== null && note.authorId !== bot);
  if (human.length > 0) {
    return human.map((note) => note.id);
  }
  return entry.bodySha256 !== null && entry.bodySha256 !== undefined && sha(issue.description) !== entry.bodySha256 ? [] : null;
}

/** Acción de una entrada sin run activo (una por invocación). */
async function act(inv: Invocation, entry: DispatchEntry, issue: TrackerIssue, runActive: boolean): Promise<DispatchOutcome | null> {
  const { env } = inv;
  const label = aiLabel(issue.labels);
  switch (entry.step) {
    case 'claim':
      return claim(inv, entry, issue);
    case 'blocked': {
      // D12 y 9.1: solo un cambio humano de etiqueta desbloquea (una nota sola no); reinicia los intentos y exige una
      // petición nueva (ronda + 1).
      if (label === (entry.labelAtBlock ?? BLOCKED) || label === null) {
        return null;
      }
      const reset = { round: entry.round + 1, attempts: 0, nextAttemptAt: null, lastReason: null, taskNonce: null, labelAtBlock: null, blockedFrom: null, runState: null, lease: null, requestState: null, draft: null };
      // Un bloqueo del reclamo (sin asociación, o con la proyección pendiente) se reanuda por el reclamo: asociación,
      // proyección, etiqueta y nota. Nunca salta a una petición sin asociación (bucle `reconcile_required`).
      const fromClaim = entry.blockedFrom === 'claim' || ((entry.blockedFrom ?? null) === null && associationOf(await readAssociations(env.root), entry) === undefined);
      if (fromClaim) {
        if (label !== TODO_LABEL && label !== IN_SPEC) {
          // El reclamo solo sale de ai::todo (o de ai::in-spec si la etiqueta ya se escribió): se espera otro cambio.
          await inv.save(entry.iid, { labelAtBlock: label });
          return null;
        }
        const next = await inv.save(entry.iid, { ...reset, step: 'claim', claimStep: 1 });
        return claim(inv, next, issue);
      }
      const next = await inv.save(entry.iid, { ...reset, step: 'request' });
      return submit(inv, next, issue);
    }
    case 'request':
      if (label === BLOCKED) {
        // La etiqueta ya es ai::blocked sin que el registro lo sepa (bloqueo escrito sin guardar el paso, o una
        // persona la puso): se registra el bloqueo, así que un cambio humano posterior la reanuda.
        return humanMoved(inv, entry, label, expectedLabel('stage', entry.stage), 'la petición');
      }
      if (entry.stage === 'implementation' && label !== IN_DEV) {
        return null;
      }
      return submit(inv, entry, issue);
    case 'grant': {
      const grant = entry.requestId !== null ? (await grantsOf(env.root))[entry.requestId] : undefined;
      if (grant === undefined) {
        await cleanupTaskFile(entry);
        return inv.block(entry, 'grant_invalid', 'la petición no está en el registro de concesiones');
      }
      if (grant.status === 'rejected') {
        await cleanupTaskFile(entry);
        await inv.save(entry.iid, { requestState: 'rejected', taskPath: null, draft: null });
        return inv.block({ ...entry, requestState: 'rejected', taskPath: null }, 'request_rejected', `rechazada por ${grant.approver ?? '?'}: ${grant.reason ?? 'sin motivo'}`);
      }
      if (grant.status === 'revoked') {
        await cleanupTaskFile(entry);
        await inv.save(entry.iid, { requestState: 'revoked', taskPath: null, draft: null });
        return inv.block({ ...entry, requestState: 'revoked', taskPath: null }, 'grant_revoked', 'la concesión se revocó antes del lanzamiento');
      }
      if (grant.status === 'pending' && Date.parse(grant.expiresAt) <= env.now.getTime()) {
        await cleanupTaskFile(entry);
        if ((env.manifest.control?.expire ?? 'block') === 'block') {
          await inv.save(entry.iid, { requestState: 'expired', taskPath: null, draft: null });
          return inv.block({ ...entry, requestState: 'expired' }, 'request_expired', `la petición caducó el ${grant.expiresAt} sin respuesta`);
        }
        const notes = await env.tracker.issueNotes(entry.iid);
        await inv.save(entry.iid, { requestState: 'expired', step: 'note', taskPath: null, draft: null, clarifyNoteId: notes.at(-1)?.id ?? 0, bodySha256: sha(issue.description) });
        return { code: 0, message: `[ai-hub] #${entry.iid}: la petición de ${entry.stage ?? '-'} caducó sin respuesta (request_expired); la etiqueta no cambia y la siguiente petición espera una nota humana` };
      }
      if (grant.status === 'approved') {
        if (runActive || (entry.nextAttemptAt !== null && Date.parse(entry.nextAttemptAt) > env.now.getTime())) {
          return null;
        }
        return launch(inv, entry, grant);
      }
      return null;
    }
    case 'spec': {
      if (label === IN_DEV) {
        const next = await inv.save(entry.iid, { step: 'request', stage: 'implementation', template: 'feature-implementation.md', round: entry.round + 1, taskNonce: null, evidenceNotes: [], rejection: null, draft: null });
        return submit(inv, next, issue);
      }
      const decisions = [...(await readDecisions(env.root)).values()].filter((item) => item.iid === entry.iid && item.kind === 'spec-approval' && item.round === entry.round);
      const rejected = decisions.find((item) => item.status === 'rejected');
      if (rejected !== undefined && label === IN_SPEC) {
        const noteId = await inv.noteOnce(
          entry.iid,
          `<!-- ai-hub:spec-rejected=${entry.round} -->`,
          `**ai-hub · spec rechazada** (ronda ${entry.round})\n\nMotivo: ${redact(entry.rejection ?? rejected.reason ?? 'sin motivo')}\n\nLa siguiente ronda de autoría espera una nota humana o un cambio de la descripción.`,
        );
        await inv.save(entry.iid, { step: 'note', clarifyNoteId: noteId, bodySha256: sha(issue.description), rejection: entry.rejection ?? null });
        return null;
      }
      return null;
    }
    case 'proposal': {
      // Reanudable: si el proceso cayó tras guardar `proposal` y antes de crear la decisión, se crea ahora (idempotente).
      const closed = acceptedClosing(entry)?.state;
      return closed === 'KILL' || closed === 'INVALID' ? proposeClosing(inv, entry, await freshIssue(inv, entry.iid), closed) : null;
    }
    case 'clarify':
    case 'note': {
      if (label === BLOCKED) {
        return humanMoved(inv, entry, label, IN_SPEC, 'la ronda siguiente');
      }
      const signal = await humanSignal(inv, entry, issue);
      if (signal === null) {
        return null;
      }
      const sameStage = entry.step === 'note' && entry.requestState === 'expired';
      const next = await inv.save(entry.iid, {
        step: 'request',
        round: entry.round + 1,
        taskNonce: null,
        draft: null,
        evidenceNotes: signal,
        ...(sameStage ? {} : { stage: 'authoring', template: entry.template === 'feature-authoring.md' || entry.track === 'feature' ? 'feature-authoring.md' : entry.template }),
      });
      return submit(inv, next, issue);
    }
    case 'deliver': {
      // D5 y D11: etiqueta fresca y política de escritura ANTES de cualquier efecto externo (push y draft).
      const stage = TEMPLATE_STAGE[(entry.template ?? TRIAGE_TEMPLATE) as DispatchTemplate];
      const expected = expectedLabel('stage', stage);
      const current = await freshLabel(inv, entry.iid);
      const marker = issueMarker('review', entry.iid, entry.round);
      const noteFor = (change: number | null) =>
        `**ai-hub · entrega** — draft abierto (cambio !${change ?? '?'}) desde la rama \`${entry.branch ?? '-'}\`. La revisión y el merge son humanos.`;
      const recorded = entry.changeRequest ?? null;
      // Idempotencia ante caídas: con el draft ya registrado y la etiqueta en ai::in-review, la transición fue la
      // propia (caída tras escribir la etiqueta y antes de guardar el paso). Se completa la nota una sola vez y se
      // guarda `review`; nunca se trata como un cambio humano, nunca se vuelve a entregar.
      const own = recorded !== null && current === IN_REVIEW;
      if (!own && current !== expected) {
        return humanMoved(inv, entry, current, expected, 'la entrega');
      }
      if (labelPermit(env.manifest).kind === 'withheld') {
        return withheldOutcome(entry.iid);
      }
      let change = recorded;
      if (change === null) {
        const result = await env.deliver(entry.iid);
        if (!result.ok) {
          return inv.block(entry, result.reason ?? 'push_rejected', `la entrega no abrió el draft (${result.reason ?? 'sin motivo'})`);
        }
        change = result.changeRequest;
        // El draft se registra ANTES de escribir la etiqueta: una caída posterior nunca vuelve a empujar ni a abrir.
        await inv.save(entry.iid, { changeRequest: change });
        env.checkpoint?.('delivered');
      }
      const written = await inv.mechanical(entry.iid, own ? IN_REVIEW : expected, IN_REVIEW, noteFor(change), marker);
      if (written === 'withheld') {
        return withheldOutcome(entry.iid);
      }
      if (written === 'written') {
        env.checkpoint?.('review_written');
        await inv.save(entry.iid, { step: 'review', changeRequest: change });
        env.checkpoint?.('review_saved');
      }
      return { code: 0, message: null };
    }
    case 'review': {
      if (entry.changeRequest === null || entry.changeRequest === undefined) {
        return null;
      }
      const evidence = await env.tracker.mergeEvidence(entry.changeRequest);
      if (evidence.state === 'merged') {
        const written = await inv.mechanical(entry.iid, expectedLabel('review', null), DONE, `**ai-hub · merge** — el cambio !${entry.changeRequest} se fusionó (evidencia del tracker).`, issueMarker('done', entry.iid, entry.round));
        if (written === 'written') {
          await inv.save(entry.iid, { step: 'done' });
        } else if (written === 'withheld') {
          return withheldOutcome(entry.iid);
        }
        return { code: 0, message: null };
      }
      if (evidence.state === 'closed') {
        return inv.block(entry, 'change_request_closed', `el cambio !${entry.changeRequest} se cerró sin merge; la rama se conserva`);
      }
      return null;
    }
    default:
      return null;
  }
}

/** Claim reanudable por pasos (D7): entrada → asociación → etiqueta con relectura → nota. */
async function claim(inv: Invocation, entry: DispatchEntry, issue: TrackerIssue): Promise<DispatchOutcome> {
  const { env } = inv;
  let current = entry;
  if ((current.claimStep ?? 0) < 1) {
    current = await inv.save(issue.iid, { step: 'claim', claimStep: 1 });
  }
  if ((current.claimStep ?? 0) < 2) {
    try {
      const association = await ensureAssociation(env.root, {
        kind: env.tracker.kind,
        project: env.tracker.projectPath,
        iid: issue.iid,
        title: issue.title,
        base: env.manifest.delivery?.base ?? 'HEAD',
        ...(env.manifest.delivery?.branchPrefix ? { prefix: env.manifest.delivery.branchPrefix } : {}),
      });
      const projected = await env.project(path.resolve(env.root, association.worktree));
      if (!projected.ok) {
        current = await inv.save(issue.iid, { branch: association.branch, worktree: association.worktree });
        return inv.block(current, 'projection_missing', projected.detail);
      }
      current = await inv.save(issue.iid, { claimStep: 2, branch: association.branch, worktree: association.worktree });
    } catch (error) {
      if (error instanceof DeliveryError) {
        return inv.block(current, error.reasonCode, error.message);
      }
      throw error;
    }
  }
  if ((current.claimStep ?? 0) < 3) {
    const written = await inv.mechanical(
      issue.iid,
      expectedLabel('claim', null),
      IN_SPEC,
      `**ai-hub · despacho** — issue reclamada para autoría (rama \`${current.branch ?? '-'}\`). La descripción no se modifica; cada ejecución necesita su aprobación humana.`,
      `<!-- ai-hub:dispatch=${issue.iid} -->`,
    );
    if (written === 'withheld') {
      // Sin etiqueta escrita el reclamo no avanza: ni paso `request`, ni petición, ni lanzamiento.
      return withheldOutcome(issue.iid);
    }
    if (written === 'changed') {
      return { code: 0, message: null };
    }
    current = await inv.save(issue.iid, { claimStep: 4, step: 'request', template: templateFor(current, issue), stage: 'authoring' });
  }
  if ((current.claimStep ?? 0) < 4) {
    await inv.noteOnce(issue.iid, `<!-- ai-hub:dispatch=${issue.iid} -->`, '**ai-hub · despacho** — issue reclamada para autoría.');
    await inv.save(issue.iid, { claimStep: 4, step: 'request', template: templateFor(current, issue), stage: 'authoring' });
  }
  return { code: 0, message: null };
}

/** Elegibilidad de reclamo (D1). */
export function claimable(issue: TrackerIssue, since: string, entry: DispatchEntry | undefined): boolean {
  if (!issue.labels.includes(TODO_LABEL) || FEATURE_MARKER.test(issue.description)) {
    return false;
  }
  if (entry !== undefined) {
    return entry.adopted && (entry.step === undefined || entry.step === 'claim');
  }
  const created = issue.createdAt ?? null;
  return created !== null && Date.parse(created) > Date.parse(since);
}

/**
 * Una invocación del despachador. Devuelve como mucho un mensaje; sin nada nuevo, ninguno.
 */
export async function runDispatcher(env: DispatchEnv): Promise<DispatchOutcome> {
  try {
    return await withLock(projectLockPath(env.root, 'dispatch'), 'despacho', () => dispatchOnce(env), { waitMs: 0 });
  } catch (error) {
    if (error instanceof LockHeldError) {
      return { code: 0, message: null };
    }
    throw error;
  }
}

/** Prefijo del aviso de caída del tracker a mitad de una acción. */
const ACTION_OUTAGE = 'action:';

/** Parada por configuración con un solo aviso por causa (D16): las siguientes invocaciones callan. */
async function stopOnce(env: DispatchEnv, previous: string | null, fingerprint: string, message: string): Promise<DispatchOutcome> {
  if (previous === fingerprint) {
    return { code: 0, message: null };
  }
  await updateNotices(env.root, { stop: fingerprint });
  return { code: 1, message };
}

async function dispatchOnce(env: DispatchEnv): Promise<DispatchOutcome> {
  const since = env.manifest.control?.dispatch?.since;
  if (env.manifest.control?.dispatch?.enabled !== true || since === undefined) {
    return { code: 0, message: null };
  }
  const registry = await readRegistry(env.root);
  if (!registry.ok) {
    return { code: 1, message: `[ai-hub] despacho detenido (${registry.reason}): ${registry.detail}` };
  }
  const notices = await readNotices(env.root);
  // D5 y 9.2: sin una política de etiquetas que permita escribir, nada avanza: ni reclamo, ni petición, ni lanzamiento.
  if (labelPermit(env.manifest).kind === 'withheld') {
    return stopOnce(
      env,
      notices.stop ?? null,
      'label_policy',
      '[ai-hub] despacho detenido (label_update_unprotected, configuration): control.labels.mode no es unprotected y el tracker no ofrece actualización condicional; no se reclama, no se pide ni se lanza nada. Acción: declara control.labels.mode: unprotected o ai-hub control dispatch --disable',
    );
  }
  const isolation = await env.isolation();
  if (!isolation.verified) {
    const fingerprint = `${isolation.pieces.join(',')}|${isolation.detail}`;
    if (notices.isolation === fingerprint) {
      return { code: 0, message: null };
    }
    await updateNotices(env.root, { isolation: fingerprint });
    return { code: 0, message: `[ai-hub] despacho detenido (isolation_unverified, policy): ${isolation.detail} · piezas: ${isolation.pieces.join(', ')}; no se reclama, no se pide ni se lanza nada` };
  }
  if (notices.isolation !== null) {
    await updateNotices(env.root, { isolation: null });
  }
  let board: TrackerIssue[];
  let bot: number | null;
  try {
    board = await env.tracker.labelledIssues();
    bot = await env.tracker.currentUserId();
  } catch {
    if (notices.outage !== null) {
      return { code: 0, message: null };
    }
    await updateNotices(env.root, { outage: env.now.toISOString() });
    return { code: 0, message: '[ai-hub] despacho: el tracker no responde (infrastructure); no se escribe nada y se reintenta en la siguiente ejecución' };
  }
  // Un fallo a mitad de una acción (`action:`) no se da por resuelto con leer el tablero: se limpia cuando una
  // pasada completa termina sin error, en silencio, así que el aviso no se repite en cada invocación.
  if (notices.outage !== null && !notices.outage.startsWith(ACTION_OUTAGE)) {
    await updateNotices(env.root, { outage: null });
    return { code: 0, message: '[ai-hub] despacho: el tracker vuelve a responder' };
  }
  if (bot === null) {
    // Sin la identidad del bot no se distinguen sus notas de las humanas: fail-closed.
    return stopOnce(env, notices.stop ?? null, 'tracker_identity', '[ai-hub] despacho detenido (tracker_identity, configuration): el tracker no devuelve la identidad del bot; sin ella no se distinguen sus notas de las humanas y no se escribe nada');
  }
  if ((notices.stop ?? null) !== null) {
    await updateNotices(env.root, { stop: null });
  }
  const inv = new Invocation(env, registry.entries, board);
  inv.botId = bot;
  try {
    const outcome = await actOnce(inv, board, since);
    if (notices.outage !== null) {
      await updateNotices(env.root, { outage: null });
    }
    return outcome;
  } catch (error) {
    if (!(error instanceof TrackerError)) {
      throw error;
    }
    // 8.10: un fallo del tracker a mitad de una acción no tumba el job: un aviso, ninguna escritura más, y el estado
    // guardado es el de antes del paso que falló (cada paso es reanudable).
    if ((await readNotices(env.root)).outage !== null) {
      return { code: 0, message: null };
    }
    await updateNotices(env.root, { outage: `${ACTION_OUTAGE}${env.now.toISOString()}` });
    return { code: 0, message: `[ai-hub] despacho: el tracker falló a mitad de una acción (${error.failureClass}); no se escribe nada más y se reanuda en la siguiente ejecución` };
  }
}

async function actOnce(inv: Invocation, board: TrackerIssue[], since: string): Promise<DispatchOutcome> {
  const { env } = inv;
  // 1. Run activo (como mucho uno por proyecto).
  let runActive = false;
  const active = [...inv.entries.values()].filter((entry) => entry.runState === 'launching' || entry.runState === 'running').sort((a, b) => a.iid - b.iid);
  for (const entry of active) {
    const result = await reconcile(inv, entry);
    if (result === 'active') {
      runActive = true;
      continue;
    }
    // Una acción silenciosa (evaluación, reintento) también cuenta como la acción de esta invocación.
    return result;
  }
  // 2. Una acción nueva sobre el iid menor.
  const candidates = new Set<number>([...inv.entries.keys(), ...board.filter((issue) => claimable(issue, since, inv.entries.get(issue.iid))).map((issue) => issue.iid)]);
  for (const iid of [...candidates].sort((a, b) => a - b)) {
    const entry = inv.entries.get(iid);
    const issue = inv.board.get(iid);
    if (issue === undefined) {
      continue;
    }
    if (entry === undefined || entry.step === undefined) {
      if (!claimable(issue, since, entry)) {
        continue;
      }
      return claim(inv, entry ?? newEntry(env.manifest.project.id, iid, env.now, false), issue);
    }
    if (entry.runState === 'launching' || entry.runState === 'running') {
      continue;
    }
    const result = await act(inv, entry, issue, runActive);
    if (result !== null) {
      return result;
    }
  }
  return { code: 0, message: null };
}

/** Comprueba si un proceso vive (señal 0). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export { acceptedClosing };
