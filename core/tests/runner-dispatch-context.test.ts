import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli/run.js';
import { loadManifest } from '../src/manifest/manifest.js';
import { verifyCanonicalContext } from '../src/runner/execution.js';
import { fakeRunner } from './speckit-fake.js';
import { harness, type Harness } from './control-harness.js';

/**
 * issue-driven-orchestration 1.4: un clon de la rama de un consumidor recién instalado lleva `.specify/` (versionado)
 * pero no las proyecciones de los destinos, que `init` ignora en `.gitignore`. El contexto canónico falla con
 * `projection_missing` hasta que se ejecuta `ai-hub sync` dentro del clon. Fija el resultado medido.
 */

let h: Harness;
let clone: string;

beforeEach(async () => {
  h = await harness();
  clone = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-clone-'));
});

afterEach(async () => {
  await h.dispose();
  await fs.rm(clone, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  }
  return result.stdout;
}

describe('1.4 — contexto canónico en un clon de la rama', () => {
  it('el clon lleva .specify/ pero no las proyecciones: projection_missing en cada destino; tras sync en el clon, pasa', { timeout: 120_000 }, async () => {
    await h.consumer();
    git(h.root, 'init', '-q', '-b', 'main');
    git(h.root, 'add', '-A');
    git(h.root, 'commit', '-q', '-m', 'base');
    await fs.rm(clone, { recursive: true, force: true });
    git(os.tmpdir(), 'clone', '-q', '--no-hardlinks', h.root, clone);
    const tracked = git(clone, 'ls-files').split('\n');
    expect(tracked).toContain('.specify/memory/constitution.md');
    expect(tracked).toContain('manifest.yaml');
    expect(tracked.some((file) => file.startsWith('.claude/'))).toBe(false);
    const manifest = await loadManifest(h.root);
    for (const target of manifest.targets) {
      expect(await verifyCanonicalContext({ worktree: clone, project: manifest.project.id, target })).toMatchObject({ ok: false, reason: 'projection_missing' });
    }
    const io = { out: () => undefined, err: () => undefined };
    expect(await runCli(['sync'], { cwd: clone, io, exec: fakeRunner().run })).toBe(0);
    const ok = await verifyCanonicalContext({ worktree: clone, project: manifest.project.id, target: 'claude' });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });
});
