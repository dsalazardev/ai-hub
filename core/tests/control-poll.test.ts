import fs from 'node:fs/promises';
import { parseDocument } from 'yaml';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearNoticePrefix, HEALTH_NOTICE_FILE, healthPath, readHealth } from '../src/control/health.js';
import { runPoll, type PollHost } from '../src/control/poll.js';
import { setTrackerSleep, type TrackerFetch } from '../src/control/tracker.js';
import { readRunEvents } from '../src/harness/runs.js';
import { fakeGitlab, TOKEN_SENTINEL, writes, type FakeGitlab } from './control-fake.js';
import { NOW, harness, hostNames, issue, type Harness } from './control-harness.js';

/** Salud del poll (4.21–4.28, R-009–R-011, R-043): dobles de tracker y de Hermes; ningún servicio real. */

/** Cuenta las escrituras del poll sin cambiarlas (passthrough). */
const counts = vi.hoisted(() => ({ apply: 0, expire: 0 }));
vi.mock('../src/control/apply.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/control/apply.js')>();
  return {
    ...real,
    applyPreapproved: async (...args: Parameters<typeof real.applyPreapproved>) => {
      counts.apply += 1;
      return real.applyPreapproved(...args);
    },
    expireDecisions: async (...args: Parameters<typeof real.expireDecisions>) => {
      counts.expire += 1;
      return real.expireDecisions(...args);
    },
  };
});

let h: Harness;
beforeEach(async () => {
  h = await harness();
  setTrackerSleep(async () => undefined);
});
afterEach(async () => {
  setTrackerSleep(null);
  await h.dispose();
});

const SENTINEL_BODY = `upstream says ${TOKEN_SENTINEL}`;

/** Tracker con interruptor de caída: mientras `down` > 0, cada GET responde 503 con un centinela en el cuerpo. */
function flaky(gitlab: FakeGitlab): { fetch: TrackerFetch; down: { count: number } } {
  const down = { count: 0 };
  const fetch: TrackerFetch = async (url, init) => {
    if (down.count > 0 && (init.method ?? 'GET') === 'GET') {
      down.count -= 1;
      return { status: 503, json: async () => ({ message: SENTINEL_BODY }), headers: { get: () => null } };
    }
    return gitlab.fetch(url, init);
  };
  return { fetch, down };
}

/** Job del poll de este proyecto (named-hermes-profiles D3: `<perfil>-poll-<proyecto>` o `pollJob`). */
async function job(): Promise<string> {
  return (await hostNames(h.root)).job;
}

/** Host del poll con los jobs listados; por defecto, uno ajeno sin sonda (el circuito no se activa). */
function host(jobs: string[] | null = ['otro-job']): PollHost & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    cronJobs: async () => jobs,
    pause: async (job) => {
      calls.push(`pause ${job}`);
      return true;
    },
    resume: async (job) => {
      calls.push(`resume ${job}`);
      return true;
    },
    gatewayStarting: async () => false,
  };
}

async function consumer(): Promise<FakeGitlab> {
  await h.consumer();
  await h.feature('001-alpha');
  const gitlab = fakeGitlab([issue(7, '001-alpha', 'ai::in-dev')]);
  h.use(gitlab);
  return gitlab;
}

/** Un fallo de lectura completo: los tres intentos del GET (1 + 2 reintentos) fallan. */
const OUTAGE_GETS = 3;

describe('salud del poll (4.21, R-009)', () => {
  it('estado corrupto: bytes preservados, aviso una sola vez y ninguna acción de circuito ni decisión', async () => {
    const gitlab = await consumer();
    const file = healthPath(h.root);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{ roto');
    const before = await fs.readFile(file);
    const fake = host([await job(), `${await job()}-probe`]);
    const first = await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: fake });
    const second = await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: fake });
    expect(first.code).toBe(1);
    expect(first.lines.join('\n')).toContain('health_corrupt');
    expect(second.lines).toEqual([]);
    expect((await fs.readFile(file)).equals(before)).toBe(true);
    expect(fake.calls).toEqual([]);
    expect(gitlab.requests).toEqual([]);
  });

  it('el estado y la telemetría guardan clase y duración, nunca el centinela de la respuesta', async () => {
    const gitlab = await consumer();
    const { fetch, down } = flaky(gitlab);
    down.count = OUTAGE_GETS;
    const result = await runPoll(h.root, { now: NOW, trackerFetch: fetch, host: host() });
    expect(result.code).toBe(1);
    const health = await readHealth(h.root);
    expect(health).toMatchObject({ kind: 'ok', health: { failures: 1, failureClass: 'http_5xx', notified: true } });
    const text = await fs.readFile(healthPath(h.root), 'utf8');
    const events = await readRunEvents(h.root, 'control-poll');
    expect(events.at(-1)).toMatchObject({ v: 2, kind: 'note', note_type: 'health', failure_class: 'http_5xx', http_status: 503 });
    expect(typeof events.at(-1)?.duration_ms).toBe('number');
    for (const value of [text, JSON.stringify(events), result.lines.join('\n')]) {
      expect(value).not.toContain(TOKEN_SENTINEL);
    }
  });
});

