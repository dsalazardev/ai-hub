import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { classify, hostGit } from '../src/control/dispatch-engine.js';
import { decisionId, readDecisions, recordDecision } from '../src/control/ledger.js';
import { readRequests } from '../src/control/requests.js';
import { revokeGrant } from '../src/control/grants.js';
import { acquireLock, projectLockPath } from '../src/harness/lock.js';
import { updateState } from '../src/harness/state-store.js';
import { featureSealAtRef } from '../src/speckit/seal.js';
import { writes } from './control-fake.js';
import { humanNote, requestPrefix, world, type World } from './dispatch-world.js';

/**
 * issue-driven-orchestration 5.4–5.7, 6.x y 7.1–7.3: el motor del despachador con el runner real en proceso y dobles de
 * tracker, proveedor y harness. Cada prueba nombra el escenario de la spec que cubre.
 */

let w: World;

afterEach(async () => {
  await w?.dispose();
});

function todo(iid: number, title = `Issue ${iid}`, description = 'Descripción de la issue.') {
  return { iid, title, labels: ['ai::todo'], description, notes: [], createdAt: '2026-11-05T10:00:00Z' };
}

const later = (minutes: number) => {
  w.now = new Date(w.now.getTime() + minutes * 60_000);
};

/** Reclamo, petición y aprobación humana de la primera ronda. */
async function granted(iid: number): Promise<void> {
  await w.dispatch();
  await w.dispatch();
  const reply = await w.reply('aprobar', String(iid), await requestPrefix(w.h.root, iid));
  expect(reply.code, reply.out + reply.err).toBe(0);
}

const FEATURE = (iid: number, slug = '001-export') => ({
  [`.ai-hub/work/issue-${iid}/triage.md`]: 'track: feature\n',
  [`specs/${slug}/spec.md`]: '# Spec\n',
  [`specs/${slug}/plan.md`]: '# Plan\n',
  [`specs/${slug}/tasks.md`]: '- [ ] T001\n',
});

const label = (iid: number) => w.gitlab.issues.get(iid)!.labels;

describe('5.4 — lock dispatch, una acción por invocación, iid menor y un run activo', () => {
  it('Concurrent invocation: con el lock tomado, sale sin leer el tracker ni escribir', async () => {
    w = await world({ issues: [todo(3)] });
    const lock = await acquireLock(projectLockPath(w.h.root, 'dispatch'), 'otra invocación');
    try {
      expect(await w.dispatch()).toEqual({ code: 0, message: null });
      expect(w.gitlab.requests).toEqual([]);
    } finally {
      await lock.release();
    }
  });

  it('Lowest iid first: dos issues reclamables, una sola acción sobre la menor', async () => {
    w = await world({ issues: [todo(9), todo(3)] });
    await w.dispatch();
    expect(label(3)).toEqual(['ai::in-spec']);
    expect(label(9)).toEqual(['ai::todo']);
    expect(writes(w.gitlab.requests).filter((request) => request.method === 'PUT')).toHaveLength(1);
  });

  it('One active run per project: con un run vivo, la otra concesión aprobada no se lanza', async () => {
    w = await world({ issues: [todo(3), todo(9)] });
    await granted(3);
    w.alive = true;
    await w.dispatch({ runLaunch: false });
    expect(w.launched).toHaveLength(1);
    // La 9 avanza hasta tener su concesión aprobada, pero no se lanza mientras la 3 sigue viva.
    await w.dispatch();
    await w.dispatch();
    expect((await w.reply('aprobar', '9', await requestPrefix(w.h.root, 9))).code).toBe(0);
    await w.dispatch({ runLaunch: false });
    await w.dispatch({ runLaunch: false });
    expect(w.launched).toHaveLength(1);
  });

  it('Isolation unverified: un aviso único con las piezas, sin tracker ni escrituras; después silencio', async () => {
    w = await world({ issues: [todo(3)] });
    w.overrides.isolation = async () => ({ verified: false, pieces: ['mounts'], detail: 'la configuración cambió' });
    const first = await w.dispatch();
    expect(first.message).toMatch(/isolation_unverified.*mounts/);
    expect((await w.dispatch()).message).toBeNull();
    expect(w.gitlab.requests).toEqual([]);
    expect(label(3)).toEqual(['ai::todo']);
  });

  it('Tracker outage: un aviso, silencio mientras dura y un aviso de recuperación', async () => {
    w = await world({ issues: [todo(3)] });
    const original = w.gitlab.fetch;
    let down = true;
    w.gitlab.fetch = async (url, init) => {
      if (down) {
        throw new Error('ECONNREFUSED');
      }
      return original(url, init);
    };
    expect((await w.dispatch()).message).toMatch(/el tracker no responde/);
    expect((await w.dispatch()).message).toBeNull();
    down = false;
    expect((await w.dispatch()).message).toMatch(/vuelve a responder/);
    expect(label(3)).toEqual(['ai::todo']);
  });
});

