import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { runDecide } from '../src/control/decide.js';
import { dispatchJobName } from '../src/control/dispatch.js';
import { claimable } from '../src/control/dispatch-engine.js';
import { newEntry, readRegistry, updateRegistry, type DispatchEntry } from '../src/control/dispatch-registry.js';
import { readDecisions } from '../src/control/ledger.js';
import { runTick } from '../src/control/tick.js';
import { GithubTracker, GitlabTracker, type TrackerFetch } from '../src/control/tracker.js';
import { readFeaturesAtRef } from '../src/cli/gate.js';
import { loadEngine } from '../src/engine/engine.js';
import { loadManifestContext, validateManifestData, ManifestError } from '../src/manifest/manifest.js';
import { featureSeal, featureSealAtRef } from '../src/speckit/seal.js';
import { statePath } from '../src/harness/state-store.js';
import { findTarget } from '../src/writes/targets.js';
import { profiles } from '../src/control/profiles.js';
import { setControlDeps } from '../src/control/cli.js';
import { fakeGitlab, writes } from './control-fake.js';
import { discovery, provider } from './dispatch-world.js';
import { APPROVER, NOW, harness, issue, type Harness } from './control-harness.js';

/**
 * issue-driven-orchestration, grupos 2 y 3: opt-in del despacho, registro, mapeo desde la rama, sello de la rama,
 * publicación por ronda y `stale_round`. Repositorio git real en un temporal; tracker doble; ningún token real.
 */

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.dispose();
});

function git(root: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/** Consumidor con control y un repositorio git con la rama principal confirmada. */
async function repo(): Promise<void> {
  await h.consumer();
  git(h.root, 'init', '-q', '-b', 'main');
  git(h.root, 'add', '-A');
  git(h.root, 'commit', '-q', '-m', 'base');
}

const SPEC = { 'spec.md': '# Export\n', 'plan.md': '# Plan\n', 'tasks.md': '- [ ] T001 Export\n' };

/** Confirma `specs/<feature>/` solo en `branch` (creada desde main si no existe) y vuelve a main. */
function commitFeatureOnBranch(branch: string, feature: string, files: Record<string, string> = SPEC): void {
  const exists = spawnSync('git', ['rev-parse', '--verify', '--quiet', branch], { cwd: h.root }).status === 0;
  git(h.root, 'checkout', '-q', ...(exists ? [branch] : ['-b', branch]));
  const dir = path.join(h.root, 'specs', feature);
  fsSync.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    fsSync.writeFileSync(path.join(dir, name), text);
  }
  git(h.root, 'add', '-A', `specs/${feature}`);
  git(h.root, 'commit', '-q', '-m', `spec ${feature}`);
  git(h.root, 'checkout', '-q', 'main');
}

/** Entrada de registro de una feature despachada, con cierre aceptado de la ronda 1 por defecto. */
async function register(iid: number, overrides: Partial<DispatchEntry> = {}): Promise<void> {
  const project = (await loadManifestContext(h.root)).manifest.project.id;
  await updateRegistry(h.root, (entries) => {
    entries.set(iid, {
      ...newEntry(project, iid, NOW, false),
      track: 'feature',
      triage: 'template',
      template: 'triage-authoring.md',
      stage: 'authoring',
      feature: '007-export',
      branch: `ai/${iid}-export`,
      worktree: `.ai-hub/worktrees/${iid}`,
      requestState: 'consumed',
      runState: 'ended',
      run: '20261109-080000Z-aaaaaa',
      closings: { '1': { run: '20261109-080000Z-aaaaaa', state: 'DONE', accepted: true, at: NOW.toISOString() } },
      ...overrides,
    });
  });
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        out[path.relative(dir, full)] = createHash('sha256').update(await fs.readFile(full)).digest('hex');
      }
    }
  };
  await walk(dir);
  return out;
}

