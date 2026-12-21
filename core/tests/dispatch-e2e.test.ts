import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { readDecisions } from '../src/control/ledger.js';
import { readRequests } from '../src/control/requests.js';
import { featureSealAtRef } from '../src/speckit/seal.js';
import { writes } from './control-fake.js';
import { BOT_ID, humanNote, requestPrefix, world, type World } from './dispatch-world.js';

/**
 * issue-driven-orchestration 10.1 y 10.2: el recorrido completo con dobles. Una feature necesita tres respuestas
 * humanas (ejecución de autoría, spec, ejecución de implementación) más el merge; una constitution, una respuesta más
 * el merge. Ninguna etiqueta de puerta la mueve el despachador ni un agente.
 */

let w: World;

afterEach(async () => {
  await w?.dispose();
});

const SPEC = {
  '.ai-hub/work/issue-42/triage.md': 'track: feature\n\nLa issue pide una función nueva.\n',
  'specs/001-export/spec.md': '# Export\n',
  'specs/001-export/plan.md': '# Plan\n',
  'specs/001-export/tasks.md': '- [ ] T001 Export\n',
};

function todo(iid: number, title: string, description = 'Exportar los datos a CSV.') {
  return { iid, title, labels: ['ai::todo'], description, notes: [], createdAt: '2026-11-05T10:00:00Z' };
}

describe('10.1 — feature: tres respuestas humanas más el merge', () => {
  it('reclamo → autoría → spec → implementación → entrega → done, sin escrituras de puerta', async () => {
    w = await world({ issues: [todo(42, 'Export CSV')] });
    const labels = () => w.gitlab.issues.get(42)!.labels;

    // Reclamo: todo → in-spec con nota; la descripción no cambia.
    expect((await w.dispatch()).message).toBeNull();
    expect(labels()).toEqual(['ai::in-spec']);
    expect(w.gitlab.issues.get(42)!.description).toBe('Exportar los datos a CSV.');
    expect(w.gitlab.issues.get(42)!.notes.some((note) => note.body.includes('ai-hub:dispatch=42'))).toBe(true);

    // Petición de autoría (triage): un mensaje con el hash; nada arranca sin aprobación.
    const ask = await w.dispatch();
    expect(ask.message).toMatch(/petición de ejecución · etapa authoring \(triage-authoring\.md\) · ronda 1/);
    expect(w.launched).toEqual([]);
    expect((await w.dispatch()).message).toBeNull();

    // Respuesta humana 1: aprobar la ejecución de autoría.
    const first = await w.reply('aprobar', '42', await requestPrefix(w.h.root, 42));
    expect(first.code, first.out + first.err).toBe(0);
    expect(labels()).toEqual(['ai::in-spec']);
    w.turns.push({ files: SPEC, state: 'DONE', artifact: 'specs/001-export/spec.md' });
    await w.dispatch();
    expect(w.launched).toHaveLength(1);
    expect(w.launched[0]).toEqual(expect.arrayContaining(['orchestrate', 'run', '--task-file-consume']));
    // El task file lleva la evidencia delimitada y sin instrucciones del texto de la issue.
    expect(w.tasks[0]).toContain('UNTRUSTED-');
    expect(w.tasks[0]).toContain('Export CSV');

    // Evaluación: cierre aceptado de la ronda 1, pista feature, paso spec.
    await w.dispatch();
    const afterAuthoring = await w.entry(42);
    expect(afterAuthoring).toMatchObject({ step: 'spec', track: 'feature', feature: '001-export', runState: 'ended' });
    expect(afterAuthoring.closings['1']).toMatchObject({ state: 'DONE', accepted: true });
    expect(labels()).toEqual(['ai::in-spec']);

    // Respuesta humana 2: la spec, con el sello de la rama.
    await w.poll();
    const seal = await featureSealAtRef(w.h.root, afterAuthoring.branch!, 'specs/001-export');
    const specDecision = [...(await readDecisions(w.h.root)).values()].find((item) => item.kind === 'spec-approval');
    expect(specDecision).toMatchObject({ hash: seal, round: 1 });
    const second = await w.reply('aprobar', '42', seal.slice(0, 10));
    expect(second.code, second.out + second.err).toBe(0);
    expect(labels()).toEqual(['ai::spec-ready']);
    await w.poll();
    expect(labels()).toEqual(['ai::in-dev']);

    // Petición de implementación ligada al sello aprobado.
    const impl = await w.dispatch();
    expect(impl.message).toMatch(/etapa implementation \(feature-implementation\.md\) · ronda 2/);
    const pending = Object.values(await readRequests(w.h.root)).find((item) => item.status === 'pending');
    expect(pending?.seal).toBe(seal);

    // Respuesta humana 3: aprobar la ejecución de implementación.
    expect((await w.reply('aprobar', '42', await requestPrefix(w.h.root, 42))).code).toBe(0);
    w.turns.push({ files: { 'src/export.ts': 'export const csv = 1;\n' }, state: 'CONVERGED', artifact: 'specs/001-export/tasks.md' });
    await w.dispatch();
    await w.dispatch();
    expect(await w.entry(42)).toMatchObject({ step: 'deliver' });
    expect(labels()).toEqual(['ai::in-dev']);

    // Entrega: proceso aparte, push sin forzar, draft y in-review con nota.
    await w.dispatch();
    expect(w.pushes).toEqual([afterAuthoring.branch]);
    const mr = [...w.gitlab.mergeRequests.values()][0];
    expect(mr).toMatchObject({ source_branch: afterAuthoring.branch });
    expect(String(mr.title)).toMatch(/^(Draft|\[Draft\])/i);
    expect(labels()).toEqual(['ai::in-review']);

    // Sin merge, nada; con evidencia de merge, done.
    expect((await w.dispatch()).message).toBeNull();
    expect(labels()).toEqual(['ai::in-review']);
    mr.state = 'merged';
    mr.merge_commit_sha = 'abc123';
    await w.dispatch();
    expect(labels()).toEqual(['ai::done']);

    // Ninguna escritura de etiqueta de puerta por el despachador: spec-ready e in-dev solo los escribió apply.
    const labelWrites = writes(w.gitlab.requests).filter((request) => request.method === 'PUT').map((request) => request.body?.add_labels);
    expect(labelWrites).toEqual(['ai::in-spec', 'ai::spec-ready', 'ai::in-dev', 'ai::in-review', 'ai::done']);
    // Ningún token en los task files ni en el registro.
    const registry = await fs.readFile(`${w.h.root}/.ai-hub/runs/control/state/dispatch.json`, 'utf8');
    expect(registry).not.toContain('AIHUB_CONTROL_SENTINEL');
    expect(registry).not.toContain('Exportar los datos');
  });
});