describe('5.5–5.7 — lanzamiento, recuperación y limpieza del task file (D7, D21)', () => {
  it('Slow child: lease vigente y proceso vivo; una segunda invocación no relanza ni borra el archivo', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    w.alive = true;
    await w.dispatch({ runLaunch: false });
    const entry = await w.entry(3);
    expect(entry.runState).toBe('launching');
    expect(entry.lease?.owner).toBe('test-host:999999');
    await w.dispatch({ runLaunch: false });
    expect(w.launched).toHaveLength(1);
    expect(await fs.access(entry.taskPath!).then(() => true, () => false)).toBe(true);
  });

  it('Child crashes before consuming: archivo y concesión intactos; reintento con la misma concesión sin otra aprobación', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await w.dispatch({ runLaunch: false });
    const crashed = await w.runLast({
      beforeConsume: () => {
        throw new Error('caída simulada');
      },
    });
    expect(crashed.code).not.toBe(0);
    const entry = await w.entry(3);
    expect(await fs.access(entry.taskPath!).then(() => true, () => false)).toBe(true);
    expect((await readRequests(w.h.root))[entry.requestId!].status).toBe('approved');
    // El hijo murió: reintento programado (antes del arranque), sin relanzar todavía.
    await w.dispatch({ runLaunch: false });
    expect((await w.entry(3)).attempts).toBe(1);
    expect(w.launched).toHaveLength(1);
    later(20);
    w.turns.push({ files: FEATURE(3), state: 'DONE', artifact: 'specs/001-export/spec.md' });
    await w.dispatch();
    expect(w.launched).toHaveLength(2);
    expect(w.launched[1]).toEqual(w.launched[0]);
    await w.dispatch();
    expect(await w.entry(3)).toMatchObject({ step: 'spec', feature: '001-export' });
    expect(Object.values(await readRequests(w.h.root)).filter((item) => item.iid === 3)).toHaveLength(1);
    // Tras registrar el run, el runner borró el task file.
    expect(await fs.access(entry.taskPath!).then(() => true, () => false)).toBe(false);
  });

  it('Crash after consuming before registering: consumed_unregistered → reconcile_required y el resto se borra', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await w.dispatch({ runLaunch: false });
    const entry = await w.entry(3);
    await updateState<Record<string, unknown>>(w.h.root, 'grants', (records) => ({
      ...records,
      [entry.requestId!]: { ...(records[entry.requestId!] as Record<string, unknown>), status: 'consumed', consumedBy: '20261109-100000Z-dead00' },
    }));
    later(120);
    const blocked = await w.dispatch();
    expect(blocked.message).toMatch(/reconcile_required/);
    expect(label(3)).toEqual(['ai::blocked']);
    expect(w.gitlab.issues.get(3)!.notes.at(-1)?.body).toContain('consumed_unregistered');
    expect(await fs.access(entry.taskPath!).then(() => true, () => false)).toBe(false);
  });

  it('Task file missing before launch: se re-renderiza con el mismo nonce y SHA, y arranca con la misma concesión', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    const entry = await w.entry(3);
    await fs.rm(entry.taskPath!);
    w.turns.push({ files: FEATURE(3), state: 'DONE', artifact: 'specs/001-export/spec.md' });
    await w.dispatch();
    expect(w.launched).toHaveLength(1);
    expect(w.tasks[0]).toContain(`UNTRUSTED-${entry.taskNonce}`);
  });

  it('Issue edited after approval: el re-render cambia el SHA → task_changed, concesión revocada y bloqueo', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    const entry = await w.entry(3);
    await fs.rm(entry.taskPath!);
    w.gitlab.issues.get(3)!.description = 'Otra cosa distinta.';
    const blocked = await w.dispatch();
    expect(blocked.message).toMatch(/task_changed/);
    expect((await readRequests(w.h.root))[entry.requestId!].status).toBe('revoked');
    expect(w.launched).toEqual([]);
  });

  it('Pre-start refusals: tres reintentos espaciados y el cuarto fallo bloquea (D12)', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    const none = { resolveBinary: async () => null, emptyDir: async () => '', run: async () => ({ exitCode: 1, stdout: '', started: false }) };
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await w.dispatch({ runLaunch: false });
      const run = await w.runLast({ discovery: none });
      expect(run.err).toContain('no_eligible_harness');
      later(1);
      const outcome = await w.dispatch({ runLaunch: false });
      if (attempt < 4) {
        expect(outcome.message).toBeNull();
        expect((await w.entry(3)).attempts).toBe(attempt);
        later(15 * 2 ** (attempt - 1));
      } else {
        expect(outcome.message).toMatch(/clase runner, no_eligible_harness/);
      }
    }
    expect(label(3)).toEqual(['ai::blocked']);
  });

  it('Failure after start: el run retenido bloquea con reconcile_required, sin reintento', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await w.dispatch({ runLaunch: false });
    await w.runLast({ launch: async () => ({ phase: 'started', ok: false, output: '', reason: 'murió' }) });
    expect((await w.dispatch()).message).toMatch(/reconcile_required/);
    expect(w.launched).toHaveLength(1);
  });
});