describe('2.1 — control.dispatch en el manifiesto', () => {
  async function validate(dispatch: unknown): Promise<string[]> {
    await h.consumer();
    const data = parse(await fs.readFile(path.join(h.root, 'manifest.yaml'), 'utf8')) as Record<string, Record<string, unknown>>;
    if (dispatch !== undefined) {
      data.control.dispatch = dispatch;
    }
    try {
      await validateManifestData(data, h.root);
      return [];
    } catch (error) {
      if (error instanceof ManifestError) {
        return error.errors;
      }
      throw error;
    }
  }

  it('acepta el bloque válido y un manifiesto sin el bloque se lee como antes', async () => {
    expect(await validate({ enabled: true, since: '2026-12-17T10:00:00.000Z', everyMinutes: 10, maxRounds: 2 })).toEqual([]);
    await h.dispose();
    h = await harness();
    expect(await validate(undefined)).toEqual([]);
  });

  it.each([
    [{ since: '2026-12-17T10:00:00Z' }, /required property 'enabled'/],
    [{ enabled: 'yes', since: '2026-12-17T10:00:00Z' }, /enabled must be boolean/],
    [{ enabled: true, since: 'ayer' }, /since must match pattern/],
    [{ enabled: true, since: '2026-13-45T99:00:00Z' }, /control\.dispatch\.since .* no es una fecha válida/],
    [{ enabled: true }, /control\.dispatch\.since es obligatorio con enabled: true/],
    [{ enabled: true, since: '2026-12-17T10:00:00Z', everyMinutes: 1 }, /everyMinutes must be >= 5/],
    [{ enabled: true, since: '2026-12-17T10:00:00Z', maxRounds: 0 }, /maxRounds must be >= 1/],
    [{ enabled: true, since: '2026-12-17T10:00:00Z', other: 1 }, /"other" must NOT have additional properties/],
  ])('rechaza %j con su mensaje', async (dispatch, message) => {
    expect((await validate(dispatch)).join('\n')).toMatch(message);
  });

  it('maxRounds no supera el límite del motor', async () => {
    const limit = (await loadEngine()).loop.converge.max_rounds;
    expect((await validate({ enabled: true, since: '2026-12-17T10:00:00Z', maxRounds: limit + 1 })).join('\n')).toMatch(/supera el límite del motor/);
  });
});

