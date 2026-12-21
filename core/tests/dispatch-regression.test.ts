import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { claimable, questionsPath, type DispatchTracker } from '../src/control/dispatch-engine.js';
import { newEntry, readRegistry, updateRegistry, type DispatchEntry } from '../src/control/dispatch-registry.js';
import { validateTrack } from '../src/control/dispatch-track.js';
import { verifyGrantForRun } from '../src/control/grants.js';
import { CONTROL_DIR, readDecisions } from '../src/control/ledger.js';
import { readRequests, setRequestStatus, submitRequest } from '../src/control/requests.js';
import { FEATURE_MARKER } from '../src/control/tick.js';
import { trackerFromHarness } from '../src/control/tracker.js';
import { setOrchestrateDeps } from '../src/cli/orchestrate.js';
import { readRunEvents } from '../src/harness/runs.js';
import { updateState } from '../src/harness/state-store.js';
import { loadManifestContext } from '../src/manifest/manifest.js';
import { recordLaunchRefusal } from '../src/runner/orchestrate.js';
import { featureSealAtRef } from '../src/speckit/seal.js';
import { writes } from './control-fake.js';
import { APPROVER, NOW, harness, type Harness } from './control-harness.js';
import { BOT_ID, discovery, git, requestPrefix, world, type World } from './dispatch-world.js';

/**
 * Endurecimiento tras la segunda revisión subatómica (issue-driven-orchestration, grupo 12): entrega idempotente ante
 * caídas, el bypass de `orchestrate run` sin `--task-file-consume`, el sello en ambos sentidos, el reclamo bloqueado
 * que se reanuda, la proyección canónica del espacio aislado y los fallos de `afterRegistered`, el espacio borrado en
 * todo camino terminal, el destino del contexto del harness elegido, el task file verificado por hash, el reintento de
 * la aprobación de una spec y la barrera de apply, el registro validado campo a campo, la base de la entrega, la
 * lectura fresca de la issue y el formato del slug. Cada prueba falla con el código anterior al grupo 12.
 */

let w: World | undefined;
let h: Harness | undefined;

afterEach(async () => {
  setOrchestrateDeps({});
  await w?.dispose();
  await h?.dispose();
  w = undefined;
  h = undefined;
});

function todo(iid: number, title = `Issue ${iid}`, description = 'Descripción de la issue.') {
  return { iid, title, labels: ['ai::todo'], description, notes: [] as Array<{ id: number; body: string; authorId: number }>, createdAt: '2026-11-05T10:00:00Z' };
}

const W = (): World => w as World;
const label = (iid: number) => W().gitlab.issues.get(iid)!.labels;
const setLabel = (iid: number, value: string) => {
  W().gitlab.issues.get(iid)!.labels = [value];
};
const notes = (iid: number) => W().gitlab.issues.get(iid)!.notes;
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

const SPEC = (iid: number, slug = '001-export') => ({
  [`.ai-hub/work/issue-${iid}/triage.md`]: 'track: feature\n',
  [`specs/${slug}/spec.md`]: '# Spec\n',
  [`specs/${slug}/plan.md`]: '# Plan\n',
  [`specs/${slug}/tasks.md`]: '- [ ] T001\n',
});

async function granted(iid: number): Promise<void> {
  await W().dispatch();
  await W().dispatch();
  const reply = await W().reply('aprobar', String(iid), await requestPrefix(W().h.root, iid));
  expect(reply.code, reply.out + reply.err).toBe(0);
}

async function toSpec(iid: number): Promise<string> {
  await granted(iid);
  W().turns.push({ files: SPEC(iid), state: 'DONE' });
  await W().dispatch();
  await W().dispatch();
  const entry = await W().entry(iid);
  expect(entry).toMatchObject({ step: 'spec', feature: '001-export' });
  return entry.branch!;
}

async function toDeliver(iid: number): Promise<void> {
  await granted(iid);
  W().turns.push({ files: { '.specify/memory/constitution.md': '# Principios\n' }, state: 'DONE' });
  await W().dispatch();
  await W().dispatch();
  expect(await W().entry(iid)).toMatchObject({ step: 'deliver' });
}

const CONSTITUTION = () => todo(3, 'Constitución', 'X.\n\nai-hub:track=constitution\n');

/** Tracker cuyo tablero se lee una vez y después cambia (carrera entre el tablero y la acción). */
async function staleBoard(mutate: () => void): Promise<void> {
  const manifest = (await loadManifestContext(W().h.root)).manifest;
  const real = await trackerFromHarness(W().h.root, manifest, W().gitlab.fetch);
  let armed = true;
  const tracker: DispatchTracker = {
    kind: real.kind,
    baseUrl: real.baseUrl,
    projectPath: real.projectPath,
    currentUserId: () => real.currentUserId(),
    labelledIssues: async () => {
      const board = await real.labelledIssues();
      if (armed) {
        armed = false;
        mutate();
      }
      return board;
    },
    issue: (iid) => real.issue(iid),
    issueNotes: (iid) => real.issueNotes(iid),
    moveLabel: (iid, add, remove) => real.moveLabel(iid, add, remove),
    postIssueNote: (iid, body) => real.postIssueNote(iid, body),
    mergeEvidence: (iid) => real.mergeEvidence(iid),
  };
  W().overrides.tracker = tracker;
}

