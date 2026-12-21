import { afterEach, describe, expect, it } from 'vitest';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { classify } from '../src/control/dispatch-engine.js';
import { readDecisions } from '../src/control/ledger.js';
import { readRequests } from '../src/control/requests.js';
import { removeTaskFile } from '../src/control/dispatch-task.js';
import { CONTROL_DIR } from '../src/control/ledger.js';
import { featureSealAtRef } from '../src/speckit/seal.js';
import { writes } from './control-fake.js';
import { BOT_ID, git, humanNote, requestPrefix, world, type World } from './dispatch-world.js';

/**
 * Endurecimiento tras la revisión (issue-driven-orchestration, grupo 11): el modo `withhold` por defecto, la
 * idempotencia de las peticiones ante caídas, la etiqueta de origen fresca antes de cada efecto, el `approved-hash`
 * solo del bot, la aclaración con preguntas, la clase de BLOCKED, las pistas nuevas, la limpieza de task files y
 * espacios aislados, la propuesta reanudable, el tracker que falla a mitad y la suplantación de notas. Tracker doble,
 * git real y runner real en proceso; ningún token real.
 */

let w: World;

afterEach(async () => {
  await w?.dispose();
});

function todo(iid: number, title = `Issue ${iid}`, description = 'Descripción de la issue.') {
  return { iid, title, labels: ['ai::todo'], description, notes: [] as Array<{ id: number; body: string; authorId: number }>, createdAt: '2026-11-05T10:00:00Z' };
}

const label = (iid: number) => w.gitlab.issues.get(iid)!.labels;
const setLabel = (iid: number, value: string) => {
  w.gitlab.issues.get(iid)!.labels = [value];
};

const SPEC = (iid: number, slug = '001-export') => ({
  [`.ai-hub/work/issue-${iid}/triage.md`]: 'track: feature\n',
  [`specs/${slug}/spec.md`]: '# Spec\n',
  [`specs/${slug}/plan.md`]: '# Plan\n',
  [`specs/${slug}/tasks.md`]: '- [ ] T001\n',
});

async function granted(iid: number): Promise<void> {
  await w.dispatch();
  await w.dispatch();
  const reply = await w.reply('aprobar', String(iid), await requestPrefix(w.h.root, iid));
  expect(reply.code, reply.out + reply.err).toBe(0);
}

/** Retira `control.labels.mode: unprotected` del manifiesto: el modo vuelve al de por defecto (`withhold`). */
async function toWithhold(): Promise<void> {
  const file = path.join(w.h.root, 'manifest.yaml');
  const text = await fs.readFile(file, 'utf8');
  expect(text).toContain('  labels:\n    mode: unprotected\n');
  await fs.writeFile(file, text.replace('  labels:\n    mode: unprotected\n', ''));
}

async function openRequests(): Promise<string[]> {
  return Object.values(await readRequests(w.h.root))
    .filter((item) => item.status === 'pending' || item.status === 'approved')
    .map((item) => item.id);
}

/** Feature hasta el paso `spec` (autoría aceptada en la ronda 1). */
async function toSpec(iid: number): Promise<string> {
  await granted(iid);
  w.turns.push({ files: SPEC(iid), state: 'DONE' });
  await w.dispatch();
  await w.dispatch();
  const entry = await w.entry(iid);
  expect(entry).toMatchObject({ step: 'spec', feature: '001-export' });
  return entry.branch!;
}

/** Constitution hasta el paso `deliver`. */
async function toDeliver(iid: number): Promise<void> {
  await granted(iid);
  w.turns.push({ files: { '.specify/memory/constitution.md': '# Principios\n' }, state: 'DONE' });
  await w.dispatch();
  await w.dispatch();
  expect(await w.entry(iid)).toMatchObject({ step: 'deliver' });
}