describe('6.4 / D9 — comprobaciones tras el run', () => {
  it.each([
    ['scope_violation', { files: { ...FEATURE(3), 'src/app.ts': 'x\n' }, state: 'DONE' }],
    ['uncommitted_changes', { files: FEATURE(3), dirty: { 'notes.txt': 'pendiente\n' }, state: 'DONE' }],
  ] as const)('%s bloquea y no registra el cierre', async (reason, turn) => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    w.turns.push({ ...turn });
    await w.dispatch();
    expect((await w.dispatch()).message).toContain(reason);
    expect((await w.entry(3)).closings).toEqual({});
  });

  it('unexpected_push: la cabeza remota cambió durante el run (solo detección)', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    let head = 'aaa';
    w.overrides.git = { ...hostGit, remoteHead: () => head };
    w.turns.push({ files: FEATURE(3), state: 'DONE' });
    await w.dispatch();
    head = 'bbb';
    expect((await w.dispatch()).message).toContain('unexpected_push');
  });
});

describe('6.5 / D3 — validación de la pista', () => {
  it.each([
    ['track_undeclared', { 'specs/001-x/spec.md': '#\n', 'specs/001-x/plan.md': '#\n', 'specs/001-x/tasks.md': '#\n' }],
    ['track_mismatch', { '.ai-hub/work/issue-3/triage.md': 'track: bug\n', 'specs/001-x/spec.md': '#\n' }],
    ['feature_ambiguous', { ...FEATURE(3), 'specs/002-y/spec.md': '#\n' }],
    ['artifact_missing', { '.ai-hub/work/issue-3/triage.md': 'track: feature\n', 'specs/001-x/spec.md': '#\n' }],
    ['slug_ambiguous', { '.ai-hub/work/issue-3/triage.md': 'track: bug\n', '.specify/bugs/a/assessment.md': '#\n', '.specify/bugs/b/assessment.md': '#\n' }],
  ])('%s', async (reason, files) => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    w.turns.push({ files, state: 'DONE' });
    await w.dispatch();
    expect((await w.dispatch()).message).toContain(reason);
    expect(label(3)).toEqual(['ai::blocked']);
  });
});