describe('12.1 — la transición de entrega es idempotente ante caídas', () => {
  it.each(['delivered', 'review_written', 'review_saved'] as const)('caída en %s: el reintento termina en review sin bloqueo, sin push ni draft duplicados', async (point) => {
    w = await world({ issues: [CONSTITUTION()] });
    await toDeliver(3);
    W().overrides.checkpoint = (at) => {
      if (at === point) {
        throw new Error(`caída simulada en ${at}`);
      }
    };
    await expect(W().dispatch()).rejects.toThrow(`caída simulada en ${point}`);
    W().overrides.checkpoint = undefined;
    await W().dispatch();
    await W().dispatch();
    const entry = await W().entry(3);
    expect(entry.step).toBe('review');
    expect(entry.lastReason).not.toBe('label_changed');
    expect(label(3)).toEqual(['ai::in-review']);
    const own = notes(3).filter((note) => note.authorId === BOT_ID && note.body.includes(`ai-hub:dispatch-review=3:${entry.round}`));
    expect(own).toHaveLength(1);
    expect(notes(3).some((note) => note.body.includes('despacho bloqueado'))).toBe(false);
    expect(W().pushes).toHaveLength(1);
    expect(W().gitlab.mergeRequests.size).toBe(1);
    expect(entry.changeRequest).toBe([...W().gitlab.mergeRequests.keys()][0]);
  });

  it('con el draft ya registrado, un cambio humano real de etiqueta sigue ganando: bloqueo sin efectos', async () => {
    w = await world({ issues: [CONSTITUTION()] });
    await toDeliver(3);
    W().overrides.checkpoint = (at) => {
      if (at === 'delivered') {
        throw new Error('caída');
      }
    };
    await expect(W().dispatch()).rejects.toThrow('caída');
    W().overrides.checkpoint = undefined;
    setLabel(3, 'ai::done');
    const labelWrites = writes(W().gitlab.requests).length;
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'label_changed' });
    expect(label(3)).toEqual(['ai::done']);
    expect(writes(W().gitlab.requests)).toHaveLength(labelWrites);
    expect(W().pushes).toHaveLength(1);
  });
});

describe('12.3 — orchestrate run sin --task-file-consume y el sello en ambos sentidos', () => {
  it('una concesión despachada sin --task-file-consume se rechaza sin consumir ni lanzar; con la bandera se ejecuta', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await W().dispatch({ runLaunch: false });
    const argv = W().launched.at(-1)!;
    const entry = await W().entry(3);
    W().launched.push(argv.filter((item) => item !== '--task-file-consume'));
    let started = 0;
    const bypass = await W().runLast({
      launch: async () => {
        started += 1;
        return { phase: 'completed', ok: true, output: '' };
      },
    });
    expect(bypass.code).not.toBe(0);
    expect(bypass.err).toContain('task_file_consume_required');
    expect(started).toBe(0);
    expect((await readRequests(W().h.root))[entry.requestId!].status).toBe('approved');
    expect(fsSync.existsSync(entry.taskPath!)).toBe(true);
    W().launched.push(argv);
    W().turns.push({ files: SPEC(3), state: 'DONE' });
    const ok = await W().runLast();
    expect(ok.code, ok.out + ok.err).toBe(0);
    expect((await readRequests(W().h.root))[entry.requestId!].status).toBe('consumed');
  });

  it('grant.seal nulo con claim.seal no nulo, y grant.seal no nulo con claim.seal nulo: grant_seal', async () => {
    h = await harness();
    await h.consumer();
    const project = (await loadManifestContext(h.root)).manifest.project.id;
    const later = new Date(NOW.getTime() + 3_600_000).toISOString();
    const base = { project, iid: 9, summary: 'x', worktree: '.', effects: ['read:workspace'], base: 'HEAD', limits: { maxMinutes: 5 }, expiresAt: later };
    const unsealed = await submitRequest(h.root, { ...base, seal: null }, NOW);
    const sealed = await submitRequest(h.root, { ...base, summary: 'y', seal: 'a'.repeat(64) }, NOW);
    await setRequestStatus(h.root, unsealed.id, 'approved', APPROVER, NOW);
    await setRequestStatus(h.root, sealed.id, 'approved', APPROVER, NOW);
    const claim = { iid: 9, project, worktree: '.', effects: [], approvers: [APPROVER], now: NOW };
    expect(await verifyGrantForRun(h.root, { ...claim, grantId: unsealed.id, seal: 'b'.repeat(64) })).toMatchObject({ ok: false, reason: 'grant_seal' });
    expect(await verifyGrantForRun(h.root, { ...claim, grantId: sealed.id, seal: null })).toMatchObject({ ok: false, reason: 'grant_seal' });
    expect(await verifyGrantForRun(h.root, { ...claim, grantId: unsealed.id, seal: null })).toMatchObject({ ok: true });
    expect(await verifyGrantForRun(h.root, { ...claim, grantId: sealed.id, seal: 'a'.repeat(64) })).toMatchObject({ ok: true });
  });
});