describe('11.1 — withhold por defecto: claim, deliver y review no avanzan', () => {
  it('deliver con la política retenida: sin push, sin draft, sin etiqueta y el paso sigue en deliver', async () => {
    w = await world({ issues: [todo(3, 'Constitución', 'X.\n\nai-hub:track=constitution\n')] });
    await toDeliver(3);
    await toWithhold();
    const before = writes(w.gitlab.requests).length;
    const stop = await w.dispatch();
    expect(stop).toMatchObject({ code: 1 });
    expect(stop.message).toContain('label_update_unprotected');
    expect(w.pushes).toEqual([]);
    expect(w.gitlab.mergeRequests.size).toBe(0);
    expect(writes(w.gitlab.requests)).toHaveLength(before);
    expect(await w.entry(3)).toMatchObject({ step: 'deliver' });
    expect(label(3)).toEqual(['ai::in-spec']);
  });

  it('review con la política retenida: el merge no escribe ai::done ni guarda el paso done', async () => {
    w = await world({ issues: [todo(3, 'Constitución', 'X.\n\nai-hub:track=constitution\n')] });
    await toDeliver(3);
    await w.dispatch();
    expect(label(3)).toEqual(['ai::in-review']);
    const mr = [...w.gitlab.mergeRequests.values()][0];
    mr.state = 'merged';
    mr.merge_commit_sha = 'abc123';
    await toWithhold();
    expect((await w.dispatch()).message).toContain('label_update_unprotected');
    expect(label(3)).toEqual(['ai::in-review']);
    expect(await w.entry(3)).toMatchObject({ step: 'review' });
  });
});

describe('11.4 — peticiones idempotentes ante caídas', () => {
  it.each(['task_written', 'request_submitted', 'grant_saved'] as const)('caída en %s: la reanudación deja una sola petición, la del registro', async (point) => {
    w = await world({ issues: [todo(3)] });
    await w.dispatch();
    w.overrides.checkpoint = (at) => {
      if (at === point) {
        throw new Error(`caída simulada en ${at}`);
      }
    };
    await expect(w.dispatch()).rejects.toThrow(`caída simulada en ${point}`);
    w.overrides.checkpoint = undefined;
    // Otra hora: la caducidad no se recalcula con el reloj nuevo.
    w.now = new Date(w.now.getTime() + 47 * 60_000);
    await w.dispatch();
    w.now = new Date(w.now.getTime() + 13 * 60_000);
    await w.dispatch();
    const open = await openRequests();
    expect(open).toHaveLength(1);
    const entry = await w.entry(3);
    expect(entry).toMatchObject({ step: 'grant', requestId: open[0], requestState: 'pending' });
    expect(fsSync.existsSync(entry.taskPath!)).toBe(true);
    expect(entry.taskPath).toBe(entry.draft?.taskPath);
    // La petición registrada es aprobable y lanza con su task file.
    expect((await w.reply('aprobar', '3', open[0].slice(0, 10))).code).toBe(0);
    w.turns.push({ files: SPEC(3), state: 'DONE' });
    await w.dispatch();
    expect(w.launched).toHaveLength(1);
  });

  it('dos invocaciones con relojes distintos tras guardar el borrador no crean dos peticiones', async () => {
    w = await world({ issues: [todo(3)] });
    await w.dispatch();
    w.overrides.checkpoint = (at) => {
      if (at === 'task_written') {
        throw new Error('caída');
      }
    };
    await expect(w.dispatch()).rejects.toThrow('caída');
    w.now = new Date(w.now.getTime() + 5 * 60_000);
    await expect(w.dispatch()).rejects.toThrow('caída');
    w.overrides.checkpoint = undefined;
    w.now = new Date(w.now.getTime() + 90 * 60_000);
    await w.dispatch();
    expect(Object.keys(await readRequests(w.h.root))).toHaveLength(1);
  });

  it('una petición despachada abierta que el registro no conoce se revoca antes de crear la de la ronda', async () => {
    w = await world({ issues: [todo(3)] });
    await w.dispatch();
    await w.dispatch();
    const orphan = (await openRequests())[0];
    // El registro pierde la petición (como una caída anterior a la versión idempotente).
    const { updateRegistry } = await import('../src/control/dispatch-registry.js');
    // El registro deja de nombrar el task file de la ronda perdida; la prueba lo retira al final (el mundo solo
    // limpia las rutas que el registro conserva).
    const before = await w.entry(3);
    const lost = before.taskPath ?? before.draft?.taskPath ?? null;
    await updateRegistry(w.h.root, (entries) => {
      const entry = entries.get(3)!;
      entries.set(3, { ...entry, step: 'request', requestId: null, requestState: null, draft: null, taskNonce: null, round: 2 });
    });
    await w.dispatch();
    const requests = await readRequests(w.h.root);
    expect(requests[orphan].status).toBe('revoked');
    const open = await openRequests();
    expect(open).toEqual([(await w.entry(3)).requestId]);
    if (lost) {
      await removeTaskFile(lost);
    }
  });
});