describe('6.5 — pistas bug y assessment, y propuestas de cierre humanas', () => {
  it('Verified bug: bug-assess VALID → bug-fix → VERIFIED → draft e in-review; cerrado sin merge bloquea', async () => {
    w = await world({ issues: [todo(4, 'Fallo al guardar', 'Se cae.\n\nai-hub:track=bug\n')] });
    await granted(4);
    expect((await w.entry(4)).template).toBe('bug-assess.md');
    w.turns.push({ files: { '.specify/bugs/save-crash/assessment.md': '# A\n' }, state: 'VALID', artifact: '.specify/bugs/save-crash/assessment.md' });
    await w.dispatch();
    await w.dispatch();
    expect(await w.entry(4)).toMatchObject({ track: 'bug', subject: 'save-crash', template: 'bug-fix.md', step: 'request', round: 2 });
    const ask = await w.dispatch();
    expect(ask.message).toMatch(/etapa bug-fix \(bug-fix\.md\) · ronda 2/);
    expect(label(4)).toEqual(['ai::in-spec']);
    expect((await w.reply('aprobar', '4', await requestPrefix(w.h.root, 4))).code).toBe(0);
    w.turns.push({ files: { 'src/save.ts': 'fix\n', '.specify/bugs/save-crash/fix.md': '#\n', '.specify/bugs/save-crash/test.md': '#\n' }, state: 'VERIFIED' });
    await w.dispatch();
    expect(w.tasks.at(-1)).toContain('.specify/bugs/save-crash');
    await w.dispatch();
    await w.dispatch();
    expect(label(4)).toEqual(['ai::in-review']);
    const mr = [...w.gitlab.mergeRequests.values()][0];
    mr.state = 'closed';
    expect((await w.dispatch()).message).toContain('change_request_closed');
    expect(label(4)).toEqual(['ai::blocked']);
  });

  it.each([
    ['bug', 'INVALID', '.specify/bugs/nope/assessment.md'],
    ['assessment', 'KILL', '.specify/assessments/idea/decision.md'],
  ])('%s %s: solo una propuesta de cierre que confirma un humano; sin escritura de etiqueta', async (track, state, file) => {
    w = await world({ issues: [todo(5, 'Algo', `Texto.\n\nai-hub:track=${track}\n`)] });
    await granted(5);
    w.turns.push({ files: { [file]: '#\n' }, state });
    await w.dispatch();
    const proposal = await w.dispatch();
    expect(proposal.message).toMatch(new RegExp(`${state}: se propone cerrar la issue`));
    expect(label(5)).toEqual(['ai::in-spec']);
    const closing = [...(await readDecisions(w.h.root)).values()].find((item) => item.kind === 'closing');
    expect(closing).toMatchObject({ iid: 5, to: 'ai::done', status: 'pending', round: 1 });
    // Mientras la propuesta está abierta, ninguna otra petición.
    expect((await w.dispatch()).message).toBeNull();
  });

  it('Assessment GO: la siguiente petición es la autoría de la feature', async () => {
    w = await world({ issues: [todo(6, 'Idea', 'Texto.\n\nai-hub:track=assessment\n')] });
    await granted(6);
    w.turns.push({ files: { '.specify/assessments/idea/decision.md': '#\n' }, state: 'GO' });
    await w.dispatch();
    await w.dispatch();
    expect((await w.dispatch()).message).toMatch(/feature-authoring\.md\) · ronda 2/);
  });

  it('NEEDS_REPRODUCTION bloquea', async () => {
    w = await world({ issues: [todo(7, 'Raro', 'X.\n\nai-hub:track=bug\n')] });
    await granted(7);
    w.turns.push({ files: { '.specify/bugs/raro/assessment.md': '#\n' }, state: 'NEEDS_REPRODUCTION' });
    await w.dispatch();
    expect((await w.dispatch()).message).toContain('NEEDS_REPRODUCTION');
  });
});

describe('6.3 / D20 — rechazo, revocación y vencimiento', () => {
  it('Revoked grant: grant_revoked', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await revokeGrant(w.h.root, (await w.entry(3)).requestId!, w.now);
    expect((await w.dispatch()).message).toContain('grant_revoked');
  });

  it('Expired request with expire: block → request_expired', async () => {
    w = await world({ issues: [todo(3)] });
    await w.dispatch();
    await w.dispatch();
    later(25 * 60);
    expect((await w.dispatch()).message).toContain('request_expired');
    expect(label(3)).toEqual(['ai::blocked']);
  });

  it('Expired request with expire: notify → un aviso, sin etiqueta; una nota humana abre otra petición', async () => {
    w = await world({ issues: [todo(3)], expire: 'notify' });
    await w.dispatch();
    await w.dispatch();
    later(25 * 60);
    expect((await w.dispatch()).message).toMatch(/caducó sin respuesta \(request_expired\)/);
    expect(label(3)).toEqual(['ai::in-spec']);
    expect((await w.dispatch()).message).toBeNull();
    humanNote(w, 3, 'Sigo interesado.');
    expect((await w.dispatch()).message).toMatch(/petición de ejecución/);
  });

  it('One human matter per issue: con una decisión abierta no se envía otra petición', async () => {
    w = await world({ issues: [todo(3)] });
    await w.dispatch();
    const base = { kind: 'closing' as const, iid: 3, from: 'ai::in-spec', to: 'ai::done', state: 'KILL', source: 'local' as const, seal: null };
    const id = decisionId(base);
    await recordDecision(w.h.root, { id, ...base, feature: 'x', hash: id, createdAt: w.now.toISOString(), expiresAt: new Date(w.now.getTime() + 86_400_000).toISOString(), status: 'pending' });
    expect((await w.dispatch()).message).toBeNull();
    expect(Object.values(await readRequests(w.h.root))).toEqual([]);
  });

  it('Spec rejected: una nota; la ronda siguiente espera una nota humana y lleva el motivo como evidencia', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    w.turns.push({ files: FEATURE(3), state: 'DONE' });
    await w.dispatch();
    await w.dispatch();
    await w.poll();
    const entry = await w.entry(3);
    const seal = await featureSealAtRef(w.h.root, entry.branch!, 'specs/001-export');
    expect((await w.reply('rechazar', '3', 'falta', 'el', 'formato')).code).toBe(0);
    expect(label(3)).toEqual(['ai::in-spec']);
    await w.dispatch();
    expect(w.gitlab.issues.get(3)!.notes.filter((note) => note.body.includes('ai-hub:spec-rejected=1'))).toHaveLength(1);
    expect((await w.dispatch()).message).toBeNull();
    humanNote(w, 3, 'Usad CSV.');
    expect((await w.dispatch()).message).toMatch(/feature-authoring\.md\) · ronda 2/);
    expect((await w.reply('aprobar', '3', await requestPrefix(w.h.root, 3))).code).toBe(0);
    w.turns.push({ files: { 'specs/001-export/spec.md': '# Spec 2\n' }, state: 'DONE' });
    await w.dispatch();
    expect(w.tasks.at(-1)).toContain('falta el formato');
    expect(w.tasks.at(-1)).toContain('Usad CSV.');
    expect(seal).toMatch(/^[a-f0-9]{64}$/);
  });

  it('clarification_rounds: con maxRounds 1, una segunda aclaración bloquea', async () => {
    w = await world({ issues: [todo(3)], maxRounds: 1 });
    await granted(3);
    w.turns.push({ files: { '.ai-hub/work/issue-3/q.md': '?\n' }, state: 'NEEDS_CLARIFICATION', reason: 'dudas' });
    await w.dispatch();
    expect((await w.dispatch()).message).toContain('clarification_rounds');
  });
});