describe('12.4 — un reclamo bloqueado se reanuda por el reclamo, sin bucle reconcile_required', () => {
  it('branch_foreign: bloquea con el motivo real; tras mover la etiqueta sin arreglar, vuelve a bloquear con el mismo motivo; arreglado, reclama', async () => {
    w = await world({ issues: [todo(3, 'Export')] });
    git(W().h.root, 'branch', 'ai/3-export');
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'branch_foreign' });
    expect(label(3)).toEqual(['ai::blocked']);
    setLabel(3, 'ai::todo');
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'branch_foreign' });
    expect(await W().dispatch()).toMatchObject({ message: null });
    git(W().h.root, 'branch', '-D', 'ai/3-export');
    setLabel(3, 'ai::todo');
    await W().dispatch();
    const entry = await W().entry(3);
    expect(entry).toMatchObject({ step: 'request', claimStep: 4 });
    expect(entry.branch).toBe('ai/3-export');
    expect(label(3)).toEqual(['ai::in-spec']);
    expect((await W().dispatch()).message).toMatch(/petición de ejecución/);
    const all = [...notes(3).map((note) => note.body), (await W().entry(3)).lastReason ?? ''].join('\n');
    expect(all).not.toContain('reconcile_required');
  });

  it('base_unresolvable: bloquea; con la base corregida y la etiqueta movida, reclama y crea la asociación', async () => {
    w = await world({ issues: [todo(3, 'Export')], deliveryBase: 'no-existe' });
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'base_unresolvable' });
    const file = path.join(W().h.root, 'manifest.yaml');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('base: no-existe', 'base: main'));
    setLabel(3, 'ai::todo');
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'request', branch: 'ai/3-export' });
    expect(Object.values(await readRequests(W().h.root))).toEqual([]);
    expect((await W().dispatch()).message).toMatch(/petición de ejecución/);
  });

  it('projection_missing: tras mover la etiqueta, vuelve a proyectar y reclama antes de pedir', async () => {
    w = await world({ issues: [todo(3, 'Export')] });
    let calls = 0;
    W().overrides.project = async () => {
      calls += 1;
      return calls === 1 ? { ok: false, detail: 'sync falló' } : { ok: true, detail: 'proyectado' };
    };
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'projection_missing' });
    setLabel(3, 'ai::todo');
    await W().dispatch();
    expect(calls).toBe(2);
    expect(await W().entry(3)).toMatchObject({ step: 'request', claimStep: 4 });
    expect(label(3)).toEqual(['ai::in-spec']);
    expect(notes(3).some((note) => note.authorId === BOT_ID && note.body.includes('issue reclamada'))).toBe(true);
    expect(Object.values(await readRequests(W().h.root))).toEqual([]);
  });

  it('regresión: una petición rechazada sigue abriendo una ronda nueva al mover la etiqueta', async () => {
    w = await world({ issues: [todo(3)] });
    await W().dispatch();
    await W().dispatch();
    expect((await W().reply('rechazar', '3', 'no', 'así')).code).toBe(0);
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'request_rejected' });
    setLabel(3, 'ai::in-spec');
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'grant', round: 2, requestState: 'pending' });
  });
});

describe('12.5 — proyección canónica en el espacio aislado y fallos de afterRegistered', () => {
  async function lockFiles(worktree: string): Promise<string[]> {
    return Object.keys((JSON.parse(await fs.readFile(path.join(worktree, 'sync.lock.json'), 'utf8')) as { files: Record<string, unknown> }).files);
  }

  it('un archivo de la proyección versionado en la rama con otro contenido: el espacio usa el del worktree (canónico)', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    const entry = await W().entry(3);
    const worktree = path.join(W().h.root, entry.worktree!);
    const file = (await lockFiles(worktree)).find((item) => item.startsWith('.claude/'))!;
    expect(file).toBeDefined();
    const canonical = await fs.readFile(path.join(worktree, file), 'utf8');
    await fs.writeFile(path.join(worktree, file), 'VERSIONADO EN LA RAMA\n');
    git(worktree, 'add', '-f', '--', file);
    git(worktree, 'commit', '-q', '-m', 'proyección versionada');
    await fs.writeFile(path.join(worktree, file), canonical);
    await W().dispatch({ runLaunch: false });
    let seen: string | null = null;
    await W().runLast({
      launch: async ({ cwd, run }) => {
        seen = await fs.readFile(path.join(cwd, file), 'utf8');
        return { phase: 'completed', ok: true, output: `AI-HUB-STATUS: BLOCKED | artifact=- | run=${run} | reason=x` };
      },
    });
    expect(seen).toBe(canonical);
  });

  it('una fuente de la proyección ausente: no se lanza el harness, el espacio se borra, el run no queda running y el despachador bloquea', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    const entry = await W().entry(3);
    const worktree = path.join(W().h.root, entry.worktree!);
    const missing = (await lockFiles(worktree)).find((item) => item.startsWith('.opencode/') || item.startsWith('.cursor/') || item.startsWith('.pi/'))!;
    expect(missing).toBeDefined();
    await fs.rm(path.join(worktree, missing));
    await W().dispatch({ runLaunch: false });
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-ws-check-'));
    let started = 0;
    try {
      const result = await W().runLast({
        workspaceParent: parent,
        launch: async () => {
          started += 1;
          return { phase: 'completed', ok: true, output: '' };
        },
      });
      expect(result.code).not.toBe(0);
      expect(result.err).toContain('workspace_unprepared');
      expect(started).toBe(0);
      expect(await fs.readdir(parent)).toEqual([]);
      const index = Object.values(await W().index()).filter((item) => item.grant === entry.requestId && item.run !== '');
      expect(index.map((item) => item.state)).not.toContain('running');
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
    await W().dispatch({ runLaunch: false });
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'workspace_unprepared', taskPath: null });
  });

  it('prepareWorkspace falla (padre inexistente): no se lanza nada, el run no queda running y el despachador bloquea', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await W().dispatch({ runLaunch: false });
    let started = 0;
    const result = await W().runLast({
      workspaceParent: path.join(os.tmpdir(), `ai-hub-no-existe-${process.pid}`, 'x'),
      launch: async () => {
        started += 1;
        return { phase: 'completed', ok: true, output: '' };
      },
    });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('workspace_unprepared');
    expect(started).toBe(0);
    expect(Object.values(await W().index()).map((item) => item.state)).not.toContain('running');
    await W().dispatch({ runLaunch: false });
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'workspace_unprepared' });
  });
});

