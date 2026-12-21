import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { setOrchestrateDeps, type OrchestrateDeps } from '../src/cli/orchestrate.js';
import { runCli } from '../src/cli/run.js';
import { hostGit, runDispatcher, type DispatchEnv, type DispatchOutcome } from '../src/control/dispatch-engine.js';
import { isTaskPath, readRegistry, type DispatchEntry } from '../src/control/dispatch-registry.js';
import { removeTaskFile } from '../src/control/dispatch-task.js';
import { readRequests } from '../src/control/requests.js';
import { setControlDeps } from '../src/control/cli.js';
import { trackerFromHarness } from '../src/control/tracker.js';
import { setDeliveryDeps } from '../src/delivery/cli.js';
import { readState } from '../src/harness/state-store.js';
import { loadManifestContext } from '../src/manifest/manifest.js';
import type { DiscoveryDeps } from '../src/runner/discovery.js';
import { configHash, isolationPieces, recordIsolation, type ProviderHost } from '../src/runner/isolation.js';
import type { RunIndex } from '../src/runner/orchestrate.js';
import { BOT_ID, HUMAN_ID, fakeGitlab, type FakeGitlab } from './control-fake.js';
import { APPROVER, NOW, harness, type Harness } from './control-harness.js';

/**
 * Mundo de prueba del despachador (issue-driven-orchestration 10.x): consumidor real con control y despacho, repositorio
 * git real, tracker doble, proveedor de aislamiento doble con una verificación registrada, descubrimiento doble
 * (Claude Code 2.1.351) y un harness doble que escribe y confirma en el espacio aislado. El runner real
 * (`orchestrate run --task-file-consume`) corre en proceso. Ningún token real, Docker ni Hermes.
 */

export const SINCE = '2026-11-01T00:00:00.000Z';
export const IMAGE = 'ai-hub-probe:test';
export const DIGEST = 'sha256:0000000000000000000000000000000000000000000000000000000000000001';

