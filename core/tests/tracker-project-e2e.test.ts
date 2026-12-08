import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../src/cli/args.js';
import { cmdInit } from '../src/cli/onboarding.js';
import { createContext } from '../src/cli/run.js';
import type { AssistantPrompts } from '../src/cli/assistant.js';
import type { CliIO } from '../src/cli/types.js';
import { runEnroll, PROFILE } from '../src/control/enroll.js';
import { HEALTH_NOTICE_FILE } from '../src/control/health.js';
import { runPoll, type PollHost } from '../src/control/poll.js';
import { setTrackerSleep } from '../src/control/tracker.js';
import { harnessChildEnv } from '../src/env/exec.js';
import { parseDotenv } from '../src/env/dotenv.js';
import { gitBashCandidates } from '../src/speckit/commands.js';
import { fakeGitlab, type FakeGitlab } from './control-fake.js';
import { APPROVER, NOW, harness, type Harness } from './control-harness.js';
import { BOT_TOKEN, CHANNEL, fakeHermes, noHermesHost, type FakeHermes } from './control-onboarding-fake.js';
import { fakeRunner } from './speckit-fake.js';

/**
 * tracker-project-path 10.1: un consumidor temporal de punta a punta con el tracker grabado (GitLab falso y un servidor
 * HTTP local para las recetas) y el Hermes falso. Ningún servicio real, ningún `.env` real.
 */

const CORE = fileURLToPath(new URL('..', import.meta.url));
const SET_PROJECT = 'ai-hub tracker set-project <ruta>';
const TOKEN = 'AIHUB_E2E_TOKEN_SENTINEL_31c0';

let h: Harness;
let hermes: FakeHermes;
let gitlab: FakeGitlab;
let server: http.Server;
let requests: string[];
let trackerUrl: string;

beforeEach(async () => {
  h = await harness({ dirName: 'consumer' });
  setTrackerSleep(async () => undefined);
  gitlab = fakeGitlab([]);
  requests = [];
  server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  trackerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  setTrackerSleep(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await h.dispose();
});

/** `init` interactivo: destinos, perfil, scripts, idea vacía, confirmar y el paso del tracker con `tracker`. */
async function interactiveInit(tracker: string[]): Promise<{ code: number; out: string }> {
  await fs.writeFile(path.join(h.root, 'package.json'), JSON.stringify({ name: 'demo' }));
  const out: string[] = [];
  const io: CliIO = { out: (line) => out.push(line), err: (line) => out.push(line) };
  const ctx = await createContext(h.root, io, fakeRunner().run);
  const replies: Array<unknown> = [['claude'], 'full', ['py', 'sh', 'ps'], 'sh', '', true, ...tracker];
  let index = 0;
  const next = (): unknown => (index < replies.length ? replies[index++] : null);
  const text = async (): Promise<string | null> => {
    const reply = next();
    return typeof reply === 'string' ? reply : null;
  };
  const prompts: AssistantPrompts = {
    intro: () => undefined,
    note: () => undefined,
    multiselect: async () => {
      const reply = next();
      return Array.isArray(reply) ? (reply as string[]) : null;
    },
    select: text,
    text,
    confirm: async () => next() === true,
    password: text,
  };
  const code = await cmdInit(parseArgs([]), { ...ctx, interactive: true, assistantPrompts: prompts, controlHost: noHermesHost(h.root) });
  return { code, out: out.join('\n') };
}

/** Bloque de control y perfil de Hermes completo (como lo deja el paso de control), con el lock re-sellado. */
async function connectControl(): Promise<void> {
  await fs.appendFile(
    path.join(h.root, 'manifest.yaml'),
    ['control:', '  approvers:', `    - "${APPROVER}"`, `  channelId: "${CHANNEL}"`, '  ttlHours: 24', '  expire: block', ''].join('\n'),
  );
  expect((await h.cli(['sync'])).code).toBe(0);
  hermes = await fakeHermes(h.root);
  const initial = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
  expect(initial.code, initial.lines.join('\n')).toBe(0);
  await fs.appendFile(
    path.join(hermes.home, 'profiles', PROFILE, '.env'),
    [`DISCORD_BOT_TOKEN=${BOT_TOKEN}`, `DISCORD_ALLOWED_USERS=${APPROVER}`, `DISCORD_ALLOWED_CHANNELS=${CHANNEL}`, `DISCORD_HOME_CHANNEL=${CHANNEL}`, ''].join('\n'),
  );
}

function pollHost(): PollHost {
  return { cronJobs: async () => ['otro-job'], pause: async () => true, resume: async () => true, gatewayStarting: async () => false };
}

const poll = () => runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: pollHost() });