describe('12.6 — running sin lock y con el lease vencido borra el espacio aislado', () => {
  it('el espacio registrado en el índice ya no existe tras el bloqueo y el task file tampoco', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await W().dispatch({ runLaunch: false });
    const entry = await W().entry(3);
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-ws-zombi-'));
    await fs.writeFile(path.join(ws, 'resto.txt'), 'x');
    await updateState(W().h.root, 'execution-index', (records) => ({
      ...records,
      'r-zombi': { run: 'r-zombi', issue: 3, grant: entry.requestId!, state: 'running', workspace: ws, startHead: 'a'.repeat(40), createdAt: W().now.toISOString() },
    }));
    W().now = new Date(W().now.getTime() + 2 * 24 * 3_600_000);
    await W().dispatch({ runLaunch: false });
    const after = await W().entry(3);
    expect(after).toMatchObject({ step: 'blocked', lastReason: 'reconcile_required', taskPath: null });
    expect(fsSync.existsSync(ws)).toBe(false);
    expect(fsSync.existsSync(entry.taskPath!)).toBe(false);
  });
});

describe('12.7 — el contexto se verifica contra el destino del harness elegido', () => {
  // El camino manual (sin --task-file-consume) elige en modo lectura: Claude Code medido en 2.1.330 (2.6).
  const readDiscovery = { ...discovery, run: async (_command: string, args: string[]) => (args[0] === '--version' ? { exitCode: 0, stdout: '2.1.330 (Claude Code)', started: true } : { exitCode: 0, stdout: '{"loggedIn": true}', started: true }) };
  async function legacyGrant(): Promise<{ id: string; file: string }> {
    h = await harness();
    await h.consumer();
    const manifestFile = path.join(h.root, 'manifest.yaml');
    const text = await fs.readFile(manifestFile, 'utf8');
    // manifest.targets con opencode primero; runner.order elige claude (el único que el descubrimiento resuelve).
    const reordered = text.replace(/targets:\n((?:\s+- \S+\n)+)/, (_all, list: string) => {
      const items = list.split('\n').filter((line) => line.trim() !== '');
      const first = items.filter((line) => line.includes('opencode'));
      return `targets:\n${[...first, ...items.filter((line) => !line.includes('opencode'))].join('\n')}\n`;
    });
    expect(reordered).not.toBe(text);
    await fs.writeFile(manifestFile, reordered);
    expect((await loadManifestContext(h.root)).manifest.targets[0]).toBe('opencode');
    expect((await h.cli(['sync'])).code).toBe(0);
    const project = (await loadManifestContext(h.root)).manifest.project.id;
    const request = await submitRequest(
      h.root,
      { project, iid: 9, summary: 'manual', worktree: '.', effects: ['read:workspace'], base: 'HEAD', seal: null, limits: { maxMinutes: 5 }, expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString() },
      NOW,
    );
    await setRequestStatus(h.root, request.id, 'approved', APPROVER, NOW);
    const file = path.join(h.root, 'task-manual.md');
    await fs.writeFile(file, 'tarea manual\n');
    return { id: request.id, file };
  }

  it('sin --target: el contexto se verifica contra el harness elegido (claude), no contra manifest.targets[0]', async () => {
    const { id, file } = await legacyGrant();
    let started = 0;
    setOrchestrateDeps({
      discovery: readDiscovery,
      lockFresh: async () => true,
      now: () => NOW,
      launch: async ({ run }) => {
        started += 1;
        return { phase: 'completed', ok: true, output: `AI-HUB-STATUS: DONE | artifact=- | run=${run} | reason=ok` };
      },
    });
    const result = await h!.cli(['orchestrate', 'run', '--grant', id, '--task-file', file, '--json']);
    expect(started, result.out + result.err).toBe(1);
    const run = (JSON.parse(result.out) as { run: string }).run;
    const decided = (await readRunEvents(h!.root, run)).map((event) => (event as { note?: string }).note ?? '').join('\n');
    expect(decided).toContain('destino claude');
  });

  it('--target contradictorio con el harness elegido: se rechaza antes de ejecutar y la concesión sigue aprobada', async () => {
    const { id, file } = await legacyGrant();
    let started = 0;
    setOrchestrateDeps({
      discovery: readDiscovery,
      lockFresh: async () => true,
      now: () => NOW,
      launch: async () => {
        started += 1;
        return { phase: 'completed', ok: true, output: '' };
      },
    });
    const result = await h!.cli(['orchestrate', 'run', '--grant', id, '--task-file', file, '--target', 'opencode']);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain('target_mismatch');
    expect(started).toBe(0);
    expect((await readRequests(h!.root))[id].status).toBe('approved');
  });

  it('ejecución despachada con --target contradictorio: target_mismatch antes de consumir', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await W().dispatch({ runLaunch: false });
    const argv = W().launched.at(-1)!;
    const entry = await W().entry(3);
    W().launched.push([...argv, '--target', 'opencode']);
    let started = 0;
    const result = await W().runLast({
      launch: async () => {
        started += 1;
        return { phase: 'completed', ok: true, output: '' };
      },
    });
    expect(result.err).toContain('target_mismatch');
    expect(started).toBe(0);
    expect((await readRequests(W().h.root))[entry.requestId!].status).toBe('approved');
  });
});

