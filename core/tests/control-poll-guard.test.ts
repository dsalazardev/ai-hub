import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pollVars, render } from '../src/control/enroll.js';
import { gitBashCandidates } from '../src/speckit/commands.js';

/** named-hermes-profiles 2.1 (hermes-control › The poll script stays quiet when its project is gone). */

function findShell(): string | null {
  const candidates = process.platform === 'win32' ? gitBashCandidates() : ['/bin/sh', 'sh'];
  for (const candidate of candidates) {
    if ((path.isAbsolute(candidate) && !existsSync(candidate)) || spawnSync(candidate, ['-c', 'echo ok'], { encoding: 'utf8' }).stdout?.trim() !== 'ok') {
      continue;
    }
    return candidate;
  }
  return null;
}

const shell = findShell();
let base: string;
let profileDir: string;
let repo: string;
let fakeBin: string;
let script: string;

async function install(): Promise<void> {
  const text = await render('hermes/control-poll.sh', repo, pollVars(profileDir, 'gato', 'gato-poll-demo'));
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, text);
}

function run(): { status: number | null; stdout: string } {
  // PATH mínimo: el npx falso y las utilidades del propio shell; ningún `ai-hub` global.
  const shellDir = shell && path.isAbsolute(shell) ? path.dirname(shell) : '/usr/bin';
  const usrBin = process.platform === 'win32' ? path.join(path.dirname(path.dirname(shell ?? '')), 'usr', 'bin') : '/bin';
  const env = { ...process.env, PATH: [fakeBin, shellDir, usrBin].join(path.delimiter) };
  const result = spawnSync(shell as string, [script.replace(/\\/g, '/')], { encoding: 'utf8', env });
  return { status: result.status, stdout: result.stdout };
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-poll-guard-'));
  profileDir = path.join(base, 'hermes', 'profiles', 'gato');
  repo = path.join(base, 'demo');
  fakeBin = path.join(base, 'bin');
  script = path.join(profileDir, 'scripts', 'control-poll.sh');
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(fakeBin, { recursive: true });
  await fs.writeFile(path.join(fakeBin, 'npx'), `#!/bin/sh\necho "$*" > '${path.join(fakeBin, 'npx.called').replace(/\\/g, '/')}'\n`, { mode: 0o755 });
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe.skipIf(shell === null)('guarda del script de poll (2.1)', () => {
  it('carpeta del proyecto vacía: un aviso con pausa y borrado, después silencio, siempre exit 0', async () => {
    await install();
    const first = run();
    expect(first.status).toBe(0);
    expect(first.stdout).toContain(repo.replace(/\\/g, '/'));
    expect(first.stdout).toContain('hermes -p gato cron pause gato-poll-demo');
    expect(first.stdout).toContain('hermes -p gato cron remove gato-poll-demo');
    for (let index = 0; index < 2; index += 1) {
      const next = run();
      expect(next.status).toBe(0);
      expect(next.stdout).toBe('');
    }
    expect(existsSync(path.join(profileDir, 'scripts', '.control-poll.sh.orphan-notified'))).toBe(true);
    expect(existsSync(path.join(fakeBin, 'npx.called'))).toBe(false);
  });

  it('el proyecto vuelve: la marca se retira y el poll corre', async () => {
    await install();
    run();
    await fs.mkdir(path.join(repo, 'node_modules', '.bin'), { recursive: true });
    await fs.writeFile(path.join(repo, 'node_modules', '.bin', 'ai-hub'), '#!/bin/sh\n', { mode: 0o755 });
    const back = run();
    expect(back.status).toBe(0);
    expect(existsSync(path.join(profileDir, 'scripts', '.control-poll.sh.orphan-notified'))).toBe(false);
    expect((await fs.readFile(path.join(fakeBin, 'npx.called'), 'utf8')).trim()).toBe('--no-install ai-hub control poll');
  });

  it('la plantilla renderizada no deja marcadores sin sustituir', async () => {
    await install();
    expect(await fs.readFile(script, 'utf8')).not.toMatch(/__AI_HUB_[A-Z]+__/);
  });
});