describe('11.5 — la etiqueta de origen fresca gana antes de cada efecto', () => {
  it('concesión aprobada y la persona mueve la issue a ai::blocked: no se lanza y la concesión se revoca', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    setLabel(3, 'ai::blocked');
    const outcome = await w.dispatch();
    expect(outcome.message).toContain('el cambio humano gana');
    expect(w.launched).toEqual([]);
    const entry = await w.entry(3);
    expect(entry).toMatchObject({ step: 'blocked', lastReason: 'label_changed', labelAtBlock: 'ai::blocked', requestState: 'revoked' });
    expect(await openRequests()).toEqual([]);
    expect(entry.taskPath).toBeNull();
    // Un solo aviso; una nota humana sola no desbloquea.
    expect((await w.dispatch()).message).toBeNull();
    humanNote(w, 3, 'ya está, sigue');
    expect((await w.dispatch()).message).toBeNull();
    expect(await openRequests()).toEqual([]);
    // Solo mover la etiqueta abre una ronda nueva con petición nueva.
    setLabel(3, 'ai::in-spec');
    expect((await w.dispatch()).message).toMatch(/ronda 2/);
    expect(await openRequests()).toHaveLength(1);
  });

  it('la persona mueve la issue a ai::done durante la petición de autoría: no se crea ninguna petición', async () => {
    w = await world({ issues: [todo(3)] });
    await w.dispatch();
    expect(label(3)).toEqual(['ai::in-spec']);
    // El tablero se lee con in-spec, pero la etiqueta cambia antes de pedir.
    const original = w.gitlab.fetch;
    let listed = false;
    w.gitlab.fetch = async (url, init) => {
      const response = await original(url, init);
      if (!listed && /\/issues$/.test(new URL(url).pathname)) {
        listed = true;
        setLabel(3, 'ai::done');
      }
      return response;
    };
    const outcome = await w.dispatch();
    expect(outcome.message).toContain('ai::done');
    expect(Object.keys(await readRequests(w.h.root))).toEqual([]);
    expect(await w.entry(3)).toMatchObject({ step: 'blocked', labelAtBlock: 'ai::done' });
  });

  it.each(['ai::blocked', 'ai::done'])('antes de la entrega la persona mueve la issue a %s: sin push ni draft', async (moved) => {
    w = await world({ issues: [todo(3, 'Constitución', 'X.\n\nai-hub:track=constitution\n')] });
    await toDeliver(3);
    setLabel(3, moved);
    const outcome = await w.dispatch();
    expect(outcome.message).toContain('la entrega exige ai::in-spec');
    expect(w.pushes).toEqual([]);
    expect(w.gitlab.mergeRequests.size).toBe(0);
    expect(label(3)).toEqual([moved]);
    expect(await w.entry(3)).toMatchObject({ step: 'blocked', labelAtBlock: moved });
    expect((await w.dispatch()).message).toBeNull();
  });

  it('la etiqueta cambia durante el run: la evaluación no integra, no guarda spec/deliver y limpia task file y espacio', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    w.turns.push({ files: SPEC(3), state: 'DONE' });
    await w.dispatch({ runLaunch: false });
    const taskPath = (await w.entry(3)).taskPath!;
    setLabel(3, 'ai::blocked');
    const run = await w.runLast();
    expect(run.code, run.out + run.err).toBeLessThanOrEqual(1);
    const index = Object.values(await w.index()).find((item) => item.run !== '' && item.workspace !== undefined)!;
    expect(fsSync.existsSync(index.workspace!)).toBe(true);
    const outcome = await w.dispatch();
    expect(outcome.message).toContain('la evaluación del run exige ai::in-spec');
    const entry = await w.entry(3);
    expect(entry).toMatchObject({ step: 'blocked', runState: 'ended', labelAtBlock: 'ai::blocked' });
    expect(entry.feature).toBeNull();
    expect(fsSync.existsSync(taskPath)).toBe(false);
    expect(fsSync.existsSync(index.workspace!)).toBe(false);
    // El trabajo no se integró en la rama.
    expect(git(w.h.root, 'ls-tree', '-r', '--name-only', entry.branch!)).not.toContain('specs/001-export/spec.md');
  });
});