describe('avisos de caída y recuperación (4.22, 4.23, 4.28, R-010)', () => {
  it('ocho fallos y un éxito: exactamente dos avisos (sin sonda no se pausa)', async () => {
    const gitlab = await consumer();
    const { fetch, down } = flaky(gitlab);
    const fake = host([await job()]);
    const notices: string[] = [];
    for (let run = 0; run < 8; run += 1) {
      down.count = OUTAGE_GETS;
      notices.push(...(await runPoll(h.root, { now: new Date(NOW.getTime() + run * 900_000), trackerFetch: fetch, host: fake })).lines);
    }
    notices.push(...(await runPoll(h.root, { now: new Date(NOW.getTime() + 9 * 900_000), trackerFetch: fetch, host: fake })).lines);
    const outage = notices.filter((line) => line.includes('el tracker falla'));
    const recovery = notices.filter((line) => line.includes('responde de nuevo'));
    expect(outage).toHaveLength(1);
    expect(recovery).toHaveLength(1);
    expect(outage[0]).toContain(`cron pause ${await job()}`);
    expect(outage[0]).toContain(`cron resume ${await job()}`);
    expect(fake.calls).toEqual([]);
  });

  it('un fallo recuperado por reintento no avisa ni cuenta', async () => {
    const gitlab = await consumer();
    const { fetch, down } = flaky(gitlab);
    down.count = 1;
    const result = await runPoll(h.root, { now: NOW, trackerFetch: fetch, host: host() });
    expect(result).toEqual({ code: 0, lines: [] });
    expect(await readHealth(h.root)).toMatchObject({ kind: 'ok', health: { failures: 0, notified: false } });
  });

  it('con un reintento de lectura, apply --preapproved y expire corren una sola vez', async () => {
    const gitlab = await consumer();
    const { fetch, down } = flaky(gitlab);
    down.count = 1;
    Object.assign(counts, { apply: 0, expire: 0 });
    const result = await runPoll(h.root, { now: NOW, trackerFetch: fetch, host: host() });
    expect(result.code).toBe(0);
    expect(counts).toEqual({ apply: 1, expire: 1 });
    expect(writes(gitlab.requests)).toEqual([]);
  });

  it('camino sano: sale 0 sin salida', async () => {
    const gitlab = await consumer();
    const result = await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() });
    expect(result).toEqual({ code: 0, lines: [] });
  });

  it('el CLI del poll sano no imprime nada y sale 0', async () => {
    await consumer();
    const result = await h.cli(['control', 'poll']);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toBe('');
  });
});

describe('aviso único sin manifest.control (named-hermes-profiles 3.1)', () => {
  it('dos ejecuciones sin el bloque: un aviso y exit 0, después silencio; ninguna llamada al tracker', async () => {
    await h.consumer({ control: false });
    const gitlab = fakeGitlab([issue(7, '001-alpha', 'ai::in-dev')]);
    h.use(gitlab);
    const first = await h.cli(['control', 'poll']);
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain('falta manifest.control');
    expect(first.out).toContain('ai-hub control unenroll --yes');
    const second = await h.cli(['control', 'poll']);
    expect(second).toMatchObject({ code: 0, out: '' });
    expect(gitlab.requests).toEqual([]);
  });

  it('cuando el bloque vuelve, el poll corre y una nueva ausencia vuelve a avisar', async () => {
    const gitlab = await consumer();
    const file = path.join(h.root, 'manifest.yaml');
    const withControl = await fs.readFile(file, 'utf8');
    const doc = parseDocument(withControl);
    doc.delete('control');
    const withoutControl = doc.toString();
    await fs.writeFile(file, withoutControl);
    expect((await runPoll(h.root, { now: NOW, host: host() })).lines.join('\n')).toContain('falta manifest.control');
    await fs.writeFile(file, withControl);
    expect(await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() })).toEqual({ code: 0, lines: [] });
    await fs.writeFile(file, withoutControl);
    expect((await runPoll(h.root, { now: NOW, host: host() })).lines.join('\n')).toContain('falta manifest.control');
  });
});