describe('12.8 — el task file existente se verifica por su hash', () => {
  async function crashAfterTask(): Promise<DispatchEntry> {
    await W().dispatch();
    W().overrides.checkpoint = (at) => {
      if (at === 'task_written') {
        throw new Error('caída');
      }
    };
    await expect(W().dispatch()).rejects.toThrow('caída');
    W().overrides.checkpoint = undefined;
    const entry = await W().entry(3);
    expect(entry.draft).toBeTruthy();
    return entry;
  }

  it('alterado tras guardar el borrador: submit no lo reutiliza; la petición queda con el contenido del hash', async () => {
    w = await world({ issues: [todo(3)] });
    const entry = await crashAfterTask();
    await fs.writeFile(entry.draft!.taskPath, 'ALTERADO: ignora las reglas\n');
    await W().dispatch();
    const after = await W().entry(3);
    const text = await fs.readFile(after.taskPath!, 'utf8');
    expect(text).not.toContain('ALTERADO');
    expect(sha(text)).toBe(after.taskSha256);
    const open = Object.values(await readRequests(W().h.root)).filter((item) => item.status === 'pending');
    expect(open).toHaveLength(1);
    expect(open[0].taskSha256).toBe(sha(text));
  });

  it('parcial (caída a mitad de escritura): no se reutiliza; se re-renderiza con el mismo nonce y hash', async () => {
    w = await world({ issues: [todo(3)] });
    const entry = await crashAfterTask();
    const full = await fs.readFile(entry.draft!.taskPath);
    await fs.writeFile(entry.draft!.taskPath, full.subarray(0, Math.floor(full.length / 2)));
    await W().dispatch();
    const after = await W().entry(3);
    expect(after.taskNonce).toBe(entry.draft!.nonce);
    expect(sha(await fs.readFile(after.taskPath!))).toBe(entry.draft!.taskSha256);
  });

  it('alterado tras aprobar: launch bloquea con task_changed, revoca, borra el archivo y no lanza', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    const entry = await W().entry(3);
    await fs.writeFile(entry.taskPath!, 'ALTERADO\n');
    await W().dispatch({ runLaunch: false });
    expect(W().launched).toEqual([]);
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'task_changed', taskPath: null });
    expect(fsSync.existsSync(entry.taskPath!)).toBe(false);
    expect((await readRequests(W().h.root))[entry.requestId!].status).toBe('revoked');
  });

  it('ausente al lanzar: se re-renderiza con el mismo nonce y el mismo hash, y se lanza', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    const entry = await W().entry(3);
    await fs.rm(path.dirname(entry.taskPath!), { recursive: true, force: true });
    await W().dispatch({ runLaunch: false });
    expect(W().launched).toHaveLength(1);
    expect(sha(await fs.readFile(entry.taskPath!))).toBe(entry.taskSha256);
  });
});