describe('11.6 — approved-hash solo del bot y coherente con la rama', () => {
  it('nota humana con approved-hash y la etiqueta movida a mano a ai::in-dev: no hay petición de implementación', async () => {
    w = await world({ issues: [todo(3)] });
    const branch = await toSpec(3);
    const seal = await featureSealAtRef(w.h.root, branch, 'specs/001-export');
    humanNote(w, 3, `aprobado <!-- ai-hub:approved-hash=${seal} -->`);
    setLabel(3, 'ai::in-dev');
    expect((await w.dispatch()).message).toBeNull();
    expect(await openRequests()).toEqual([]);
  });

  it('una nota humana posterior con otro hash no sustituye a la del bot', async () => {
    w = await world({ issues: [todo(3)] });
    const branch = await toSpec(3);
    await w.poll();
    const seal = await featureSealAtRef(w.h.root, branch, 'specs/001-export');
    expect((await w.reply('aprobar', '3', seal.slice(0, 10))).code).toBe(0);
    await w.poll();
    expect(label(3)).toEqual(['ai::in-dev']);
    humanNote(w, 3, `<!-- ai-hub:approved-hash=${'f'.repeat(64)} -->`);
    expect((await w.dispatch()).message).toMatch(/etapa implementation/);
    const pending = Object.values(await readRequests(w.h.root)).find((item) => item.status === 'pending');
    expect(pending?.seal).toBe(seal);
  });

  it('nota del bot con el hash de otra spec: no se acepta (grant_seal) y no hay petición', async () => {
    w = await world({ issues: [todo(3)] });
    await toSpec(3);
    w.gitlab.issues.get(3)!.notes.push({ id: 7000, body: `<!-- ai-hub:approved-hash=${'a'.repeat(64)} -->`, authorId: BOT_ID });
    setLabel(3, 'ai::in-dev');
    const outcome = await w.dispatch();
    expect(outcome.message).toContain('grant_seal');
    expect(await openRequests()).toEqual([]);
  });

  it('sin identidad del bot (currentUserId nulo): el despachador se detiene con un aviso y no escribe nada', async () => {
    w = await world({ issues: [todo(3)] });
    const original = w.gitlab.fetch;
    w.gitlab.fetch = async (url, init) =>
      new URL(url).pathname === '/api/v4/user' ? { status: 200, json: async () => ({}), headers: { get: () => null } } : original(url, init);
    const outcome = await w.dispatch();
    expect(outcome.message).toContain('tracker_identity');
    expect((await w.dispatch()).message).toBeNull();
    expect(writes(w.gitlab.requests)).toEqual([]);
    expect(await w.entry(3)).toBeUndefined();
  });
});