describe('circuito con sonda independiente (4.24, R-011)', () => {
  it('cuatro fallos con sonda instalada pausan el job; la sonda lo reanuda tras leer bien y nunca aplica', async () => {
    const gitlab = await consumer();
    const { fetch, down } = flaky(gitlab);
    const fake = host([await job(), `${await job()}-probe`]);
    for (let run = 0; run < 4; run += 1) {
      down.count = OUTAGE_GETS;
      await runPoll(h.root, { now: NOW, trackerFetch: fetch, host: fake });
    }
    expect(fake.calls).toEqual([`pause ${await job()}`]);
    expect(await readHealth(h.root)).toMatchObject({ kind: 'ok', health: { phase: 'open', failures: 4 } });
    Object.assign(counts, { apply: 0, expire: 0 });
    const probe = await runPoll(h.root, { now: NOW, trackerFetch: fetch, host: fake, probe: true });
    // La sonda solo lee y actualiza la salud: ni aplica ni caduca.
    expect(counts).toEqual({ apply: 0, expire: 0 });
    expect(fake.calls).toEqual([`pause ${await job()}`, `resume ${await job()}`]);
    expect(probe.lines.join('\n')).toContain('responde de nuevo');
    expect(writes(gitlab.requests)).toEqual([]);
  });

  it('cuatro fallos sin sonda: no pausa', async () => {
    const gitlab = await consumer();
    const { fetch, down } = flaky(gitlab);
    const fake = host([await job()]);
    for (let run = 0; run < 4; run += 1) {
      down.count = OUTAGE_GETS;
      await runPoll(h.root, { now: NOW, trackerFetch: fetch, host: fake });
    }
    expect(fake.calls).toEqual([]);
  });

  it('gateway arrancando con evidencia: no cuenta el fallo ni avisa', async () => {
    const gitlab = await consumer();
    const { fetch, down } = flaky(gitlab);
    down.count = OUTAGE_GETS;
    const result = await runPoll(h.root, { now: NOW, trackerFetch: fetch, host: { ...host(), gatewayStarting: async () => true } });
    expect(result).toEqual({ code: 0, lines: [] });
    expect(await readHealth(h.root)).toEqual({ kind: 'absent' });
  });
});