describe('7.1 — transiciones mecánicas con nota, relectura y política de etiquetas', () => {
  it('withhold (modo por defecto): nada avanza — ni etiqueta, ni nota, ni registro, ni petición, ni lanzamiento; un aviso', async () => {
    w = await world({ issues: [todo(3)], labels: 'withhold' });
    const first = await w.dispatch();
    expect(first).toMatchObject({ code: 1 });
    expect(first.message).toContain('label_update_unprotected');
    expect(first.message).toContain('control.labels.mode: unprotected');
    // Un solo aviso: las invocaciones siguientes callan y siguen sin hacer nada.
    expect((await w.dispatch()).message).toBeNull();
    expect((await w.dispatch()).message).toBeNull();
    expect(label(3)).toEqual(['ai::todo']);
    expect(writes(w.gitlab.requests)).toEqual([]);
    expect(w.gitlab.issues.get(3)!.notes).toEqual([]);
    expect(await w.entry(3)).toBeUndefined();
    expect(Object.keys(await readRequests(w.h.root))).toEqual([]);
    expect(w.launched).toEqual([]);
  });

  it('Human label change wins: la etiqueta cambió entre la lectura y la escritura → label_changed, nada escrito', async () => {
    w = await world({ issues: [todo(3)] });
    const original = w.gitlab.fetch;
    w.gitlab.fetch = async (url, init) => {
      if ((init.method ?? 'GET') === 'GET' && /\/issues\/3$/.test(new URL(url).pathname)) {
        w.gitlab.issues.get(3)!.labels = ['ai::in-dev'];
      }
      return original(url, init);
    };
    await w.dispatch();
    expect(label(3)).toEqual(['ai::in-dev']);
    expect(writes(w.gitlab.requests)).toEqual([]);
    expect((await w.entry(3)).lastReason).toBe('label_changed');
  });

  it('push_rejected en la entrega bloquea sin abrir el draft', async () => {
    w = await world({ issues: [todo(1688, 'Constitución', 'X.\n\nai-hub:track=constitution\n')] });
    await granted(1688);
    w.turns.push({ files: { '.specify/memory/constitution.md': '#\n' }, state: 'DONE' });
    await w.dispatch();
    await w.dispatch();
    w.overrides.deliver = async () => ({ ok: false, reason: 'push_rejected', changeRequest: null });
    expect((await w.dispatch()).message).toContain('push_rejected');
    expect(w.gitlab.mergeRequests.size).toBe(0);
    expect(label(1688)).toEqual(['ai::blocked']);
  });
});

describe('7.3 — clases de fallo (D12)', () => {
  it.each([
    ['no_eligible_harness', 'runner'],
    ['projection_missing', 'configuration'],
    ['track_mismatch', 'specification'],
    ['NEEDS_WORK', 'tests'],
    ['timeout', 'limits'],
    ['git_failed', 'infrastructure'],
    ['closing_rejected', 'logic'],
    ['request_rejected', 'policy'],
    ['scope_violation', 'policy'],
  ])('%s → %s', (reason, klass) => {
    expect(classify(reason)).toBe(klass);
  });
});