describe('2.2 — control dispatch --enable | --disable | --adopt', () => {
  it('Dispatch is not enabled: sale 0, no imprime, no pide al tracker y no escribe', async () => {
    await h.consumer();
    const gitlab = fakeGitlab([issue(42, null, 'ai::todo', { createdAt: '2026-12-18T10:00:00Z' })]);
    h.use(gitlab);
    const before = await snapshot(h.root);
    const result = await h.cli(['control', 'dispatch']);
    expect(result).toEqual({ code: 0, out: '', err: '' });
    expect(gitlab.requests).toEqual([]);
    expect(await snapshot(h.root)).toEqual(before);
  });

  it('The owner enables dispatch: registra enabled y since y nombra el job que crea enroll --yes', async () => {
    await h.consumer();
    h.use(fakeGitlab([]), NOW);
    const result = await h.cli(['control', 'dispatch', '--enable']);
    expect(result.code, result.err).toBe(0);
    const manifest = (await loadManifestContext(h.root)).manifest;
    expect(manifest.control?.dispatch).toEqual({ enabled: true, since: NOW.toISOString() });
    const job = dispatchJobName(profiles(manifest).control, manifest.project.id);
    expect(result.out).toContain(`ai-hub control enroll --yes creará el job ${job}`);
    // Reactivar no mueve since.
    h.use(fakeGitlab([]), new Date(NOW.getTime() + 3_600_000));
    await h.cli(['control', 'dispatch', '--enable']);
    expect((await loadManifestContext(h.root)).manifest.control?.dispatch?.since).toBe(NOW.toISOString());
  });

  it('--disable deja el bloque desactivado y el job vuelve al silencio', async () => {
    await h.consumer();
    h.use(fakeGitlab([]), NOW);
    await h.cli(['control', 'dispatch', '--enable']);
    const result = await h.cli(['control', 'dispatch', '--disable']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('un run ya arrancado sigue hasta su fin');
    expect((await loadManifestContext(h.root)).manifest.control?.dispatch).toEqual({ enabled: false, since: NOW.toISOString() });
    expect(await h.cli(['control', 'dispatch'])).toEqual({ code: 0, out: '', err: '' });
  });

  it('--adopt 1688 registra la issue sin tocarla y es idempotente', async () => {
    await h.consumer();
    const gitlab = fakeGitlab([issue(1688, null, 'ai::todo')]);
    h.use(gitlab);
    const first = await h.cli(['control', 'dispatch', '--adopt', '1688']);
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain('#1688 adoptada');
    expect((await h.cli(['control', 'dispatch', '--adopt', '1688'])).out).toContain('ya estaba adoptada');
    expect(gitlab.requests).toEqual([]);
    const registry = await readRegistry(h.root);
    expect(registry.ok && registry.entries.get(1688)).toMatchObject({ iid: 1688, adopted: true, track: null, feature: null });
  });

  it('banderas inválidas salen 2 sin escribir', async () => {
    await h.consumer();
    expect((await h.cli(['control', 'dispatch', '--enable', '--disable'])).code).toBe(2);
    expect((await h.cli(['control', 'dispatch', '--adopt', 'abc'])).code).toBe(2);
    expect(await fs.access(statePath(h.root, 'dispatch')).then(() => true, () => false)).toBe(false);
  });

  it('con el despacho activado y sin proveedor verificado, no reclama nada (isolation_unverified)', async () => {
    await h.consumer();
    const gitlab = fakeGitlab([issue(42, null, 'ai::todo', { createdAt: '2026-12-18T10:00:00Z' })]);
    // El job real, con dobles del descubrimiento y del proveedor: ni claude ni docker del host.
    setControlDeps({ trackerFetch: gitlab.fetch, now: () => NOW, dispatch: { discovery, provider } });
    await h.cli(['control', 'dispatch', '--enable']);
    const run = await h.cli(['control', 'dispatch']);
    expect(run.code).toBe(0);
    expect(run.out).toContain('isolation_unverified');
    expect(writes(gitlab.requests)).toEqual([]);
    expect(gitlab.issues.get(42)?.labels).toEqual(['ai::todo']);
  });
});

describe('2.2/2.3 — filtro de reclamo y fecha de creación (claimable, la regla que usa el motor)', () => {
  const since = '2026-12-17T10:00:00.000Z';
  const bare = (createdAt: string | null, labels = ['ai::todo'], description = 'Solo título y cuerpo.') => ({ iid: 42, title: 't', labels, description, createdAt });

  it('Old issue is left alone; The owner adopts an old issue; sin fecha solo con --adopt', () => {
    expect(claimable(bare('2026-12-01T00:00:00Z'), since, undefined)).toBe(false);
    const adopted = newEntry('demo', 42, NOW, true);
    expect(claimable(bare('2026-12-01T00:00:00Z'), since, adopted)).toBe(true);
    expect(claimable(bare(null), since, undefined)).toBe(false);
    expect(claimable(bare(null), since, adopted)).toBe(true);
    expect(claimable(bare('2026-12-18T00:00:00Z'), since, undefined)).toBe(true);
  });

  it('otras etiquetas, el marcador de feature y una issue ya reclamada no se reclaman', () => {
    for (const label of ['ai::in-dev', 'ai::blocked', 'ai::done']) {
      expect(claimable(bare('2026-12-18T00:00:00Z', [label]), since, undefined)).toBe(false);
    }
    expect(claimable(bare('2026-12-18T00:00:00Z', ['ai::todo'], 'ai-hub:feature=003-demo'), since, undefined)).toBe(false);
    const claimed = { ...newEntry('demo', 42, NOW, false), branch: 'ai/42-x' };
    expect(claimable(bare('2026-12-18T00:00:00Z'), since, claimed)).toBe(false);
  });

  it('GitLab y GitHub exponen createdAt; una fecha ilegible es null', async () => {
    const once = (data: unknown): TrackerFetch => async () => ({ status: 200, json: async () => data, headers: { get: () => null } });
    const gitlab = new GitlabTracker('https://gitlab.example.test', 'grp/demo', 'SENTINEL', once({ iid: 1, title: 't', labels: [], description: '', created_at: '2026-12-18T10:00:00.000Z' }));
    expect((await gitlab.issue(1)).createdAt).toBe('2026-12-18T10:00:00.000Z');
    const github = new GithubTracker('https://api.github.example.test', 'grp/demo', 'SENTINEL', once({ number: 1, title: 't', labels: [], body: '', created_at: '2026-12-18T11:00:00Z' }));
    expect((await github.issue(1)).createdAt).toBe('2026-12-18T11:00:00.000Z');
    const broken = new GitlabTracker('https://gitlab.example.test', 'grp/demo', 'SENTINEL', once({ iid: 1, title: 't', labels: [], description: '', created_at: 'ayer' }));
    expect((await broken.issue(1)).createdAt).toBeNull();
  });
});

describe('3.1 — registro de despacho', () => {
  it('declarado en writes/targets.ts y escrito por el state-store', () => {
    expect(findTarget('.ai-hub/runs/control/state/dispatch.json')).toMatchObject({ id: 'dispatch-registry', writers: ['harness/state-store.ts'] });
  });

  it('un registro corrupto o más nuevo detiene el despacho sin reescribirlo (dispatch_registry)', async () => {
    await h.consumer();
    const file = statePath(h.root, 'dispatch');
    await fs.mkdir(path.dirname(file), { recursive: true });
    for (const text of ['{no es json', JSON.stringify({ v: 99, records: {} }), JSON.stringify({ v: 1, records: { '42': { iid: 'x' } } })]) {
      await fs.writeFile(file, text);
      const read = await readRegistry(h.root);
      expect(read).toMatchObject({ ok: false, reason: 'dispatch_registry' });
      await expect(updateRegistry(h.root, () => undefined)).rejects.toThrow(/dispatch_registry/);
      expect(await fs.readFile(file, 'utf8')).toBe(text);
    }
    h.use(fakeGitlab([]));
    await h.cli(['control', 'dispatch', '--enable']);
    const run = await h.cli(['control', 'dispatch']);
    expect(run.code).toBe(1);
    expect(run.out).toContain('dispatch_registry');
  });
});

describe('3.2 — el registro como segunda fuente del tablero', () => {
  it('Dispatched issue without marker: mapeada por el registro; el tick deja runs y registro idénticos', async () => {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42);
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-spec')]);
    const runs = path.join(h.root, '.ai-hub', 'runs');
    const before = await snapshot(runs);
    const tick = await runTick(h.root, { online: true, trackerFetch: gitlab.fetch });
    expect(tick.proposals.find((item) => item.iid === 42)?.feature).toBe('007-export');
    expect(tick.unmapped).toEqual([]);
    expect(await snapshot(runs)).toEqual(before);
    expect(writes(gitlab.requests)).toEqual([]);
  });

  it('Marker and registry disagree: sin mapear con mapping_conflict y sin propuesta', async () => {
    await repo();
    await h.feature('003-demo');
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42);
    const gitlab = fakeGitlab([issue(42, '003-demo', 'ai::in-spec')]);
    const tick = await runTick(h.root, { online: true, trackerFetch: gitlab.fetch });
    expect(tick.unmapped).toContain(42);
    expect(tick.conflicts).toEqual([expect.objectContaining({ iid: 42, reason: 'mapping_conflict' })]);
    expect(tick.proposals.some((item) => item.iid === 42)).toBe(false);
  });

  it('Unmapped issue: sin marcador ni entrada con feature, sin propuesta', async () => {
    await repo();
    await register(43, { feature: null, track: null, branch: null });
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-spec'), issue(43, null, 'ai::in-spec')]);
    const tick = await runTick(h.root, { online: true, trackerFetch: gitlab.fetch });
    expect(tick.unmapped).toEqual([42, 43]);
    expect(tick.proposals).toEqual([]);
  });
});