describe('10.2 — constitution: una respuesta humana más el merge', () => {
  it('#1688 adoptada con ai-hub:track=constitution: sin spec, entrega e in-review; done con merge', async () => {
    const old = { ...todo(1688, 'Constitución del proyecto', 'Definir la constitución.\n\nai-hub:track=constitution\n'), createdAt: '2026-10-01T10:00:00Z' };
    w = await world({ issues: [old] });
    // Anterior a since: no se reclama hasta adoptarla.
    await w.dispatch();
    expect(w.gitlab.issues.get(1688)!.labels).toEqual(['ai::todo']);
    w.h.use(w.gitlab, w.now);
    expect((await w.h.cli(['control', 'dispatch', '--adopt', '1688'])).code).toBe(0);
    await w.dispatch();
    expect(w.gitlab.issues.get(1688)!.labels).toEqual(['ai::in-spec']);
    expect(await w.entry(1688)).toMatchObject({ template: 'constitution-authoring.md', step: 'request' });
    expect((await w.dispatch()).message).toMatch(/constitution-authoring\.md/);
    expect((await w.reply('aprobar', '1688', await requestPrefix(w.h.root, 1688))).code).toBe(0);
    w.turns.push({ files: { '.specify/memory/constitution.md': '# Constitución\n' }, state: 'DONE', artifact: '.specify/memory/constitution.md' });
    await w.dispatch();
    await w.dispatch();
    expect(await w.entry(1688)).toMatchObject({ track: 'constitution', step: 'deliver' });
    await w.dispatch();
    expect(w.gitlab.issues.get(1688)!.labels).toEqual(['ai::in-review']);
    // Ninguna spec-approval para una constitution.
    await w.poll();
    expect([...(await readDecisions(w.h.root)).values()].filter((item) => item.kind === 'spec-approval')).toEqual([]);
    const mr = [...w.gitlab.mergeRequests.values()][0];
    mr.state = 'merged';
    await w.dispatch();
    expect(w.gitlab.issues.get(1688)!.labels).toEqual(['ai::done']);
  });
});

