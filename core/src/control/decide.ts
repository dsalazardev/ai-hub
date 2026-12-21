import { loadManifestContext, type ProjectManifest } from '../manifest/manifest.js';
import { barred, describeBarrier, ledgerBarrier, withLedgerLock,
  controlSettings,
  decisionId,
  openDecisionsFor,
  readDecisions,
  recordDecision,
  recordStatus,
  type ControlSettings,
  type Decision,
  type DecisionKind,
  type EvidenceSource,
} from './ledger.js';
import { impactOf, type DecisionView, type EvidenceItem } from './render.js';
import { boardIssues, boardRegistry, runTick, sealFor, type Board, type TickProposal } from './tick.js';
import { trackerFromHarness, defaultTrackerFetch, type TrackerFetch } from './tracker.js';

const SPEC_READY = 'ai::spec-ready';
const IN_SPEC = 'ai::in-spec';
const IN_DEV = 'ai::in-dev';

export interface DecideOptions {
  online?: boolean;
  labelsFrom?: string;
  issue?: number;
  /** Máximo de decisiones nuevas a publicar en esta ejecución (Discord: una por mensaje). */
  limit?: number;
  now?: Date;
  trackerFetch?: TrackerFetch;
  /** Rama del espejo para el sello (D3). */
  ref?: string;
  /** Tablero ya leído (ingest). */
  board?: Board;
}

export interface DecideResult {
  fresh: DecisionView[];
  settings: ControlSettings;
  /** Barrera del registro (R-025, R-045): texto para la persona, o null. Las issues detenidas no publican. */
  barrier: string | null;
  /** Issues detenidas con `invalid_status` (R-109), nombrando la nota. */
  stopped: string[];
  /** El registro de despacho no se pudo leer (`dispatch_registry`); sus issues no publican. */
  registryProblem?: string;
}

export class ControlConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlConfigError';
  }
}

export async function requireSettings(manifest: ProjectManifest): Promise<ControlSettings> {
  const settings = controlSettings(manifest);
  if (settings === null) {
    throw new ControlConfigError('el plano de control necesita manifest.control (aprobadores, ttlHours, expire)');
  }
  return settings;
}

interface Candidate {
  kind: DecisionKind;
  to: string;
  hash?: string;
  summary: string;
}

/** Qué decisión corresponde a una propuesta del tick (D0: la etiqueta y `human` vienen de `exit_effects`). */
export function candidateFor(proposal: TickProposal, sealValue: string | null, approvedHash: string | undefined): Candidate | null {
  const { current, proposed, latest } = proposal;
  if (proposed !== null && proposed !== current) {
    if (proposal.human) {
      return { kind: 'closing', to: proposed, summary: `el carril propone cerrar (${latest}); requiere confirmación humana` };
    }
    if (current === SPEC_READY && proposed === IN_DEV && proposal.seal === 'ok') {
      return { kind: 'preapproved', to: IN_DEV, summary: 'la spec aprobada sigue intacta; el desarrollo puede empezar' };
    }
    return { kind: 'transition', to: proposed, summary: `${proposal.reason}${proposal.rounds > 0 ? ` (ronda ${proposal.rounds})` : ''}` };
  }
  // §5: el arnés publica la spec sellada para que un humano la apruebe con su hash.
  if (current === IN_SPEC && sealValue !== null && approvedHash === undefined) {
    return { kind: 'spec-approval', to: SPEC_READY, hash: sealValue, summary: 'la spec está completa y sellada; falta la aprobación humana (§5)' };
  }
  return null;
}

function evidenceFor(proposal: TickProposal, candidate: Candidate, source: EvidenceSource, sealValue: string | null): EvidenceItem[] {
  const items: EvidenceItem[] = [];
  if (proposal.latest !== null) {
    const where = proposal.sourceRef ? ` (${proposal.sourceRef})` : '';
    items.push(
      source === 'local'
        ? { text: `estado ${proposal.latest} registrado para ${proposal.feature}`, source: 'local (.ai-hub/runs, ai-hub control tick)' }
        : source === 'pipeline'
          ? { text: `estado ${proposal.latest} reportado por el motor y confirmado por CI${where}`, source: 'pipeline (verificado por CI, no por este host)' }
          : { text: `estado ${proposal.latest} reportado por el motor${where}`, source: 'remote: declarado por el motor, no verificado por el arnés' },
    );
  }
  if (candidate.kind === 'spec-approval' && sealValue !== null) {
    items.push({ text: `sello sha256 ${sealValue}`, source: `local (ai-hub gate --seal ${sealValue.slice(0, 8)}…)` });
  } else if (proposal.seal !== 'not-needed') {
    items.push({ text: `sello ${proposal.seal}: ${proposal.reason}`, source: 'local (ai-hub control tick)' });
  }
  if (proposal.rounds > 0) {
    items.push({ text: `rondas de converge: ${proposal.rounds}`, source: 'local (.ai-hub/runs)' });
  }
  return items;
}

