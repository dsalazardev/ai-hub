import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { runCli, createContext } from '../src/cli/run.js';
import { parseArgs } from '../src/cli/args.js';
import { cmdInit, declareTracker, trackerEnvMissing } from '../src/cli/onboarding.js';
import { runTrackerStep, type AssistantPrompts } from '../src/cli/assistant.js';
import {
  parseRemote,
  PROJECT_QUESTION,
  PROJECT_VERIFY_OFFER,
  remoteDefault,
  setProjectVerifyFetch,
} from '../src/cli/tracker-project.js';
import type { FetchLike } from '../src/env/doctor.js';
import { parseDotenv } from '../src/env/dotenv.js';
import type { CliIO } from '../src/cli/types.js';
import { fakeRunner } from './speckit-fake.js';
import { gitUnavailable, runGit } from './git.js';

/**
 * tracker-project-path, grupos 4-7: nombres declarados, `declareTracker` con proyecto, la pregunta del proyecto en el
 * paso del tracker (remoto, reintento, verificación, `.env` existente), `--tracker-project` y `tracker set-project`.
 * Ninguna prueba toca la red: la verificación usa un `fetch` grabado y `git` solo lee un repositorio temporal.
 */

const SENTINEL = 'AIHUB_TEST_SENTINEL_5be2d0c4';
const URL_KEYS = `GITLAB_URL=https://gitlab.example.test\nGITLAB_TOKEN=${SENTINEL}\n`;
const SET_PROJECT = 'ai-hub tracker set-project <ruta>';
const GIT = gitUnavailable();
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

let root: string;

function capture(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line) => out.push(line), err: (line) => err.push(line) }, out, err };
}

async function cli(argv: string[], cwd = root): Promise<{ code: number; out: string; err: string; text: string }> {
  const sink = capture();
  const code = await runCli(argv, { cwd, io: sink.io, exec: fakeRunner().run });
  const out = sink.out.join('\n');
  const err = sink.err.join('\n');
  return { code, out, err, text: `${out}\n${err}` };
}

async function initConsumer(): Promise<void> {
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'demo' }));
  const result = await cli(['init', '--preset-only', '--yes']);
  expect(result.code, result.err).toBe(0);
}

const manifestFile = (dir = root): string => path.join(dir, 'manifest.yaml');
const lockFile = (dir = root): string => path.join(dir, 'sync.lock.json');
const envFile = (dir = root): string => path.join(dir, '.ai-hub', '.env');

async function writeEnv(text: string): Promise<void> {
  await fs.mkdir(path.dirname(envFile()), { recursive: true });
  await fs.writeFile(envFile(), text, 'utf8');
}

/** Añade un bloque `tracker` a mano y re-sella el lock. */
async function appendTracker(block: string): Promise<void> {
  await fs.appendFile(manifestFile(), block);
  expect((await cli(['sync'])).code).toBe(0);
}

async function trackerBlock(dir = root): Promise<Record<string, unknown> | undefined> {
  return (parseYaml(await fs.readFile(manifestFile(dir), 'utf8')) as { tracker?: Record<string, unknown> }).tracker;
}

async function lockSealed(dir = root): Promise<void> {
  const lock = await cli(['sync', '--check-lock'], dir);
  expect(lock.code, lock.text).toBe(0);
}

function scripted(replies: Array<string | null>): { prompts: AssistantPrompts; asked: string[] } {
  const asked: string[] = [];
  let index = 0;
  const next = (message: string): string | null => {
    asked.push(message);
    return index < replies.length ? replies[index++] : null;
  };
  return {
    prompts: {
      intro: () => undefined,
      note: () => undefined,
      multiselect: async () => null,
      select: async () => null,
      text: async (message) => next(message),
      confirm: async () => null,
      password: async (message) => next(message),
    },
    asked,
  };
}

async function trackerStep(replies: Array<string | null>) {
  const sink = capture();
  const ctx = await createContext(root, sink.io, fakeRunner().run);
  const script = scripted(replies);
  const report = await runTrackerStep(script.prompts, ctx);
  return { report, asked: script.asked, text: `${sink.out.join('\n')}\n${sink.err.join('\n')}` };
}