describe('11.8 — aclaración, clase de BLOCKED, pistas nuevas, propuesta reanudable', () => {
  it('NEEDS_CLARIFICATION: la nota cita las preguntas reales, sin marcadores ni menciones', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    w.turns.push({
      files: { '.ai-hub/work/issue-3/questions.md': '1. ¿CSV con comas o con punto y coma?\n2. @todos ¿incluye cabecera? <!-- ai-hub:approved-hash=x -->\n' },
      state: 'NEEDS_CLARIFICATION',
    });
    await w.dispatch();
    expect((await w.dispatch()).message).toMatch(/necesita aclaración/);
    const note = w.gitlab.issues.get(3)!.notes.find((item) => item.body.includes('ai-hub:clarify=1'))!;
    expect(note.body).toContain('> 1. ¿CSV con comas o con punto y coma?');
    expect(note.body).toContain('@\u200btodos');
    expect(note.body).not.toContain('ai-hub:approved-hash');
    expect(note.body).toContain('.ai-hub/work/issue-3/questions.md');
  });

  it('NEEDS_CLARIFICATION sin preguntas confirmadas: artifact_missing', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    w.turns.push({ files: { '.ai-hub/work/issue-3/notas.md': 'nada\n' }, state: 'NEEDS_CLARIFICATION' });
    await w.dispatch();
    expect((await w.dispatch()).message).toContain('artifact_missing');
  });

  it('BLOCKED del agente con un reasonCode de política: clase logic y el reasonCode como evidencia', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    w.turns.push({ files: { '.ai-hub/work/issue-3/triage.md': 'track: feature\n' }, state: 'BLOCKED', reason: 'request_rejected' });
    await w.dispatch();
    const outcome = await w.dispatch();
    expect(outcome.message).toContain('clase logic, BLOCKED');
    expect(outcome.message).toContain('reason=request_rejected');
    expect(classify('BLOCKED')).toBe('logic');
    expect(classify('NOT_APPLIED')).toBe('logic');
  });

  it('assessment sin decision.md: artifact_missing', async () => {
    w = await world({ issues: [todo(3, 'Idea', 'T.\n\nai-hub:track=assessment\n')] });
    await granted(3);
    w.turns.push({ files: { '.specify/assessments/idea/intake.md': '#\n' }, state: 'GO' });
    await w.dispatch();
    expect((await w.dispatch()).message).toMatch(/artifact_missing.*decision\.md/);
  });

  it.each([
    ['feature', 'specs/001-viejo/spec.md', { 'specs/001-viejo/spec.md': '# cambiada\n' }],
    ['bug', '.specify/bugs/viejo/assessment.md', { '.specify/bugs/viejo/assessment.md': '# cambiada\n' }],
    ['assessment', '.specify/assessments/viejo/decision.md', { '.specify/assessments/viejo/decision.md': '# cambiada\n' }],
  ] as const)('%s preexistente en la base que la ronda solo modifica: slug_preexisting', async (track, file, files) => {
    w = await world({ issues: [todo(3, 'Algo', `T.\n\nai-hub:track=${track}\n`)] });
    // La base del proyecto ya tiene ese slug (con todos sus artefactos).
    const dir = path.dirname(path.join(w.h.root, file));
    fsSync.mkdirSync(dir, { recursive: true });
    for (const name of ['spec.md', 'plan.md', 'tasks.md', 'assessment.md', 'decision.md']) {
      fsSync.writeFileSync(path.join(dir, name), '# base\n');
    }
    git(w.h.root, 'add', '-A');
    git(w.h.root, 'commit', '-q', '-m', 'slug previo');
    await granted(3);
    w.turns.push({ files, state: track === 'bug' ? 'VALID' : track === 'assessment' ? 'GO' : 'DONE' });
    await w.dispatch();
    const outcome = await w.dispatch();
    expect(outcome.message).toContain('slug_preexisting');
    expect(outcome.message).toContain('clase specification');
  });

  it('proposal reanudable: caída tras guardar el paso y antes de crear la decisión', async () => {
    w = await world({ issues: [todo(5, 'Algo', 'T.\n\nai-hub:track=bug\n')] });
    await granted(5);
    w.turns.push({ files: { '.specify/bugs/nope/assessment.md': '#\n' }, state: 'INVALID' });
    await w.dispatch();
    expect((await w.dispatch()).message).toMatch(/INVALID: se propone cerrar/);
    // La decisión se pierde (como si el proceso hubiera caído antes de registrarla).
    await fs.rm(path.join(w.h.root, CONTROL_DIR, 'decisions.jsonl'), { force: true });
    expect(await w.entry(5)).toMatchObject({ step: 'proposal' });
    expect((await w.dispatch()).message).toMatch(/INVALID: se propone cerrar/);
    const closings = [...(await readDecisions(w.h.root)).values()].filter((item) => item.kind === 'closing');
    expect(closings).toHaveLength(1);
    expect((await w.dispatch()).message).toBeNull();
  });
});