describe('3.3 — features desde la rama de la asociación', () => {
  it('readFeaturesAtRef lee el árbol confirmado y devuelve null con una ref ilegible', async () => {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export', { 'spec.md': '# s\n', 'tasks.md': '- [x] a\n- [ ] b\n' });
    expect(await readFeaturesAtRef(h.root, 'ai/42-export')).toEqual([{ name: '007-export', missing: ['plan.md'], inProgress: true }]);
    expect(await readFeaturesAtRef(h.root, 'main')).toEqual([]);
    expect(await readFeaturesAtRef(h.root, 'ai/no-existe')).toBeNull();
    expect(await readFeaturesAtRef(h.root, '--output=x')).toBeNull();
  });

  it('Feature only on the branch: una spec-approval con el sello de la rama', async () => {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42);
    const seal = await featureSealAtRef(h.root, 'ai/42-export', 'specs/007-export');
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-spec')]);
    const { fresh } = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(fresh.map((item) => item.decision)).toEqual([expect.objectContaining({ kind: 'spec-approval', iid: 42, hash: seal, round: 1 })]);
  });

  it('Feature in the checkout and on the branch: una sola propuesta, calculada desde la rama', async () => {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await h.feature('007-export', { 'spec.md': '# Otra versión en el checkout\n' });
    await register(42);
    const branchSeal = await featureSealAtRef(h.root, 'ai/42-export', 'specs/007-export');
    expect(await featureSeal(h.root, 'specs/007-export')).not.toBe(branchSeal);
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-spec')]);
    const tick = await runTick(h.root, { online: true, trackerFetch: gitlab.fetch });
    expect(tick.proposals.filter((item) => item.feature === '007-export')).toEqual([expect.objectContaining({ iid: 42 })]);
    const { fresh } = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(fresh[0].decision.hash).toBe(branchSeal);
  });

  it('Branch cannot be read: sin spec-approval y el tick nombra la rama', async () => {
    await repo();
    await register(42, { branch: 'ai/42-borrada' });
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-spec')]);
    const tick = await runTick(h.root, { online: true, trackerFetch: gitlab.fetch });
    expect(tick.unsealable).toEqual([{ iid: 42, feature: '007-export', branch: 'ai/42-borrada' }]);
    const { fresh } = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(fresh).toEqual([]);
  });

  it('Manual feature unchanged: misma propuesta y sello con y sin registro', async () => {
    await repo();
    await h.feature('003-demo');
    const gitlab = fakeGitlab([issue(9, '003-demo', 'ai::in-spec')]);
    const without = await runTick(h.root, { online: true, trackerFetch: gitlab.fetch });
    const decidedWithout = (await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW })).fresh.map((item) => item.decision);
    await fs.rm(path.join(h.root, '.ai-hub', 'runs', 'control', 'decisions.jsonl'));
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42);
    const withRegistry = await runTick(h.root, { online: true, trackerFetch: gitlab.fetch });
    expect(withRegistry.proposals.find((item) => item.iid === 9)).toEqual(without.proposals.find((item) => item.iid === 9));
    const decidedWith = (await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW })).fresh.map((item) => item.decision);
    expect(decidedWith).toEqual(decidedWithout);
    expect(decidedWith[0]).not.toHaveProperty('round');
    expect(decidedWith[0].hash).toBe(await featureSeal(h.root, 'specs/003-demo'));
  });
});