function findBash(): string | null {
  const candidates = process.platform === 'win32' ? gitBashCandidates() : ['/bin/bash', 'bash'];
  for (const candidate of candidates) {
    if ((path.isAbsolute(candidate) && !existsSync(candidate)) || spawnSync(candidate, ['-c', 'echo ok'], { encoding: 'utf8' }).stdout?.trim() !== 'ok') {
      continue;
    }
    return candidate;
  }
  return null;
}
const bash = findBash();

/** La receta bash publicada «Issues abiertas del proyecto», con el entorno de `ai-hub env exec`. */
async function publishedRecipe(): Promise<{ status: number | null; output: string }> {
  const skill = await fs.readFile(path.join(CORE, 'skills', 'shared', 'gitlab-workflow', 'SKILL.md'), 'utf8');
  const section = skill.slice(skill.indexOf('Issues abiertas del proyecto:'));
  const line = section.split(/\r?\n/).find((candidate) => candidate.includes("ai-hub env exec -- bash -c '")) ?? '';
  const inner = line.slice(line.indexOf("bash -c '") + "bash -c '".length, line.lastIndexOf("'"));
  const prepared = await harnessChildEnv(h.root, { ...process.env });
  if ('error' in prepared) {
    throw new Error(prepared.error);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(bash ?? 'bash', ['-c', inner], { cwd: h.root, env: prepared.env, shell: false });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, output }));
  });
}

const noticeFile = (): string => path.join(h.root, ...HEALTH_NOTICE_FILE.split('/'));
const trackerRow = (out: string): string => out.split('\n').find((line) => line.includes('tracker:project')) ?? '';

describe('10.1 — tracker-project-path de punta a punta', () => {
  it.skipIf(bash === null)('(a) init con proyecto: check 0, poll silencioso, .env de dos claves y receta a grp%2Fdemo', async () => {
    const init = await interactiveInit(['s', trackerUrl, TOKEN, 'grp/demo', '']);
    expect(init.code, init.out).toBe(0);
    expect(init.out).toContain('ai-hub-integration: name=tracker state=completada');
    expect(Object.keys(parseDotenv(await fs.readFile(path.join(h.root, '.ai-hub', '.env'), 'utf8'))).sort()).toEqual(['GITLAB_TOKEN', 'GITLAB_URL']);
    await connectControl();
    const check = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(check.code, check.lines.join('\n')).toBe(0);
    expect(check.lines.join('\n')).toContain('tracker:project');
    expect(await poll()).toEqual({ code: 0, lines: [] });
    const recipe = await publishedRecipe();
    expect(recipe.status, recipe.output).toBe(0);
    expect(requests).toEqual(['/api/v4/projects/grp%2Fdemo/issues?state=opened&per_page=100']);
    expect(`${init.out}\n${check.lines.join('\n')}\n${recipe.output}`).not.toContain(TOKEN);
  }, 300_000);

  it.skipIf(bash === null)('(b) sin proyecto: pendiente, check 1, un aviso en tres polls, receta parada; set-project lo repara', async () => {
    const init = await interactiveInit(['s', trackerUrl, TOKEN, '']);
    expect(init.code, init.out).toBe(0);
    expect(init.out).toContain(`ai-hub-integration: name=tracker state=pendiente stage=tracker-project action=${SET_PROJECT}`);
    await connectControl();
    const check = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(check.code).toBe(1);
    expect(check.missing).toContain('tracker:project');
    const runs = [await poll(), await poll(), await poll()];
    expect(runs.map((run) => run.code)).toEqual([0, 0, 0]);
    expect(runs.flatMap((run) => run.lines)).toHaveLength(1);
    expect(runs[0].lines.join('\n')).toContain(SET_PROJECT);
    expect(gitlab.requests).toEqual([]);
    const stopped = await publishedRecipe();
    expect(stopped.status).not.toBe(0);
    expect(stopped.output).toContain(SET_PROJECT);
    expect(requests).toEqual([]);

    const set = await h.cli(['tracker', 'set-project', 'grp/demo']);
    expect(set.code, set.err).toBe(0);
    expect(await poll()).toEqual({ code: 0, lines: [] });
    await expect(fs.access(noticeFile())).rejects.toThrow();
    const doctor = await h.cli(['doctor']);
    expect(trackerRow(doctor.out)).toMatch(/\[OK\]\s+tracker:project: ruta del proyecto desde manifest\.tracker\.project$/);
    expect(doctor.out).not.toMatch(/\[FAIL\]\s+(tracker|env|lock)/);
    expect((await runEnroll(h.root, { mode: 'check', host: hermes.host })).code).toBe(0);
  }, 300_000);
});