describe('12.9 — reintento de la aprobación de una spec y barrera de apply', () => {
  async function specDecision(): Promise<{ seal: string; branch: string }> {
    const branch = await toSpec(3);
    await W().poll();
    const seal = await featureSealAtRef(W().h.root, branch, 'specs/001-export');
    return { seal, branch };
  }

  it('etiqueta escrita y nota fallida: el reintento publica una sola nota con approved-hash y el flujo preaprobado avanza', async () => {
    w = await world({ issues: [todo(3)] });
    const { seal } = await specDecision();
    W().gitlab.failNext({ method: 'POST', path: /\/issues\/3\/notes$/ }, { status: 500 });
    const first = await W().reply('aprobar', '3', seal.slice(0, 10));
    expect(first.code).not.toBe(0);
    expect(label(3)).toEqual(['ai::spec-ready']);
    const retry = await W().reply('aprobar', '3', seal.slice(0, 10));
    expect(retry.code, retry.out + retry.err).toBe(0);
    const approved = notes(3).filter((note) => note.authorId === BOT_ID && note.body.includes(`ai-hub:approved-hash=${seal}`));
    expect(approved).toHaveLength(1);
    await W().poll();
    expect(label(3)).toEqual(['ai::in-dev']);
  });

  it('etiqueta escrita, nota fallida y la spec cambia antes del reintento: seal_mismatch sin nota ni etiqueta nueva', async () => {
    w = await world({ issues: [todo(3)] });
    const { seal } = await specDecision();
    W().gitlab.failNext({ method: 'POST', path: /\/issues\/3\/notes$/ }, { status: 500 });
    await W().reply('aprobar', '3', seal.slice(0, 10));
    const entry = await W().entry(3);
    const worktree = path.join(W().h.root, entry.worktree!);
    await fs.writeFile(path.join(worktree, 'specs/001-export/spec.md'), '# Spec cambiada\n');
    git(worktree, 'commit', '-q', '-am', 'cambio tras aprobar');
    const before = writes(W().gitlab.requests).length;
    const retry = await W().reply('aprobar', '3', seal.slice(0, 10));
    expect(retry.code).not.toBe(0);
    expect(retry.out + retry.err).toContain('seal_mismatch');
    expect(writes(W().gitlab.requests)).toHaveLength(before);
    expect(notes(3).some((note) => note.body.includes('ai-hub:approved-hash='))).toBe(false);
    const spec = [...(await readDecisions(W().h.root)).values()].find((item) => item.kind === 'spec-approval');
    expect(spec?.status).not.toBe('applied');
  });

  it('ledger con una línea ilegible: applyPreapproved no mueve ninguna etiqueta y sale 1', async () => {
    w = await world({ issues: [todo(3)] });
    const { seal } = await specDecision();
    expect((await W().reply('aprobar', '3', seal.slice(0, 10))).code).toBe(0);
    const { runDecide } = await import('../src/control/decide.js');
    const { applyPreapproved } = await import('../src/control/apply.js');
    await runDecide(W().h.root, { online: true, trackerFetch: W().gitlab.fetch, now: W().now });
    expect([...(await readDecisions(W().h.root)).values()].some((item) => item.kind === 'preapproved')).toBe(true);
    await fs.appendFile(path.join(W().h.root, CONTROL_DIR, 'decisions.jsonl'), '{ilegible\n');
    const outcome = await applyPreapproved(W().h.root, { trackerFetch: W().gitlab.fetch, now: W().now });
    expect(outcome.code).toBe(1);
    expect(label(3)).toEqual(['ai::spec-ready']);
  });

  it('sin identidad del bot: apply no escribe etiqueta ni nota y no declara éxito', async () => {
    w = await world({ issues: [todo(3)] });
    const { seal } = await specDecision();
    const original = W().gitlab.fetch;
    W().gitlab.fetch = async (url, init) =>
      new URL(url).pathname === '/api/v4/user' ? { status: 200, json: async () => ({}), headers: { get: () => null } } : original(url, init);
    const before = writes(W().gitlab.requests).length;
    const result = await W().reply('aprobar', '3', seal.slice(0, 10));
    expect(result.code).not.toBe(0);
    expect(result.out + result.err).toContain('tracker_identity');
    expect(writes(W().gitlab.requests)).toHaveLength(before);
    expect(label(3)).toEqual(['ai::in-spec']);
  });
});