describe('3.4 — el sello de una feature despachada sale de su rama', () => {
  async function approved(): Promise<{ gitlab: ReturnType<typeof fakeGitlab>; seal: string }> {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42);
    const seal = await featureSealAtRef(h.root, 'ai/42-export', 'specs/007-export');
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-spec')]);
    h.use(gitlab);
    await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    const reply = await h.cli(['control', 'apply', '--approver', APPROVER, '--', 'aprobar', '42', seal.slice(0, 10)]);
    expect(reply.code, reply.err).toBe(0);
    expect(gitlab.issues.get(42)?.labels).toEqual(['ai::spec-ready']);
    return { gitlab, seal };
  }

  it('Uncommitted edit after approval: el sello sigue el contenido confirmado', async () => {
    const { gitlab, seal } = await approved();
    await h.feature('007-export', { 'spec.md': '# editada sin confirmar\n' });
    expect(await featureSealAtRef(h.root, 'ai/42-export', 'specs/007-export')).toBe(seal);
    const next = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(next.fresh.map((item) => item.decision)).toEqual([expect.objectContaining({ kind: 'preapproved', to: 'ai::in-dev', round: 1 })]);
  });

  it('Committed change after approval: apply falla cerrado y la issue no entra en in-dev', async () => {
    const { gitlab } = await approved();
    await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    commitFeatureOnBranch('ai/42-export', '007-export', { 'spec.md': '# cambiada y confirmada\n' });
    const result = await h.cli(['control', 'apply', '--preapproved']);
    expect(result.code).toBe(1);
    expect(result.err + result.out).toContain('el sello no coincide con el hash aprobado');
    expect(gitlab.issues.get(42)?.labels).toEqual(['ai::spec-ready']);
  });
});