export function git(root: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

export const discovery: DiscoveryDeps = {
  resolveBinary: async (binary) => (binary === 'claude' ? '/fake/claude' : null),
  emptyDir: async () => path.join(os.tmpdir(), 'ai-hub-probe-vacio'),
  run: async (_command, args) => (args[0] === '--version' ? { exitCode: 0, stdout: '2.1.351 (Claude Code)', started: true } : { exitCode: 0, stdout: '{"loggedIn": true}', started: true }),
};

export const provider: ProviderHost = {
  version: async () => '29.0.0',
  imageDigest: async () => DIGEST,
  harnessVersion: async () => '2.1.351',
  runInside: async () => ({ exit: 1, output: '' }),
  harnessCommand: (_config, input) => ({ command: input.binary, args: input.args }),
};

/** Lo que el harness doble hace en una ronda: archivos a confirmar y el cierre. */
export interface AgentTurn {
  files?: Record<string, string>;
  /** Deja archivos sin confirmar (D9: uncommitted_changes). */
  dirty?: Record<string, string>;
  state: string;
  artifact?: string;
  reason?: string;
}

export interface World {
  h: Harness;
  gitlab: FakeGitlab;
  now: Date;
  launched: string[][];
  turns: AgentTurn[];
  tasks: string[];
  pushes: string[];
  alive: boolean;
  /** Una invocación del despachador; si lanzó, ejecuta el runner en proceso (salvo `runLaunch: false`). */
  dispatch(options?: { runLaunch?: boolean }): Promise<DispatchOutcome>;
  entry(iid: number): Promise<DispatchEntry>;
  reply(...words: string[]): Promise<{ code: number; out: string; err: string }>;
  /** decide + preaprobadas: lo que hace el poll del plano de control. */
  poll(): Promise<void>;
  index(): Promise<Record<string, RunIndex>>;
  runLast(extra?: Partial<OrchestrateDeps>): Promise<{ code: number; out: string; err: string }>;
  /** Sustituye piezas del entorno del despachador (git, entrega, aislamiento). */
  overrides: Partial<DispatchEnv>;
  dispose(): Promise<void>;
}

export async function world(
  options: {
    expire?: 'block' | 'notify';
    labels?: 'withhold' | 'unprotected';
    issues?: Parameters<typeof fakeGitlab>[0];
    maxRounds?: number;
    /** `manifest.delivery.base` (12.11: la rama destino del draft); `null` lo omite. Por defecto `main`. */
    deliveryBase?: string | null;
  } = {},
): Promise<World> {
  const h = await harness();
  await h.consumer({ ...(options.expire ? { expire: options.expire } : {}), ...(options.labels ? { labels: options.labels } : {}) });
  await fs.appendFile(
    path.join(h.root, 'manifest.yaml'),
    [
      '  dispatch:',
      '    enabled: true',
      `    since: "${SINCE}"`,
      ...(options.maxRounds ? [`    maxRounds: ${options.maxRounds}`] : []),
      '    isolation:',
      '      provider: docker',
      `      image: ${IMAGE}`,
      ...(options.deliveryBase === null ? [] : ['delivery:', `  base: ${options.deliveryBase ?? 'main'}`]),
      '',
    ].join('\n'),
  );
  fsSync.appendFileSync(path.join(h.root, '.gitignore'), '\n.worktrees/\n');
  // El lock de sync confirmado está al día, como en un consumidor real: un sync en el worktree no lo cambia.
  const synced = await h.cli(['sync']);
  expect(synced.code, synced.out + synced.err).toBe(0);
  git(h.root, 'init', '-q', '-b', 'main');
  git(h.root, 'add', '-A');
  git(h.root, 'commit', '-q', '-m', 'base');
  const manifest = (await loadManifestContext(h.root)).manifest;
  const config = manifest.control!.dispatch!.isolation!;
  const pieces = isolationPieces(config, DIGEST);
  await recordIsolation(h.root, {
    harness: 'claude',
    harnessVersion: '2.1.351',
    provider: 'docker',
    providerVersion: '29.0.0',
    pieces,
    configHash: configHash(pieces),
    verified: true,
    failed: null,
    probes: {},
    at: NOW.toISOString(),
  });
  const gitlab = fakeGitlab(options.issues ?? []);
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-ws-parent-'));
  const w: World = {
    h,
    gitlab,
    now: new Date(NOW.getTime() + 3_600_000),
    launched: [],
    turns: [],
    tasks: [],
    pushes: [],
    alive: false,
    async dispatch(opts = {}) {
      const current = (await loadManifestContext(h.root)).manifest;
      const env: DispatchEnv = {
        root: h.root,
        manifest: current,
        now: w.now,
        tracker: await trackerFromHarness(h.root, current, gitlab.fetch),
        git: hostGit,
        isolation: async () => ({ verified: true }),
        context: async () => ({ ok: true, identity: {} as never }),
        project: async (worktree) => {
          const code = await runCli(['sync'], { cwd: worktree, io: { out: () => undefined, err: () => undefined } });
          return { ok: code === 0, detail: `sync ${code}` };
        },
        launch: (argv) => {
          w.launched.push(argv);
          return { pid: 999_999 };
        },
        deliver: async (iid) => {
          const result = await h.cli(['delivery', 'open', String(iid)]);
          const last = result.out.trim().split('\n').at(-1) ?? '{}';
          return JSON.parse(last) as { ok: boolean; reason: string | null; changeRequest: number | null };
        },
        alive: () => w.alive,
        host: 'test-host',
        ...w.overrides,
      };
      setDeliveryDeps({
        trackerFetch: gitlab.fetch,
        push: (_worktree, branch) => {
          w.pushes.push(branch);
          return { ok: true, detail: 'push aceptado' };
        },
      });
      const before = w.launched.length;
      const outcome = await runDispatcher(env);
      if (opts.runLaunch !== false && w.launched.length > before) {
        const result = await w.runLast();
        if (process.env.AIHUB_DEBUG) console.log("RUNNER", result);
        expect(result.code, result.out + result.err).toBeLessThanOrEqual(1);
      }
      return outcome;
    },
    overrides: {},
    async runLast(extra = {}) {
      const argv = w.launched.at(-1)!;
      setOrchestrateDeps({
        discovery,
        provider,
        workspaceParent: parent,
        lockFresh: async () => true,
        now: () => w.now,
        ...extra,
        launch: extra.launch ?? (async ({ cwd, run, task }) => {
          w.tasks.push(task);
          const turn = w.turns.shift();
          if (turn === undefined) {
            return { phase: 'started', ok: false, output: '', reason: 'sin turno' };
          }
          for (const [file, text] of Object.entries(turn.files ?? {})) {
            fsSync.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
            fsSync.writeFileSync(path.join(cwd, file), text);
          }
          if (Object.keys(turn.files ?? {}).length > 0) {
            git(cwd, 'add', '--', ...Object.keys(turn.files ?? {}));
            git(cwd, 'commit', '-q', '-m', `ronda ${run}`);
          }
          for (const [file, text] of Object.entries(turn.dirty ?? {})) {
            fsSync.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
            fsSync.writeFileSync(path.join(cwd, file), text);
          }
          return { phase: 'completed', ok: true, output: `trabajo\nAI-HUB-STATUS: ${turn.state} | artifact=${turn.artifact ?? '-'} | run=${run} | reason=${turn.reason ?? 'ok'}` };
        }),
      });
      try {
        return await h.cli(argv);
      } finally {
        setOrchestrateDeps({});
      }
    },
    async entry(iid) {
      const registry = await readRegistry(h.root);
      if (!registry.ok) {
        throw new Error(registry.detail);
      }
      return registry.entries.get(iid) as DispatchEntry;
    },
    async reply(...words) {
      h.use(gitlab, w.now);
      return h.cli(['control', 'apply', '--approver', APPROVER, '--', ...words]);
    },
    async poll() {
      const { runDecide } = await import('../src/control/decide.js');
      const { applyPreapproved } = await import('../src/control/apply.js');
      await runDecide(h.root, { online: true, trackerFetch: gitlab.fetch, now: w.now });
      await applyPreapproved(h.root, { trackerFetch: gitlab.fetch, now: w.now });
    },
    async index() {
      return (await readState<RunIndex>(h.root, 'execution-index')).records;
    },
    async dispose() {
      setControlDeps({});
      setOrchestrateDeps({});
      setDeliveryDeps({});
      await fs.rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      // Los task files viven en el temporal real del sistema (ruta determinista): un mundo que termina a mitad de una
      // ronda no deja los suyos. Solo se borran rutas con la forma de un task file del registro de este mundo.
      const records = await readState<Partial<DispatchEntry>>(h.root, 'dispatch').then((state) => Object.values(state.records), () => []);
      for (const record of records) {
        for (const file of [record?.taskPath, record?.draft?.taskPath]) {
          if (isTaskPath(file)) {
            await removeTaskFile(file).catch(() => undefined);
          }
        }
      }
      await h.dispose();
    },
  };
  return w;
}

/** Prefijo del hash de la petición abierta de una issue (lo que la persona copia del mensaje). */
export async function requestPrefix(root: string, iid: number): Promise<string> {
  const open = Object.values(await readRequests(root)).filter((item) => item.iid === iid && item.status === 'pending');
  expect(open).toHaveLength(1);
  return open[0].id.slice(0, 10);
}

export function humanNote(w: World, iid: number, body: string): void {
  const issue = w.gitlab.issues.get(iid)!;
  issue.notes.push({ id: 5000 + issue.notes.length, body, authorId: HUMAN_ID });
}

export { BOT_ID, HUMAN_ID };