describe('11.7 — limpieza de task files y espacios en los caminos terminales', () => {
  it('concesión revocada con el lease vencido: bloqueo y task file borrado', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await w.dispatch({ runLaunch: false });
    const entry = await w.entry(3);
    expect(entry.runState).toBe('launching');
    const { revokeGrant } = await import('../src/control/grants.js');
    await revokeGrant(w.h.root, entry.requestId!, w.now);
    // Con el lease vigente y el hijo vivo, el archivo no se toca.
    w.alive = true;
    expect((await w.dispatch()).message).toBeNull();
    expect(fsSync.existsSync(entry.taskPath!)).toBe(true);
    w.now = new Date(w.now.getTime() + 24 * 3_600_000);
    w.alive = false;
    expect((await w.dispatch()).message).toContain('grant_revoked');
    expect(fsSync.existsSync(entry.taskPath!)).toBe(false);
  });

  it('workspace_diverged: bloqueo y espacio aislado borrado', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    w.turns.push({ files: SPEC(3), state: 'DONE' });
    await w.dispatch();
    const item = Object.values(await w.index()).find((record) => record.workspace !== undefined)!;
    w.overrides.git = { ...(await import('../src/control/dispatch-engine.js')).hostGit, fastForward: () => 'diverged' };
    expect((await w.dispatch()).message).toContain('workspace_diverged');
    expect(fsSync.existsSync(item.workspace!)).toBe(false);
  });

  it('rechazo de la petición: el task file se borra', async () => {
    w = await world({ issues: [todo(3)] });
    await w.dispatch();
    await w.dispatch();
    const taskPath = (await w.entry(3)).taskPath!;
    expect(fsSync.existsSync(taskPath)).toBe(true);
    expect((await w.reply('rechazar', '3', 'no ahora')).code).toBe(0);
    expect((await w.dispatch()).message).toContain('request_rejected');
    expect(fsSync.existsSync(taskPath)).toBe(false);
  });
});

describe('11.8 — tracker que falla a mitad de una acción y notas suplantadas', () => {
  it('fallo del tracker al publicar la nota del reclamo: un aviso, sin excepción, y la acción se reanuda', async () => {
    w = await world({ issues: [todo(3)] });
    const original = w.gitlab.fetch;
    let failing = true;
    w.gitlab.fetch = async (url, init) =>
      failing && init.method === 'POST' && /\/notes$/.test(new URL(url).pathname) ? { status: 503, json: async () => ({ message: 'caído' }), headers: { get: () => null } } : original(url, init);
    const first = await w.dispatch();
    expect(first.code).toBe(0);
    expect(first.message).toContain('el tracker falló a mitad de una acción');
    // Mientras sigue fallando, silencio: ni un aviso por invocación ni una excepción.
    expect((await w.dispatch()).message).toBeNull();
    expect((await w.dispatch()).message).toBeNull();
    expect(label(3)).toEqual(['ai::in-spec']);
    failing = false;
    // La reanudación termina el reclamo sin repetir la etiqueta y limpia el aviso en silencio.
    expect((await w.dispatch()).message).toBeNull();
    expect(writes(w.gitlab.requests).filter((request) => request.method === 'PUT')).toHaveLength(1);
    expect(w.gitlab.issues.get(3)!.notes.filter((note) => note.authorId === BOT_ID && note.body.includes('ai-hub:dispatch=3'))).toHaveLength(1);
    expect((await w.dispatch()).message).toMatch(/petición de ejecución/);
  });

  it('una nota humana con el marcador del reclamo no suplanta la nota del bot', async () => {
    const issue = todo(3);
    issue.notes.push({ id: 10, body: 'falso <!-- ai-hub:dispatch=3 -->', authorId: 1001 });
    w = await world({ issues: [issue] });
    await w.dispatch();
    expect(w.gitlab.issues.get(3)!.notes.filter((note) => note.authorId === BOT_ID && note.body.includes('ai-hub:dispatch=3'))).toHaveLength(1);
  });

  it('una nota humana con el marcador de la decisión no suprime la nota del bot al aplicar', async () => {
    w = await world({ issues: [todo(3)] });
    const branch = await toSpec(3);
    await w.poll();
    const decision = [...(await readDecisions(w.h.root)).values()].find((item) => item.kind === 'spec-approval')!;
    humanNote(w, 3, `<!-- ai-hub:decision=${decision.id} -->`);
    const seal = await featureSealAtRef(w.h.root, branch, 'specs/001-export');
    expect((await w.reply('aprobar', '3', seal.slice(0, 10))).code).toBe(0);
    const own = w.gitlab.issues.get(3)!.notes.filter((note) => note.authorId === BOT_ID && note.body.includes(`ai-hub:decision=${decision.id}`));
    expect(own).toHaveLength(1);
  });
});