describe('3.5 — sin propuestas de las transiciones que aplica el despachador', () => {
  it('Dispatched feature converges: ninguna decisión hacia ai::in-review', async () => {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42, { stage: 'implementation' });
    await h.status('007-export', 'CONVERGED');
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-dev')]);
    const { fresh } = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(fresh.filter((item) => item.decision.to === 'ai::in-review')).toEqual([]);
  });

  it('Dispatched bug verified: ninguna decisión propone ai::done', async () => {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42, { track: 'bug', stage: 'bug-test' });
    await h.status('007-export', 'VERIFIED');
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-dev')]);
    const { fresh } = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(fresh.filter((item) => item.decision.to === 'ai::done')).toEqual([]);
  });

  it('KILL sigue proponiendo el cierre humano en una issue despachada', async () => {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42, { track: 'assessment' });
    await h.status('007-export', 'KILL');
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-spec')]);
    const { fresh } = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(fresh.map((item) => item.decision)).toEqual([expect.objectContaining({ kind: 'closing', to: 'ai::done' })]);
  });

  it('Non-dispatched feature verified: el tick propone ai::done como antes', async () => {
    await repo();
    await h.feature('003-demo');
    await h.status('003-demo', 'VERIFIED');
    const gitlab = fakeGitlab([issue(9, '003-demo', 'ai::in-review')]);
    const tick = await runTick(h.root, { online: true, trackerFetch: gitlab.fetch });
    expect(tick.proposals.find((item) => item.iid === 9)).toMatchObject({ proposed: 'ai::done', source: 'local' });
  });
});