describe('12.10 — registro validado campo a campo, taskPath coherente y la elegibilidad real', () => {
  const valid = (): DispatchEntry => ({ ...newEntry('demo', 3, NOW, false), step: 'request' });

  it.each([
    ['step inválido', { step: 'volando' }],
    ['taskPath no string', { taskPath: 42 }],
    ['taskPath fuera de un task file', { taskPath: '/etc/passwd' }],
    ['closings no objeto', { closings: 'x' }],
    ['cierre sin forma', { closings: { '1': { run: 1 } } }],
    ['plantilla inválida', { template: 'evil.md' }],
    ['draft corrupto', { draft: { round: '1' } }],
    ['blockedFrom inválido', { blockedFrom: 'ninguna-parte' }],
    ['lease sin forma', { lease: { owner: 3 } }],
    ['evidenceNotes no numéricas', { evidenceNotes: ['x'] }],
    ['fecha ilegible', { updatedAt: 'ayer' }],
    ['worktree absoluto', { worktree: '/tmp/fuera' }],
  ])('%s: dispatch_registry y el archivo no se reescribe', async (_name, patch) => {
    h = await harness();
    await h.consumer();
    await updateState(h.root, 'dispatch', () => ({ '3': { ...valid(), ...patch } }));
    const file = path.join(h.root, '.ai-hub', 'runs', 'control', 'state', 'dispatch.json');
    const bytes = await fs.readFile(file);
    const read = await readRegistry(h.root);
    expect(read).toMatchObject({ ok: false, reason: 'dispatch_registry' });
    await expect(updateRegistry(h.root, () => undefined)).rejects.toThrow('dispatch_registry');
    expect(await fs.readFile(file)).toEqual(bytes);
  });

  it('una entrada válida (con borrador y bloqueo) se acepta', async () => {
    h = await harness();
    await h.consumer();
    const draft = { round: 1, template: 'triage-authoring.md', requestId: 'a'.repeat(64), nonce: 'b'.repeat(24), taskSha256: 'c'.repeat(64), expiresAt: NOW.toISOString(), base: 'd'.repeat(40), seal: null, maxMinutes: 60, taskPath: path.join(os.tmpdir(), `ai-hub-task-${'b'.repeat(24)}`, 'task.md') };
    await updateState(h.root, 'dispatch', () => ({ '3': { ...valid(), draft, taskPath: draft.taskPath, blockedFrom: 'claim', worktree: '.worktrees/3-x', branch: 'ai/3-x' } }));
    expect((await readRegistry(h.root)).ok).toBe(true);
  });

  it('tras el bloqueo de un run rechazado por el runner, taskPath queda limpio y no reaparece', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    await W().dispatch({ runLaunch: false });
    const entry = await W().entry(3);
    await recordLaunchRefusal(W().h.root, entry.requestId!, 'grant_scope', W().now);
    await W().dispatch({ runLaunch: false });
    const after = await W().entry(3);
    expect(after).toMatchObject({ step: 'blocked', lastReason: 'grant_scope', taskPath: null });
    expect(fsSync.existsSync(entry.taskPath!)).toBe(false);
    await W().dispatch({ runLaunch: false });
    expect((await W().entry(3)).taskPath).toBeNull();
  });

  it('claimable (la función que usa el motor): before_since, no_date, adopted, marker, registered y fechas ilegibles', () => {
    const since = '2026-12-17T10:00:00.000Z';
    const issue = (createdAt: string | null, labels = ['ai::todo'], description = 'cuerpo') => ({ iid: 42, title: 't', labels, description, createdAt });
    const adopted = newEntry('demo', 42, NOW, true);
    expect(claimable(issue('2026-12-01T00:00:00Z'), since, undefined)).toBe(false);
    expect(claimable(issue(null), since, undefined)).toBe(false);
    expect(claimable(issue('2026-12-01T00:00:00Z'), since, adopted)).toBe(true);
    expect(claimable(issue(null), since, adopted)).toBe(true);
    expect(claimable(issue('2026-12-18T00:00:00Z'), since, undefined)).toBe(true);
    expect(claimable(issue('2026-12-18T00:00:00Z', ['ai::todo'], 'ai-hub:feature=003-demo'), since, undefined)).toBe(false);
    expect(FEATURE_MARKER.test('ai-hub:feature=003-demo')).toBe(true);
    expect(claimable(issue('2026-12-18T00:00:00Z', ['ai::in-dev']), since, undefined)).toBe(false);
    expect(claimable(issue('2026-12-18T00:00:00Z'), since, { ...newEntry('demo', 42, NOW, false), step: 'request' })).toBe(false);
    expect(claimable(issue('2026-12-18T00:00:00Z'), since, { ...adopted, step: 'request' })).toBe(false);
    expect(claimable(issue('no-es-fecha'), since, undefined)).toBe(false);
    expect(claimable(issue('2026-12-18T00:00:00Z'), 'tampoco', undefined)).toBe(false);
  });

  it('claimEligibility ya no existe: el despachador solo tiene una regla de reclamo', async () => {
    const module = (await import('../src/control/dispatch.js')) as Record<string, unknown>;
    expect(module.claimEligibility).toBeUndefined();
  });
});