describe('aviso único por configuración del tracker (tracker-project-path 2.1, 2.2)', () => {
  const ENV_FILE = () => path.join(h.root, '.ai-hub', '.env');
  const NOTICE = () => path.join(h.root, ...HEALTH_NOTICE_FILE.split('/'));
  const KEYS = `GITLAB_URL=https://gitlab.example.test\nGITLAB_TOKEN=${TOKEN_SENTINEL}\n`;

  async function setEnv(extra = ''): Promise<void> {
    await fs.writeFile(ENV_FILE(), `${KEYS}${extra}`);
  }

  async function setManifestProject(project: string | null): Promise<void> {
    const file = path.join(h.root, 'manifest.yaml');
    const doc = parseDocument(await fs.readFile(file, 'utf8'));
    if (project === null) {
      doc.deleteIn(['tracker', 'project']);
    } else {
      doc.setIn(['tracker', 'project'], project);
    }
    await fs.writeFile(file, doc.toString());
  }

  it('tres ejecuciones sin proyecto: un aviso con la acción, después silencio, siempre exit 0 y sin red', async () => {
    const gitlab = await consumer();
    await setEnv();
    const healthBefore = await fs.readFile(healthPath(h.root), 'utf8').catch(() => null);
    const first = await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() });
    expect(first.code).toBe(0);
    expect(first.lines.join('\n')).toContain('missing-project');
    expect(first.lines.join('\n')).toContain('ai-hub tracker set-project <ruta>');
    for (let index = 0; index < 2; index += 1) {
      expect(await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() })).toEqual({ code: 0, lines: [] });
    }
    expect(gitlab.requests).toEqual([]);
    expect((await fs.readFile(NOTICE(), 'utf8')).trim()).toBe('tracker-config:missing-project');
    expect(await fs.readFile(healthPath(h.root), 'utf8').catch(() => null)).toBe(healthBefore);
    expect(await readRunEvents(h.root, 'control-poll')).toEqual([]);
  });

  it('un valor heredado inválido: un aviso con la fuente y la regla, después silencio', async () => {
    const gitlab = await consumer();
    await setEnv('GITLAB_PROJECT_PATH=grupo\n');
    const first = await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() });
    const text = first.lines.join('\n');
    expect(first.code).toBe(0);
    expect(text).toContain('invalid-project');
    expect(text).toContain('.ai-hub/.env › GITLAB_PROJECT_PATH');
    expect(text).toContain('single_segment');
    expect(await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() })).toEqual({ code: 0, lines: [] });
  });

  it('recuperación: el aviso se borra, el poll calla y un error posterior vuelve a avisar', async () => {
    const gitlab = await consumer();
    await setEnv();
    expect((await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() })).lines).toHaveLength(1);
    await setManifestProject('grp/demo');
    expect(await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() })).toEqual({ code: 0, lines: [] });
    await expect(fs.access(NOTICE())).rejects.toThrow();
    await setManifestProject(null);
    expect((await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() })).lines.join('\n')).toContain('missing-project');
  });

  it('proyecto ausente y después en conflicto: un segundo aviso que nombra las dos fuentes', async () => {
    const gitlab = await consumer();
    await setEnv();
    await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() });
    await setEnv('GITLAB_PROJECT_PATH=grp/other\n');
    await setManifestProject('grp/demo');
    const second = await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() });
    const text = second.lines.join('\n');
    expect(text).toContain('conflict');
    expect(text).toContain('manifest.tracker.project');
    expect(text).toContain('.ai-hub/.env › GITLAB_PROJECT_PATH');
    expect(text).not.toContain('grp/other');
  });

  it('sin manifest.tracker y sin la clave del token: un aviso por causa', async () => {
    const gitlab = await consumer();
    await fs.writeFile(ENV_FILE(), 'GITLAB_URL=https://gitlab.example.test\nGITLAB_PROJECT_PATH=grp/demo\n');
    const keys = await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() });
    expect(keys.code).toBe(0);
    expect(keys.lines.join('\n')).toContain('missing-keys');
    expect(keys.lines.join('\n')).toContain('GITLAB_TOKEN');
    const file = path.join(h.root, 'manifest.yaml');
    const doc = parseDocument(await fs.readFile(file, 'utf8'));
    doc.delete('tracker');
    await fs.writeFile(file, doc.toString());
    const none = await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() });
    expect(none.code).toBe(0);
    expect(none.lines.join('\n')).toContain('no-tracker');
    expect(await runPoll(h.root, { now: NOW, trackerFetch: gitlab.fetch, host: host() })).toEqual({ code: 0, lines: [] });
  });

  it('sin manifest.control y con el tracker incompleto: solo el aviso de control', async () => {
    await h.consumer({ control: false });
    await setEnv();
    const first = await runPoll(h.root, { now: NOW, host: host() });
    expect(first.lines.join('\n')).toContain('falta manifest.control');
    expect(first.lines.join('\n')).not.toContain('tracker-config');
    expect((await fs.readFile(NOTICE(), 'utf8')).trim()).toBe('control-missing');
  });

  it('clearNoticePrefix deja intacto un aviso de control-missing pendiente', async () => {
    await consumer();
    await fs.mkdir(path.dirname(NOTICE()), { recursive: true });
    await fs.writeFile(NOTICE(), 'control-missing\n');
    await clearNoticePrefix(h.root, 'tracker-config:');
    expect((await fs.readFile(NOTICE(), 'utf8')).trim()).toBe('control-missing');
  });

  it('control tick --online sin proyecto sale 2 nombrando la causa', async () => {
    await consumer();
    await setEnv();
    const result = await h.cli(['control', 'tick', '--dry-run', '--online']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('ai-hub tracker set-project <ruta>');
  });
});