describe('11.3 — alcance con git real: renombrados, borrados, cambios de modo, espacios y UTF-8', () => {
  let repo: string;

  afterEach(async () => {
    if (repo) {
      await fs.rm(repo, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  async function scenario(files: Record<string, string>, change: (dir: string) => void): Promise<{ paths: string[]; base: string; dir: string }> {
    repo = await fs.mkdtemp(path.join((await import('node:os')).tmpdir(), 'ai-hub-scope-'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'scope@example.test');
    git(repo, 'config', 'user.name', 'scope');
    git(repo, 'config', 'core.quotePath', 'true');
    for (const [file, text] of Object.entries(files)) {
      fsSync.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fsSync.writeFileSync(path.join(repo, file), text);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
    const base = git(repo, 'rev-parse', 'HEAD').trim();
    change(repo);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'run');
    const { hostGit } = await import('../src/control/dispatch-engine.js');
    return { paths: hostGit.changedPaths(repo, base)!, base, dir: repo };
  }

  function move(dir: string, from: string, to: string): void {
    fsSync.mkdirSync(path.dirname(path.join(dir, to)), { recursive: true });
    git(dir, 'mv', from, to);
  }

  const effects = async (template: 'feature-implementation.md' | 'bug-fix.md') => (await import('../src/control/dispatch-effects.js')).TEMPLATE_EFFECTS[template];
  const violations = async (paths: string[], template: 'feature-implementation.md' | 'bug-fix.md') =>
    (await import('../src/control/dispatch-effects.js')).scopeViolations(paths, await effects(template));

  it('git mv de specs/001/spec.md a una ruta permitida en feature-implementation: el origen denegado se ve', async () => {
    const { paths } = await scenario({ 'specs/001-x/spec.md': '# Spec\n', 'src/a.ts': 'a\n' }, (dir) => move(dir, 'specs/001-x/spec.md', 'docs/spec.md'));
    expect(paths).toEqual(expect.arrayContaining(['specs/001-x/spec.md', 'docs/spec.md']));
    expect(await violations(paths, 'feature-implementation.md')).toContain('specs/001-x/spec.md');
  });

  it('bug-fix: renombrar cualquier archivo bajo specs/ es una violación', async () => {
    const { paths } = await scenario({ 'specs/001-x/tasks.md': '- [ ] T\n' }, (dir) => move(dir, 'specs/001-x/tasks.md', 'notes/tasks.md'));
    expect(await violations(paths, 'bug-fix.md')).toContain('specs/001-x/tasks.md');
  });

  it('borrar un archivo denegado es una violación', async () => {
    const { paths } = await scenario({ 'specs/001-x/plan.md': '# Plan\n' }, (dir) => git(dir, 'rm', '-q', 'specs/001-x/plan.md'));
    expect(paths).toEqual(['specs/001-x/plan.md']);
    expect(await violations(paths, 'feature-implementation.md')).toEqual(['specs/001-x/plan.md']);
  });

  it('cambiar solo el modo de un archivo denegado es una violación', async () => {
    const { paths } = await scenario({ '.specify/memory/constitution.md': '# C\n' }, (dir) => git(dir, 'update-index', '--chmod=+x', '.specify/memory/constitution.md'));
    expect(paths).toEqual(['.specify/memory/constitution.md']);
    expect(await violations(paths, 'bug-fix.md')).toEqual(['.specify/memory/constitution.md']);
  });

  it('rutas con espacios, apóstrofos y UTF-8 llegan literales (sin citar) y el deny gana al write', async () => {
    const { paths } = await scenario({ 'specs/001 año/spec.md': '# S\n', 'src/ok.ts': 'x\n' }, (dir) => {
      move(dir, 'specs/001 año/spec.md', "src/qué 'raro'.md");
      fsSync.writeFileSync(path.join(dir, 'src', 'ñandú café.ts'), 'y\n');
    });
    expect(paths).toEqual(expect.arrayContaining(['specs/001 año/spec.md', "src/qué 'raro'.md", 'src/ñandú café.ts']));
    expect(await violations(paths, 'feature-implementation.md')).toEqual(['specs/001 año/spec.md']);
    expect(await violations(['src/ñandú café.ts'], 'feature-implementation.md')).toEqual([]);
  });

  it('uncommitted y tree también separan por NUL', async () => {
    const { dir } = await scenario({ 'a b/ü.md': '1\n' }, (d) => fsSync.writeFileSync(path.join(d, 'a b', 'ü.md'), '2\n'));
    const { hostGit } = await import('../src/control/dispatch-engine.js');
    fsSync.writeFileSync(path.join(dir, 'nuevo ñ.txt'), 'z\n');
    expect(hostGit.uncommitted(dir)).toEqual(['nuevo ñ.txt']);
    expect(hostGit.tree(dir, 'HEAD')).toEqual(['a b/ü.md']);
    expect(hostGit.changedPaths(dir, 'no-existe')).toBeNull();
  });
});

describe('8.3 — registro de despacho corrupto: tick, decide y poll lo nombran', () => {
  it('tick y decide salen 1 nombrando dispatch_registry; poll avisa una sola vez y olvida al repararse', async () => {
    w = await world({ issues: [todo(3)] });
    await w.dispatch();
    const file = path.join(w.h.root, '.ai-hub', 'runs', 'control', 'state', 'dispatch.json');
    const good = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, '{ roto');
    w.h.use(w.gitlab, w.now);
    const tick = await w.h.cli(['control', 'tick', '--dry-run', '--online']);
    expect(tick.code, tick.out + tick.err).toBe(1);
    expect(tick.err).toContain('dispatch_registry');
    const json = await w.h.cli(['control', 'tick', '--dry-run', '--online', '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out).registryProblem).toBeDefined();
    const decide = await w.h.cli(['control', 'decide', '--online']);
    expect(decide.code, decide.out + decide.err).toBe(1);
    expect(decide.err).toContain('dispatch_registry');
    const first = await w.h.cli(['control', 'poll']);
    expect(first.out + first.err).toContain('dispatch_registry');
    const second = await w.h.cli(['control', 'poll']);
    expect(second.out + second.err).not.toContain('dispatch_registry');
    await fs.writeFile(file, good);
    const fixed = await w.h.cli(['control', 'tick', '--dry-run', '--online']);
    expect(fixed.code, fixed.out + fixed.err).toBe(0);
    // Tras repararse, una nueva corrupción vuelve a avisar.
    await w.h.cli(['control', 'poll']);
    await fs.writeFile(file, '[]x');
    expect((await w.h.cli(['control', 'poll'])).out).toContain('dispatch_registry');
    // El despachador también se detiene con el motivo.
    expect((await w.dispatch()).message).toContain('dispatch_registry');
  });
});

describe('8.1 / 8.4 — las plantillas nombran el archivo de preguntas y piden slugs nuevos', () => {
  it('feature, triage y assessment piden questions.md confirmado; feature, bug y assessment piden un slug nuevo', async () => {
    const dir = path.resolve(__dirname, '..', 'engine', 'templates', 'dispatch');
    for (const name of ['feature-authoring.md', 'triage-authoring.md', 'assessment.md']) {
      const text = await fs.readFile(path.join(dir, name), 'utf8');
      expect(text, name).toContain('.ai-hub/work/issue-__AI_HUB_ISSUE__/questions.md');
      expect(text, name).toContain('NEEDS_CLARIFICATION');
    }
    expect(await fs.readFile(path.join(dir, 'feature-authoring.md'), 'utf8')).toContain('nueva (que no existiera antes de esta issue)');
    expect(await fs.readFile(path.join(dir, 'bug-assess.md'), 'utf8')).toContain('nuevo (un slug que no existiera antes de esta issue)');
    expect(await fs.readFile(path.join(dir, 'assessment.md'), 'utf8')).toContain('nuevo con el artefacto de cada etapa, hasta `decision.md`');
  });
});