describe('3.6 — publicación por ronda en decide', () => {
  const round2 = { round: 2, closings: { '1': { run: 'r1', state: 'DONE', accepted: true, at: NOW.toISOString() } } };

  async function board(overrides: Partial<DispatchEntry>): Promise<ReturnType<typeof fakeGitlab>> {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42, overrides);
    return fakeGitlab([issue(42, null, 'ai::in-spec')]);
  }

  it('Authoring request pending and seal available: nada publicado', async () => {
    const gitlab = await board({ ...round2, requestState: 'pending', runState: null });
    expect((await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW })).fresh).toEqual([]);
  });

  it('una petición aprobada sin consumir tampoco habilita nada', async () => {
    const gitlab = await board({ ...round2, requestState: 'approved', runState: null });
    expect((await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW })).fresh).toEqual([]);
  });

  it('Round 2 authoring running with round 1 spec on branch: ni decisión ni sello de la ronda 1', async () => {
    const gitlab = await board({ ...round2, requestState: 'consumed', runState: 'running' });
    expect((await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW })).fresh).toEqual([]);
    expect(await h.ledgerText()).toBe('');
  });

  it('Spec approval waits for the running round (launching cuenta como activo)', async () => {
    const gitlab = await board({ ...round2, requestState: 'consumed', runState: 'launching' });
    expect((await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW })).fresh).toEqual([]);
  });

  it('After round 2 accepted closing: una spec-approval de la ronda 2 con el sello actual de la rama', async () => {
    const gitlab = await board({ ...round2, requestState: 'consumed', runState: 'running' });
    const round1Seal = await featureSealAtRef(h.root, 'ai/42-export', 'specs/007-export');
    commitFeatureOnBranch('ai/42-export', '007-export', { 'spec.md': '# Export, ronda 2\n' });
    expect((await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW })).fresh).toEqual([]);
    await updateRegistry(h.root, (entries) => {
      const entry = entries.get(42) as DispatchEntry;
      entries.set(42, { ...entry, runState: 'ended', closings: { ...entry.closings, '2': { run: 'r2', state: 'DONE', accepted: true, at: NOW.toISOString() } } });
    });
    const seal = await featureSealAtRef(h.root, 'ai/42-export', 'specs/007-export');
    expect(seal).not.toBe(round1Seal);
    const { fresh } = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(fresh.map((item) => item.decision)).toEqual([expect.objectContaining({ kind: 'spec-approval', hash: seal, round: 2 })]);
  });

  it('un cierre rechazado de la ronda 2 no habilita la ronda 2 aunque la 1 tenga uno aceptado', async () => {
    const gitlab = await board({ ...round2, runState: 'ended', closings: { ...round2.closings, '2': { run: 'r2', state: 'DONE', accepted: false, at: NOW.toISOString() } } });
    expect((await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW })).fresh).toEqual([]);
  });

  it.each(['rejected', 'revoked', 'expired'] as const)('Round 2 request %s: ninguna spec-approval', async (state) => {
    const gitlab = await board({ ...round2, requestState: state, runState: null });
    expect((await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW })).fresh).toEqual([]);
  });

  it('No active run, accepted closing: decide dos veces publica exactamente una spec-approval de la ronda 1', async () => {
    const gitlab = await board({});
    const first = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    const second = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(first.fresh.map((item) => item.decision)).toEqual([expect.objectContaining({ kind: 'spec-approval', round: 1 })]);
    expect(second.fresh).toEqual([]);
    expect([...(await readDecisions(h.root)).values()].filter((item) => item.kind === 'spec-approval')).toHaveLength(1);
  });
});

describe('3.7 — control apply rechaza una ronda vieja con stale_round', () => {
  it('Old spec cannot be approved during new authoring: sin nota approved-hash ni cambio de etiqueta', async () => {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42);
    const seal = await featureSealAtRef(h.root, 'ai/42-export', 'specs/007-export');
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-spec')]);
    h.use(gitlab);
    const { fresh } = await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    expect(fresh[0].decision.round).toBe(1);
    await updateRegistry(h.root, (entries) => {
      const entry = entries.get(42) as DispatchEntry;
      entries.set(42, { ...entry, round: 2, requestState: 'consumed', runState: 'running' });
    });
    gitlab.requests.length = 0;
    const ledgerBefore = await h.ledgerText();
    const result = await h.cli(['control', 'apply', '--approver', APPROVER, '--', 'aprobar', '42', seal.slice(0, 10)]);
    expect(result.code).toBe(1);
    expect(result.err + result.out).toContain('stale_round');
    expect(gitlab.issues.get(42)?.labels).toEqual(['ai::in-spec']);
    expect(gitlab.issues.get(42)?.notes.some((note) => note.body.includes('ai-hub:approved-hash='))).toBe(false);
    expect(writes(gitlab.requests)).toEqual([]);
    expect(await h.ledgerText()).toBe(ledgerBefore);
  });

  it.each([
    ['un run activo en la misma ronda', { runState: 'running' as const }],
    ['sin cierre aceptado', { closings: {} }],
  ])('misma ronda con %s también es stale_round', async (_name, overrides) => {
    await repo();
    commitFeatureOnBranch('ai/42-export', '007-export');
    await register(42);
    const seal = await featureSealAtRef(h.root, 'ai/42-export', 'specs/007-export');
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-spec')]);
    h.use(gitlab);
    await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: NOW });
    await updateRegistry(h.root, (entries) => entries.set(42, { ...(entries.get(42) as DispatchEntry), ...overrides }));
    const result = await h.cli(['control', 'apply', '--approver', APPROVER, '--', 'aprobar', '42', seal.slice(0, 10)]);
    expect(result.err + result.out).toContain('stale_round');
    expect(gitlab.issues.get(42)?.labels).toEqual(['ai::in-spec']);
  });
});