function recordedFetch(status: number, body: unknown = {}): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url) => {
      calls.push(url);
      return { status, json: async () => body };
    },
  };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-tproject-'));
});

afterEach(async () => {
  setProjectVerifyFetch(null);
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('4.2 — las claves que faltan se juzgan con los nombres declarados', () => {
  it('TRACKER_BASE / TRACKER_PAT: nada falta en el paso ni en --declare-tracker', async () => {
    await initConsumer();
    await appendTracker('tracker:\n  kind: gitlab\n  urlEnv: TRACKER_BASE\n  tokenEnv: TRACKER_PAT\n');
    await writeEnv(`TRACKER_BASE=https://gitlab.example.test\nTRACKER_PAT=${SENTINEL}\n`);
    expect(await trackerEnvMissing(root)).toEqual([]);
    const flags = await cli(['init', '--preset-only', '--yes', '--declare-tracker']);
    expect(flags.code).toBe(0);
    expect(flags.text).not.toMatch(/falta en \.ai-hub\/\.env/);
    expect(flags.text).toContain('ai-hub-integration: name=tracker state=pendiente stage=tracker-project');
    const step = await trackerStep(['s', null]);
    expect(step.text).not.toContain('edítalo a mano');
    expect(step.asked.some((message) => message.startsWith(PROJECT_QUESTION))).toBe(true);
    expect(`${flags.text}\n${step.text}`).not.toContain(SENTINEL);
  }, 120_000);
});

describe('4.3 — declareTracker con proyecto', () => {
  it('un bloque nuevo lleva el proyecto y sella el lock', async () => {
    await initConsumer();
    expect((await declareTracker(root, undefined, { project: 'grp/demo' })).state).toBe('declared');
    expect(await trackerBlock()).toEqual({ kind: 'gitlab', urlEnv: 'GITLAB_URL', tokenEnv: 'GITLAB_TOKEN', project: 'grp/demo' });
    await lockSealed();
  }, 120_000);

  it('un bloque con nombres propios gana solo project; una segunda llamada no cambia ningún byte', async () => {
    await initConsumer();
    await appendTracker('tracker:\n  kind: gitlab\n  urlEnv: MY_URL\n  tokenEnv: MY_TOKEN\n');
    const before = await fs.readFile(manifestFile(), 'utf8');
    expect((await declareTracker(root, undefined, { project: 'grp/demo' })).state).toBe('updated');
    expect(await fs.readFile(manifestFile(), 'utf8')).toBe(`${before}  project: grp/demo\n`);
    await lockSealed();
    const sealed = [await fs.readFile(manifestFile()), await fs.readFile(lockFile())];
    expect((await declareTracker(root, undefined, { project: 'grp/demo' })).state).toBe('kept');
    expect([await fs.readFile(manifestFile()), await fs.readFile(lockFile())]).toEqual(sealed);
    await lockSealed();
  }, 120_000);
});

describe('5.1 — el remoto de git sugiere el proyecto', () => {
  it.each([
    ['https://gitlab.example.com/grupo/sub/proyecto.git', 'gitlab.example.com', 'grupo/sub/proyecto'],
    ['https://user:secret@GitLab.Example.com:8443/grupo/proyecto/', 'gitlab.example.com', 'grupo/proyecto'],
    ['ssh://git@gitlab.example.com:2222/grupo/proyecto.git', 'gitlab.example.com', 'grupo/proyecto'],
    ['git@gitlab.example.com:grupo/sub/proyecto.git', 'gitlab.example.com', 'grupo/sub/proyecto'],
  ])('%s', (remote, host, project) => {
    expect(parseRemote(remote)).toEqual({ host, path: project });
  });

  it('una cadena que no es un remoto no da nada', () => {
    expect(parseRemote('no es un remoto')).toBeNull();
  });

  it('sin repositorio no hay sugerencia', () => {
    expect(remoteDefault(root, 'https://gitlab.example.com')).toBeNull();
  });

  it.skipIf(GIT !== null)('repositorio sin remoto, host distinto y host igual', () => {
    runGit(['init', '-q'], root);
    expect(remoteDefault(root, 'https://gitlab.example.com')).toBeNull();
    runGit(['remote', 'add', 'origin', 'git@otro.example.com:grupo/proyecto.git'], root);
    expect(remoteDefault(root, 'https://gitlab.example.com')).toBeNull();
    runGit(['remote', 'set-url', 'origin', 'git@GitLab.example.com:grupo/proyecto.git'], root);
    expect(remoteDefault(root, 'https://gitlab.example.com:8443')).toBe('grupo/proyecto');
  });
});

describe('5.2 — la pregunta del proyecto en el paso del tracker', () => {
  beforeEach(async () => {
    await initConsumer();
  }, 120_000);

  it('una respuesta inválida se rechaza con la regla y se vuelve a preguntar', async () => {
    const step = await trackerStep(['s', 'https://gitlab.example.test', SENTINEL, '/grupo/proyecto.git', 'grupo/proyecto', '']);
    expect(step.report?.state).toBe('completada');
    expect(step.asked.filter((message) => message.startsWith(PROJECT_QUESTION))).toHaveLength(2);
    expect(step.text).toContain('leading_or_trailing_slash');
    expect((await trackerBlock())?.project).toBe('grupo/proyecto');
    expect(Object.keys(parseDotenv(await fs.readFile(envFile(), 'utf8'))).sort()).toEqual(['GITLAB_TOKEN', 'GITLAB_URL']);
    expect(step.text).not.toContain(SENTINEL);
  }, 120_000);

  it.skipIf(GIT !== null)('el remoto del mismo host se acepta con Enter', async () => {
    runGit(['init', '-q'], root);
    runGit(['remote', 'add', 'origin', 'https://gitlab.example.test/grp/demo.git'], root);
    const step = await trackerStep(['s', 'https://gitlab.example.test', SENTINEL, '', '']);
    expect(step.asked.some((message) => message.includes('Enter = grp/demo'))).toBe(true);
    expect(step.report?.state).toBe('completada');
    expect((await trackerBlock())?.project).toBe('grp/demo');
  }, 120_000);

  it('saltar el proyecto: .env escrito, bloque sin project y pendiente con set-project', async () => {
    const step = await trackerStep(['s', 'https://gitlab.example.test', SENTINEL, '']);
    expect(step.report).toMatchObject({ state: 'pendiente', stage: 'tracker-project', action: SET_PROJECT });
    expect(await trackerBlock()).toEqual({ kind: 'gitlab', urlEnv: 'GITLAB_URL', tokenEnv: 'GITLAB_TOKEN' });
    expect(await fs.readFile(envFile(), 'utf8')).toContain('GITLAB_URL=');
    expect(step.asked).not.toContain(PROJECT_VERIFY_OFFER);
    await lockSealed();
  }, 120_000);

  it('cancelar en la pregunta del proyecto no escribe nada', async () => {
    const before = [await fs.readFile(manifestFile()), await fs.readFile(lockFile())];
    const step = await trackerStep(['s', 'https://gitlab.example.test', SENTINEL, null]);
    expect(step.report?.state).toBe('no-solicitada');
    expect(await fs.access(envFile()).then(() => true, () => false)).toBe(false);
    expect([await fs.readFile(manifestFile()), await fs.readFile(lockFile())]).toEqual(before);
  }, 120_000);

  it('init interactivo con el proyecto saltado sale 0 y nombra set-project en la línea de estado', async () => {
    // Fuera de root, que ya tiene manifest.yaml: dentro, el asistente preguntaría por la raíz.
    const fresh = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-tproject-init-'));
    const dir = path.join(fresh, 'consumer');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    const sink = capture();
    const ctx = await createContext(dir, sink.io, fakeRunner().run);
    const replies: Array<unknown> = [['claude'], 'full', ['py', 'sh', 'ps'], 'sh', '', true, 's', 'https://gitlab.example.test', SENTINEL, ''];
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
    const noHermes = { platform: process.platform, env: { PATH: '' }, home: dir, cwd: dir, exec: fakeRunner().run, exists: async () => false };
    const code = await cmdInit(parseArgs([]), { ...ctx, interactive: true, assistantPrompts: prompts, controlHost: noHermes });
    const out = `${sink.out.join('\n')}\n${sink.err.join('\n')}`;
    expect(code, out).toBe(0);
    expect(out).toContain(`ai-hub-integration: name=tracker state=pendiente stage=tracker-project action=${SET_PROJECT}`);
    expect(out).not.toContain(SENTINEL);
    await fs.rm(fresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 180_000);
});

describe('5.3 — verificación opcional en el paso', () => {
  beforeEach(async () => {
    await initConsumer();
  }, 120_000);

  it('rechazar la oferta no hace ninguna petición', async () => {
    const probe = recordedFetch(200, { path_with_namespace: 'Grp/Demo' });
    setProjectVerifyFetch(probe.fetch);
    const step = await trackerStep(['s', 'https://gitlab.example.test', SENTINEL, 'grp/demo', '']);
    expect(probe.calls).toEqual([]);
    expect(step.report?.state).toBe('completada');
    expect((await trackerBlock())?.project).toBe('grp/demo');
  }, 120_000);

  it('200 guarda la ruta canónica del tracker', async () => {
    const probe = recordedFetch(200, { path_with_namespace: 'Grp/Demo' });
    setProjectVerifyFetch(probe.fetch);
    const step = await trackerStep(['s', 'https://gitlab.example.test', SENTINEL, 'grp/demo', 's']);
    expect(probe.calls).toEqual(['https://gitlab.example.test/api/v4/projects/grp%2Fdemo']);
    expect(step.report?.state).toBe('completada');
    expect((await trackerBlock())?.project).toBe('Grp/Demo');
    expect(step.text).not.toContain(SENTINEL);
  }, 120_000);

  it.each([
    ['401', recordedFetch(401).fetch, 'HTTP 401'],
    ['404', recordedFetch(404).fetch, 'HTTP 404'],
    [
      'timeout',
      (async () => {
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      }) as FetchLike,
      'sin respuesta en 10 s',
    ],
  ])('%s: aviso, valor escrito guardado y completada', async (_label, fetch, reason) => {
    setProjectVerifyFetch(fetch);
    const step = await trackerStep(['s', 'https://gitlab.example.test', SENTINEL, 'grp/demo', 's']);
    expect(step.report?.state).toBe('completada');
    expect(step.text).toContain(reason);
    expect(step.text).toContain('se guarda tal como lo escribiste');
    expect((await trackerBlock())?.project).toBe('grp/demo');
    expect(step.text).not.toContain(SENTINEL);
  }, 120_000);
});

describe('5.4 — un .env existente se completa sin tocarlo', () => {
  beforeEach(async () => {
    await initConsumer();
    await writeEnv(URL_KEYS);
  }, 120_000);

  it('tracker declarado sin proyecto: solo la pregunta, manifiesto escrito y .env byte a byte', async () => {
    await appendTracker('tracker:\n  kind: gitlab\n  urlEnv: GITLAB_URL\n  tokenEnv: GITLAB_TOKEN\n');
    const env = await fs.readFile(envFile());
    const step = await trackerStep(['s', 'grp/demo', '']);
    expect(step.report?.state).toBe('completada');
    expect(step.asked.some((message) => message.startsWith('URL de tu GitLab'))).toBe(false);
    expect(step.asked.some((message) => message.startsWith('Token personal'))).toBe(false);
    expect((await trackerBlock())?.project).toBe('grp/demo');
    expect(await fs.readFile(envFile())).toEqual(env);
    await lockSealed();
  }, 120_000);

  it('sin bloque: se declara, se pregunta el proyecto y el .env no cambia', async () => {
    const env = await fs.readFile(envFile());
    const step = await trackerStep(['s', 'grp/demo', '']);
    expect(step.report?.state).toBe('completada');
    expect(await trackerBlock()).toEqual({ kind: 'gitlab', urlEnv: 'GITLAB_URL', tokenEnv: 'GITLAB_TOKEN', project: 'grp/demo' });
    expect(await fs.readFile(envFile())).toEqual(env);
    await lockSealed();
  }, 120_000);

  it('rechazar la pregunta deja pendiente con set-project', async () => {
    await appendTracker('tracker:\n  kind: gitlab\n  urlEnv: GITLAB_URL\n  tokenEnv: GITLAB_TOKEN\n');
    const env = await fs.readFile(envFile());
    const step = await trackerStep(['s', '']);
    expect(step.report).toMatchObject({ state: 'pendiente', action: SET_PROJECT });
    expect(await fs.readFile(envFile())).toEqual(env);
  }, 120_000);
});

describe('5.5 — gate de acoplamiento sobre la pregunta', () => {
  it('la pregunta del proyecto no contiene términos de dominio', async () => {
    const rules = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'core', 'engine', 'coupling.json'), 'utf8')) as { terms: string[] };
    const question = `${PROJECT_QUESTION} ${PROJECT_VERIFY_OFFER}`.toLowerCase();
    expect(rules.terms.filter((term) => question.includes(term))).toEqual([]);
    expect(PROJECT_QUESTION).toContain('grupo/subgrupo/proyecto');
    expect(PROJECT_QUESTION).toContain('sin .git');
  });
});

describe('6.1 — init --yes --declare-tracker --tracker-project', () => {
  beforeEach(async () => {
    await initConsumer();
  }, 120_000);

  const flags = (...extra: string[]) => cli(['init', '--preset-only', '--yes', '--declare-tracker', ...extra]);

  it('declara el bloque con el proyecto y completa', async () => {
    await writeEnv(URL_KEYS);
    const result = await flags('--tracker-project', 'grp/demo');
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain('ai-hub-integration: name=tracker state=completada');
    expect(await trackerBlock()).toEqual({ kind: 'gitlab', urlEnv: 'GITLAB_URL', tokenEnv: 'GITLAB_TOKEN', project: 'grp/demo' });
    expect(result.text).not.toContain(SENTINEL);
    await lockSealed();
  }, 120_000);

  it('sin proyecto: declara y queda pendiente con set-project', async () => {
    await writeEnv(URL_KEYS);
    const result = await flags();
    expect(result.code).toBe(0);
    expect(result.text).toContain(`ai-hub-integration: name=tracker state=pendiente stage=tracker-project action=${SET_PROJECT}`);
  }, 120_000);

  it('sin claves: no declara nada', async () => {
    const before = await fs.readFile(manifestFile());
    const result = await flags('--tracker-project', 'grp/demo');
    expect(result.code).toBe(0);
    expect(result.text).toContain('ai-hub-integration: name=tracker state=pendiente stage=tracker-env');
    expect(await fs.readFile(manifestFile())).toEqual(before);
  }, 120_000);

  it('ya declarado con el mismo proyecto: manifiesto y lock idénticos', async () => {
    await writeEnv(URL_KEYS);
    expect((await flags('--tracker-project', 'grp/demo')).code).toBe(0);
    const before = [await fs.readFile(manifestFile()), await fs.readFile(lockFile())];
    const again = await flags('--tracker-project', 'grp/demo');
    expect(again.code).toBe(0);
    expect(again.text).toContain('ai-hub-integration: name=tracker state=completada');
    expect([await fs.readFile(manifestFile()), await fs.readFile(lockFile())]).toEqual(before);
  }, 120_000);

  it('una bandera inválida da fallida, init sale 0 y no escribe nada', async () => {
    await writeEnv(URL_KEYS);
    const before = await fs.readFile(manifestFile());
    const result = await flags('--tracker-project', '/grupo/proyecto.git');
    expect(result.code).toBe(0);
    expect(result.text).toContain(`ai-hub-integration: name=tracker state=fallida stage=tracker-project action=${SET_PROJECT}`);
    expect(result.text).toContain('leading_or_trailing_slash');
    expect(await fs.readFile(manifestFile())).toEqual(before);
  }, 120_000);

  it('--dry-run da el mismo hash del plan con y sin las banderas', async () => {
    await writeEnv(URL_KEYS);
    const hash = (text: string): string | undefined => /"hash":\s*"([0-9a-f]{64})"/.exec(text)?.[1];
    const plain = await cli(['init', '--preset-only', '--dry-run']);
    const flagged = await cli(['init', '--preset-only', '--dry-run', '--declare-tracker', '--tracker-project', 'grp/demo']);
    expect(hash(plain.out)).toBeDefined();
    expect(hash(flagged.out)).toBe(hash(plain.out));
    expect(await trackerBlock()).toBeUndefined();
  }, 120_000);
});

describe('7.1 — ai-hub tracker set-project', () => {
  const BLOCK = 'tracker:\n  kind: gitlab\n  urlEnv: GITLAB_URL\n  tokenEnv: GITLAB_TOKEN\n';

  beforeEach(async () => {
    await initConsumer();
  }, 120_000);

  it('repara una instalación anterior sin tocar .ai-hub/.env y es idempotente', async () => {
    await appendTracker(BLOCK);
    await writeEnv(URL_KEYS);
    const env = await fs.readFile(envFile());
    const first = await cli(['tracker', 'set-project', 'grp/demo']);
    expect(first.code, first.text).toBe(0);
    expect((await trackerBlock())?.project).toBe('grp/demo');
    expect(await fs.readFile(envFile())).toEqual(env);
    await lockSealed();
    const sealed = [await fs.readFile(manifestFile()), await fs.readFile(lockFile())];
    const second = await cli(['tracker', 'set-project', 'grp/demo']);
    expect(second.code).toBe(0);
    expect(second.out).toContain('nada que cambiar');
    expect([await fs.readFile(manifestFile()), await fs.readFile(lockFile())]).toEqual(sealed);
    expect(`${first.text}\n${second.text}`).not.toContain(SENTINEL);
  }, 120_000);

  it('una variable heredada distinta: exit 2, nada escrito y la variable nombrada', async () => {
    await appendTracker(BLOCK);
    await writeEnv(`${URL_KEYS}GITLAB_PROJECT_PATH=grp/other\n`);
    const before = await fs.readFile(manifestFile());
    const result = await cli(['tracker', 'set-project', 'grp/demo']);
    expect(result.code).toBe(2);
    expect(result.text).toContain('GITLAB_PROJECT_PATH');
    expect(result.text).not.toContain('grp/other');
    expect(await fs.readFile(manifestFile())).toEqual(before);
  }, 120_000);

  it('solo mayúsculas: sin --verify exit 2 sugiriendo --verify; con --verify y la forma canónica, escrito y exit 0', async () => {
    await appendTracker(BLOCK);
    await writeEnv(`${URL_KEYS}GITLAB_PROJECT_PATH=grupo/proyecto\n`);
    const plain = await cli(['tracker', 'set-project', 'Grupo/Proyecto']);
    expect(plain.code).toBe(2);
    expect(plain.text).toContain('--verify');
    setProjectVerifyFetch(recordedFetch(200, { path_with_namespace: 'grupo/proyecto' }).fetch);
    const verified = await cli(['tracker', 'set-project', 'Grupo/Proyecto', '--verify']);
    expect(verified.code, verified.text).toBe(0);
    expect((await trackerBlock())?.project).toBe('grupo/proyecto');
  }, 120_000);

  it('sin bloque tracker: exit 2 con el comando que lo declara', async () => {
    const before = await fs.readFile(manifestFile());
    const result = await cli(['tracker', 'set-project', 'grp/demo']);
    expect(result.code).toBe(2);
    expect(result.text).toContain('ai-hub init --yes --declare-tracker');
    expect(await fs.readFile(manifestFile())).toEqual(before);
  }, 120_000);

  it('una ruta inválida: exit 2 con la regla', async () => {
    await appendTracker(BLOCK);
    const result = await cli(['tracker', 'set-project', 'grupo']);
    expect(result.code).toBe(2);
    expect(result.text).toContain('single_segment');
  }, 120_000);

  it('--verify con 404: aviso, valor escrito y exit 0', async () => {
    await appendTracker(BLOCK);
    await writeEnv(URL_KEYS);
    setProjectVerifyFetch(recordedFetch(404).fetch);
    const result = await cli(['tracker', 'set-project', 'grp/demo', '--verify']);
    expect(result.code).toBe(0);
    expect(result.err).toContain('HTTP 404');
    expect((await trackerBlock())?.project).toBe('grp/demo');
    expect(result.text).not.toContain(SENTINEL);
  }, 120_000);

  it('uso incorrecto sale 2 con el uso, y la ayuda lista el comando', async () => {
    const usage = await cli(['tracker']);
    expect(usage.code).toBe(2);
    expect(usage.err).toContain('Uso: ai-hub tracker set-project <ruta> [--verify]');
    const help = await cli(['help']);
    expect(help.out).toMatch(/\btracker\b/);
  }, 120_000);
});