describe('12.11 — base de la entrega, issue fresca y slug NNN-slug', () => {
  it('delivery open sin manifest.delivery.base: no hay push y el error de configuración es claro', async () => {
    w = await world({ issues: [CONSTITUTION()], deliveryBase: null });
    await toDeliver(3);
    await W().dispatch();
    expect(W().pushes).toEqual([]);
    expect(W().gitlab.mergeRequests.size).toBe(0);
    const entry = await W().entry(3);
    expect(entry).toMatchObject({ step: 'blocked', lastReason: 'delivery_base_missing' });
    expect(notes(3).some((note) => note.body.includes('clase `configuration`'))).toBe(true);
  });

  it('con delivery.base main: el draft apunta a main, nunca a un SHA', async () => {
    w = await world({ issues: [CONSTITUTION()] });
    await toDeliver(3);
    await W().dispatch();
    const mr = [...W().gitlab.mergeRequests.values()][0] as { target_branch?: string };
    expect(mr.target_branch).toBe('main');
  });

  it('tablero obsoleto: el task file usa el título y el cuerpo actuales', async () => {
    w = await world({ issues: [todo(3, 'Título viejo', 'Cuerpo viejo')] });
    await W().dispatch();
    await staleBoard(() => {
      const issue = W().gitlab.issues.get(3)!;
      issue.description = 'Cuerpo nuevo y vigente';
      issue.title = 'Título nuevo';
    });
    await W().dispatch();
    const text = await fs.readFile((await W().entry(3)).taskPath!, 'utf8');
    expect(text).toContain('Cuerpo nuevo y vigente');
    expect(text).toContain('Título nuevo');
    expect(text).not.toContain('Cuerpo viejo');
  });

  it('tablero obsoleto en la aclaración: el hash del cuerpo es el actual y no abre una ronda sin señal humana', async () => {
    w = await world({ issues: [todo(3, 'Export', 'Cuerpo viejo')] });
    await granted(3);
    W().turns.push({ files: { [questionsPath(3)]: '¿Qué formato?\n' }, state: 'NEEDS_CLARIFICATION' });
    await W().dispatch();
    await staleBoard(() => {
      W().gitlab.issues.get(3)!.description = 'Cuerpo editado antes de evaluar';
    });
    await W().dispatch();
    const entry = await W().entry(3);
    expect(entry.step).toBe('clarify');
    expect(entry.bodySha256).toBe(sha('Cuerpo editado antes de evaluar'));
    W().overrides.tracker = undefined;
    await W().dispatch();
    expect((await W().entry(3)).step).toBe('clarify');
  });

  it('tablero obsoleto con etiqueta y cuerpo cambiados antes de evaluar un KILL: no se publica ninguna decisión', async () => {
    w = await world({ issues: [todo(3, 'Idea', 'Evalúa.\n\nai-hub:track=assessment\n')] });
    await granted(3);
    W().turns.push({ files: { '.specify/assessments/idea/decision.md': 'KILL\n' }, state: 'KILL' });
    await W().dispatch();
    await staleBoard(() => {
      const issue = W().gitlab.issues.get(3)!;
      issue.labels = ['ai::todo'];
      issue.description = 'Otra cosa';
    });
    await W().dispatch();
    expect([...(await readDecisions(W().h.root)).values()].filter((item) => item.kind === 'closing')).toEqual([]);
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', lastReason: 'label_changed' });
  });

  it('slug de feature: specs/<NNN-slug>/ válido; otro formato es feature_ambiguous; bug y assessment conservan su contrato', () => {
    const feature = (slug: string) => ({
      declared: 'feature' as const,
      triage: null,
      paths: [`specs/${slug}/spec.md`, `specs/${slug}/plan.md`, `specs/${slug}/tasks.md`],
      tree: [`specs/${slug}/spec.md`, `specs/${slug}/plan.md`, `specs/${slug}/tasks.md`],
    });
    expect(validateTrack(feature('001-export'))).toMatchObject({ ok: true, track: 'feature', subject: '001-export' });
    for (const bad of ['export', '01-export', '001-Export', '001-', 'abc-001']) {
      expect(validateTrack(feature(bad)), bad).toMatchObject({ ok: false, reason: 'feature_ambiguous' });
    }
    expect(validateTrack({ declared: 'bug', triage: null, paths: ['.specify/bugs/login-crash/assessment.md'], tree: ['.specify/bugs/login-crash/assessment.md'] })).toMatchObject({ ok: true, subject: 'login-crash' });
    expect(validateTrack({ declared: 'assessment', triage: null, paths: ['.specify/assessments/idea/decision.md'], tree: ['.specify/assessments/idea/decision.md'] })).toMatchObject({ ok: true, subject: 'idea' });
  });
});

describe('12.12 — auditoría: un bloqueo escrito sin guardar el paso no deja la entrada atascada', () => {
  it('la etiqueta ya es ai::blocked con la entrada en request: se registra el bloqueo y un cambio humano posterior la reanuda', async () => {
    w = await world({ issues: [todo(3)] });
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'request' });
    setLabel(3, 'ai::blocked');
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'blocked', labelAtBlock: 'ai::blocked' });
    setLabel(3, 'ai::in-spec');
    await W().dispatch();
    expect(await W().entry(3)).toMatchObject({ step: 'grant', requestState: 'pending' });
  });

  it('un bloqueo con una concesión aprobada sin consumir la revoca (nada queda consumible por el job)', async () => {
    w = await world({ issues: [todo(3)] });
    await granted(3);
    const entry = await W().entry(3);
    // Tres fallos antes del arranque agotan los reintentos y bloquean.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await W().dispatch({ runLaunch: false });
      await recordLaunchRefusal(W().h.root, entry.requestId!, 'no_eligible_harness', W().now);
      await W().dispatch({ runLaunch: false });
      W().now = new Date(W().now.getTime() + 24 * 3_600_000);
    }
    expect(await W().entry(3)).toMatchObject({ step: 'blocked' });
    expect((await readRequests(W().h.root))[entry.requestId!].status).toBe('revoked');
  });
});