/**
 * Calcula y publica (en el registro) las decisiones nuevas. Determinista e idempotente: una decisión ya
 * registrada no se vuelve a publicar; una nueva para la misma issue supersede a la abierta anterior.
 */
export async function runDecide(root: string, options: DecideOptions = {}): Promise<DecideResult> {
  const now = options.now ?? new Date();
  const manifest = (await loadManifestContext(root)).manifest;
  const settings = await requireSettings(manifest);
  let board = options.board;
  if (!board && options.online && options.labelsFrom === undefined) {
    board = await boardIssues(await trackerFromHarness(root, manifest, options.trackerFetch ?? defaultTrackerFetch), await boardRegistry(root));
  }
  const tick = await runTick(root, {
    ...(options.labelsFrom !== undefined ? { labelsFrom: options.labelsFrom } : {}),
    ...(options.issue !== undefined ? { issue: options.issue } : {}),
    ...(board ? { board } : {}),
    ...(options.ref ? { ref: options.ref } : {}),
  });
  const issues = new Map((board?.issues ?? []).map((issue) => [issue.feature, issue]));
  // R-008: leer, decidir y publicar bajo el lock del registro (dos publicadores dejan una sola abierta).
  return withLedgerLock(root, async () => {
  const decisions = await readDecisions(root);
  const barrier = await ledgerBarrier(root);
  const fresh: DecisionView[] = [];
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  for (const proposal of tick.proposals) {
    // Una issue detenida por la barrera no publica: sus decisiones previas no se pueden leer con certeza.
    if (proposal.iid === null || fresh.length >= limit || barred(barrier, proposal.iid)) {
      continue;
    }
    const issue = issues.get(proposal.feature);
    const dispatch = issue?.iid === proposal.iid ? issue.dispatch : undefined;
    // D20: una issue del registro no publica nada con una petición abierta, un run activo o sin cierre aceptado de
    // su ronda actual. Su sello sale de la rama de la asociación (D2b), nunca del checkout ni de `--ref`.
    if (dispatch !== undefined && dispatch.hold !== null) {
      continue;
    }
    const sealValue = dispatch !== undefined ? (dispatch.branch === null ? null : await sealFor(root, proposal.feature, dispatch.branch)) : await sealFor(root, proposal.feature, options.ref);
    const candidate = candidateFor(proposal, sealValue, issue?.approvedHash);
    if (candidate === null) {
      continue;
    }
    const source: EvidenceSource = proposal.source ?? 'local';
    const base = {
      kind: candidate.kind,
      iid: proposal.iid,
      from: proposal.current,
      to: candidate.to,
      state: proposal.latest,
      source,
      seal: sealValue,
      ...(dispatch !== undefined ? { round: dispatch.round } : {}),
    };
    const id = decisionId(base);
    if (decisions.has(id)) {
      continue;
    }
    for (const open of openDecisionsFor(decisions, proposal.iid)) {
      await recordStatus(root, open.id, 'superseded', now, { reason: 'new_decision' });
    }
    const decision: Decision = {
      id,
      ...base,
      feature: proposal.feature,
      hash: candidate.hash ?? id,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + settings.ttlHours * 3_600_000).toISOString(),
      status: candidate.kind === 'preapproved' ? 'approved' : 'pending',
      updatedAt: now.toISOString(),
    };
    await recordDecision(root, {
      id: decision.id,
      kind: decision.kind,
      iid: decision.iid,
      feature: decision.feature,
      from: decision.from,
      to: decision.to,
      state: decision.state,
      source: decision.source,
      seal: decision.seal,
      hash: decision.hash,
      createdAt: decision.createdAt,
      expiresAt: decision.expiresAt,
      status: decision.status,
      ...(decision.round !== undefined ? { round: decision.round } : {}),
    });
    decisions.set(id, decision);
    fresh.push({
      decision,
      title: issue?.title ?? proposal.feature,
      summary: candidate.summary,
      impact: impactOf(candidate.to),
      evidence: evidenceFor(proposal, candidate, source, sealValue),
    });
  }
  const stopped = (tick.invalidStatus ?? []).map(
    (item) => `#${item.iid}: invalid_status: la nota de estado más reciente (${item.ref}) no cumple el contrato; la issue se detiene hasta que se publique un cierre válido`,
  );
  return { fresh, settings, barrier: describeBarrier(barrier), stopped, ...(tick.registryProblem !== undefined ? { registryProblem: tick.registryProblem } : {}) };
  });
}