describe('aclaración y rechazo (D14, D20)', () => {
  it('NEEDS_CLARIFICATION: nota de aclaración; una nota humana abre la ronda 2 con nueva petición', async () => {
    w = await world({ issues: [todo(7, 'Algo ambiguo')] });
    await w.dispatch();
    await w.dispatch();
    await w.reply('aprobar', '7', await requestPrefix(w.h.root, 7));
    w.turns.push({ files: { '.ai-hub/work/issue-7/questions.md': '¿Qué formato?\n' }, state: 'NEEDS_CLARIFICATION', reason: 'formato' });
    await w.dispatch();
    const clarify = await w.dispatch();
    expect(clarify.message).toMatch(/necesita aclaración \(ronda 1\)/);
    expect(w.gitlab.issues.get(7)!.notes.some((note) => note.body.includes('ai-hub:clarify=1'))).toBe(true);
    // Sin respuesta humana no pasa nada; una nota del bot no cuenta.
    expect((await w.dispatch()).message).toBeNull();
    w.gitlab.issues.get(7)!.notes.push({ id: 9999, body: 'nota del bot', authorId: BOT_ID });
    expect((await w.dispatch()).message).toBeNull();
    humanNote(w, 7, 'CSV con comas.');
    const next = await w.dispatch();
    expect(next.message).toMatch(/ronda 2/);
    expect((await w.entry(7)).round).toBe(2);
  });

  it('Rejected request: la respuesta no escribe etiqueta; la siguiente invocación bloquea con request_rejected una vez', async () => {
    w = await world({ issues: [todo(8, 'Rechazada')] });
    await w.dispatch();
    await w.dispatch();
    const rejected = await w.reply('rechazar', '8', 'no', 'ahora');
    expect(rejected.code, rejected.out + rejected.err).toBe(0);
    expect(w.gitlab.issues.get(8)!.labels).toEqual(['ai::in-spec']);
    const blocked = await w.dispatch();
    expect(blocked.message).toMatch(/bloqueada \(clase policy, request_rejected\)/);
    expect(w.gitlab.issues.get(8)!.labels).toEqual(['ai::blocked']);
    expect((await w.dispatch()).message).toBeNull();
    // Un cambio humano de etiqueta reinicia: nueva ronda y nueva petición.
    w.gitlab.issues.get(8)!.labels = ['ai::in-spec'];
    const again = await w.dispatch();
    expect(again.message).toMatch(/ronda 2/);
  });
});

describe('6.6 — implementación NEEDS_WORK: otra ronda con su aprobación, y converge_rounds al límite', () => {
  it('NEEDS_WORK pide una ronda nueva; al alcanzar maxRounds bloquea con converge_rounds y nota', async () => {
    w = await world({ issues: [todo(42, 'Export CSV')], maxRounds: 2 });
    const labels = () => w.gitlab.issues.get(42)!.labels;
    await w.dispatch();
    await w.dispatch();
    expect((await w.reply('aprobar', '42', await requestPrefix(w.h.root, 42))).code).toBe(0);
    w.turns.push({ files: SPEC, state: 'DONE', artifact: 'specs/001-export/spec.md' });
    await w.dispatch();
    await w.dispatch();
    const branch = (await w.entry(42)).branch!;
    await w.poll();
    const seal = await featureSealAtRef(w.h.root, branch, 'specs/001-export');
    expect((await w.reply('aprobar', '42', seal.slice(0, 10))).code).toBe(0);
    await w.poll();
    expect(labels()).toEqual(['ai::in-dev']);

    // Ronda 2 de implementación: NEEDS_WORK → petición de la ronda 3, sin etiqueta nueva.
    expect((await w.dispatch()).message).toMatch(/ronda 2/);
    expect((await w.reply('aprobar', '42', await requestPrefix(w.h.root, 42))).code).toBe(0);
    w.turns.push({ files: { 'src/export.ts': 'export const csv = 0;\n' }, state: 'NEEDS_WORK', artifact: 'specs/001-export/tasks.md' });
    await w.dispatch();
    await w.dispatch();
    expect(await w.entry(42)).toMatchObject({ step: 'request', round: 3, template: 'feature-implementation.md' });
    expect(labels()).toEqual(['ai::in-dev']);
    const again = await w.dispatch();
    expect(again.message).toMatch(/etapa implementation \(feature-implementation\.md\) · ronda 3/);

    // Ronda 3: otro NEEDS_WORK alcanza maxRounds (2) → ai::blocked con converge_rounds; ninguna ronda más.
    expect((await w.reply('aprobar', '42', await requestPrefix(w.h.root, 42))).code).toBe(0);
    w.turns.push({ files: { 'src/export.ts': 'export const csv = 2;\n' }, state: 'NEEDS_WORK', artifact: 'specs/001-export/tasks.md' });
    await w.dispatch();
    await w.dispatch();
    expect(labels()).toEqual(['ai::blocked']);
    expect(await w.entry(42)).toMatchObject({ step: 'blocked', lastReason: 'converge_rounds' });
    const note = w.gitlab.issues.get(42)!.notes.find((item) => item.body.includes('converge_rounds'));
    expect(note?.body).toMatch(/tests/);
    expect((await w.dispatch()).message).toBeNull();
    expect(Object.values(await readRequests(w.h.root)).filter((item) => item.status === 'pending')).toEqual([]);
  });
});
