import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setControlDeps } from '../src/control/cli.js';
import { dispatchJobName, dispatchScriptName } from '../src/control/dispatch.js';
import { runEnroll, PROFILE } from '../src/control/enroll.js';
import { runUnenroll } from '../src/control/unenroll.js';
import { setDeliveryDeps } from '../src/delivery/cli.js';
import { loadManifestContext } from '../src/manifest/manifest.js';
import { readLock } from '../src/sync/lock.js';
import { checkLockIntegrity } from '../src/sync/sync.js';
import { sanitizedEnvironment } from '../src/runner/process.js';
import { HARNESS_DECLARATIONS } from '../src/runner/discovery.js';
import { processLauncher } from '../src/runner/orchestrate.js';
import { fakeGitlab } from './control-fake.js';
import { NOW, harness, issue, type Harness } from './control-harness.js';
import { fakeHermes, type FakeHermes } from './control-onboarding-fake.js';
import { git } from './dispatch-world.js';

/**
 * issue-driven-orchestration grupos 8 y 9, y 5.8: el job de despacho en el host (enroll, --check, unenroll), la entrega
 * como único camino de push y el entorno depurado del harness. Hermes, GitLab y git remotos son dobles.
 */

let h: Harness;
let hermes: FakeHermes;

beforeEach(async () => {
  h = await harness();
  await h.consumer();
  hermes = await fakeHermes(h.root);
});

afterEach(async () => {
  setControlDeps({});
  setDeliveryDeps({});
  await h.dispose();
});

async function enableDispatch(): Promise<{ job: string; script: string }> {
  h.use(fakeGitlab([]), NOW);
  expect((await h.cli(['control', 'dispatch', '--enable'])).code).toBe(0);
  const manifest = (await loadManifestContext(h.root)).manifest;
  return { job: dispatchJobName(PROFILE, manifest.project.id), script: dispatchScriptName(manifest.project.id) };
}

describe('9.1–9.3 — job de despacho en el host', () => {
  it('sin despacho activado, enroll no crea ni exige el job de despacho', async () => {
    const outcome = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect(outcome.code, outcome.lines.join('\n')).toBe(0);
    expect([...hermes.crons].some((name) => name.includes('-dispatch-'))).toBe(false);
    expect(outcome.lines.join('\n')).not.toContain('despacho:');
  });

  it('con el despacho activado, enroll --yes crea el script gestionado y el job sin agente; una segunda vez no duplica', async () => {
    const { job, script } = await enableDispatch();
    const first = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect(first.code, first.lines.join('\n')).toBe(0);
    expect(hermes.crons.has(job)).toBe(true);
    const create = hermes.calls.find((args) => args.includes('create') && args.includes(job)) ?? [];
    expect(create).toEqual(expect.arrayContaining(['--no-agent', '--script', script, '--deliver', 'discord']));
    const file = path.join(hermes.home, 'profiles', PROFILE, 'scripts', script);
    const text = await fs.readFile(file, 'utf8');
    expect(text).toContain('# ai-hub-managed: control-dispatch.sh v=1');
    expect(text).toContain('exec npx --no-install ai-hub control dispatch');
    expect(text).not.toContain('__AI_HUB_');
    // Lo que ejecuta (fuera de los comentarios) es solo el despachador: ni entrega, ni push, ni un harness.
    const code = text.split('\n').filter((line) => !line.startsWith('#')).join('\n');
    expect(code).not.toMatch(/delivery|git push|claude|codex|opencode/);
    hermes.calls.length = 0;
    const second = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect(second.code).toBe(0);
    expect(hermes.calls.filter((args) => args.includes('create'))).toEqual([]);
  });

  it('enroll --check lista el job de despacho y falla si falta', async () => {
    const { job } = await enableDispatch();
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const ok = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(ok.lines.join('\n')).toContain(`despacho: ${job}`);
    hermes.crons.delete(job);
    const missing = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(missing.lines.join('\n')).toContain(`despacho: ${job} no listado`);
  });

  it('unenroll retira el job y el script de despacho de esta raíz', async () => {
    const { job, script } = await enableDispatch();
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const outcome = await runUnenroll(h.root, { mode: 'yes', host: hermes.host });
    expect(outcome.code, outcome.lines.join('\n')).toBe(0);
    expect(hermes.crons.has(job)).toBe(false);
    await expect(fs.access(path.join(hermes.home, 'profiles', PROFILE, 'scripts', script))).rejects.toThrow();
  });
});

describe('9.1 / 9.4 — nombres y perfil compartido', () => {
  it('el job respeta el límite de 63 caracteres con un id de proyecto largo y sigue siendo único', () => {
    const long = 'proyecto-con-un-identificador-muy-largo-para-el-limite-de-nombres';
    const job = dispatchJobName(PROFILE, long);
    expect(job.length).toBeLessThanOrEqual(63);
    expect(job).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
    expect(dispatchJobName(PROFILE, long + '-b')).not.toBe(job);
  });

  it('The person retires one project of a shared profile: el job y el script de despacho de otro proyecto quedan intactos', async () => {
    const { job, script } = await enableDispatch();
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const scripts = path.join(hermes.home, 'profiles', PROFILE, 'scripts');
    const otherScript = path.join(scripts, 'control-dispatch-otro.sh');
    const otherText = (await fs.readFile(path.join(scripts, script), 'utf8')).split(h.root.replace(/\\/g, '/')).join('/srv/otro');
    await fs.writeFile(otherScript, otherText);
    hermes.crons.add(dispatchJobName(PROFILE, 'otro'));
    const outcome = await runUnenroll(h.root, { mode: 'yes', host: hermes.host });
    expect(outcome.code, outcome.lines.join('\n')).toBe(0);
    expect(hermes.crons.has(job)).toBe(false);
    expect(hermes.crons.has(dispatchJobName(PROFILE, 'otro'))).toBe(true);
    expect(await fs.readFile(otherScript, 'utf8')).toBe(otherText);
  });
});

describe('8.1–8.3 — entrega: único camino de push, sin forzar', () => {
  async function associated(): Promise<string> {
    // La entrega exige la rama base declarada (12.11): el draft apunta a ella, nunca a un SHA.
    const manifest = path.join(h.root, 'manifest.yaml');
    await fs.writeFile(manifest, `${await fs.readFile(manifest, 'utf8')}delivery:\n  base: main\n`);
    git(h.root, 'init', '-q', '-b', 'main');
    git(h.root, 'add', '-A');
    git(h.root, 'commit', '-q', '-m', 'base');
    const { ensureAssociation } = await import('../src/delivery/association.js');
    const association = await ensureAssociation(h.root, { kind: 'gitlab', project: 'grp/demo', iid: 42, title: 'Export', base: 'main' });
    return association.branch;
  }

  it('push rechazado: push_rejected, sin draft y salida JSON para el despachador', async () => {
    await associated();
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-dev')]);
    setDeliveryDeps({ trackerFetch: gitlab.fetch, push: () => ({ ok: false, detail: '! [rejected] (non-fast-forward)' }) });
    const result = await h.cli(['delivery', 'open', '42']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out.trim().split('\n').at(-1)!)).toEqual({ ok: false, reason: 'push_rejected', changeRequest: null });
    expect(gitlab.mergeRequests.size).toBe(0);
  });

  it('push aceptado: draft desde la rama de la asociación; nunca aprueba ni fusiona', async () => {
    const branch = await associated();
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-dev')]);
    const pushes: string[] = [];
    setDeliveryDeps({ trackerFetch: gitlab.fetch, push: (_worktree, pushed) => (pushes.push(pushed), { ok: true, detail: 'ok' }) });
    const result = await h.cli(['delivery', 'open', '42']);
    expect(result.code, result.err).toBe(0);
    expect(pushes).toEqual([branch]);
    const mr = [...gitlab.mergeRequests.values()][0];
    expect(mr).toMatchObject({ source_branch: branch, state: 'opened' });
    expect(gitlab.requests.some((request) => /merge$|approve/.test(request.path))).toBe(false);
  });

  it('pushWithoutForce nunca fuerza: un remoto que avanzó rechaza el push', async () => {
    const branch = await associated();
    const bare = path.join(h.root, '..', `${path.basename(h.root)}-remote.git`);
    git(h.root, 'init', '-q', '--bare', bare);
    git(h.root, 'remote', 'add', 'origin', bare);
    git(h.root, 'push', '-q', 'origin', `${branch}:${branch}`);
    // El remoto avanza por otro lado.
    const other = path.join(h.root, '..', `${path.basename(h.root)}-other`);
    git(path.dirname(h.root), 'clone', '-q', bare, other);
    git(other, 'checkout', '-q', branch);
    fsSync.writeFileSync(path.join(other, 'otro.txt'), 'x\n');
    git(other, 'add', 'otro.txt');
    git(other, 'commit', '-q', '-m', 'otro');
    git(other, 'push', '-q', 'origin', branch);
    const worktree = path.join(h.root, '.worktrees', fsSync.readdirSync(path.join(h.root, '.worktrees'))[0]);
    fsSync.writeFileSync(path.join(worktree, 'mio.txt'), 'y\n');
    git(worktree, 'add', 'mio.txt');
    git(worktree, 'commit', '-q', '-m', 'mio');
    const { pushWithoutForce } = await import('../src/delivery/cli.js');
    expect(pushWithoutForce(worktree, branch).ok).toBe(false);
    expect(pushWithoutForce(worktree, '--force').ok).toBe(false);
    fsSync.rmSync(other, { recursive: true, force: true });
    fsSync.rmSync(bare, { recursive: true, force: true });
  });

  it('control deliver (legacy) no hace push; apply, decide, tick y poll no importan la entrega', async () => {
    await associated();
    const gitlab = fakeGitlab([issue(42, null, 'ai::in-dev')]);
    let pushed = false;
    setDeliveryDeps({ trackerFetch: gitlab.fetch, push: () => ((pushed = true), { ok: true, detail: '' }) });
    h.use(gitlab);
    await h.cli(['control', 'deliver', '42', '--target', 'main', '--summary', 's', '--evidence', 'e', '--url', 'u']);
    expect(pushed).toBe(false);
    for (const file of ['apply.ts', 'decide.ts', 'tick.ts', 'poll.ts', 'cli.ts']) {
      const text = await fs.readFile(path.resolve(__dirname, '..', 'src', 'control', file), 'utf8');
      expect(text, file).not.toMatch(/delivery\/cli|pushWithoutForce|['"]push['"]/);
    }
    // Un agente no puede llegar a la entrega: la invocación de escritura no permite push ni ai-hub.
    const write = HARNESS_DECLARATIONS.find((item) => item.id === 'claude')!.write!.build('T').join(' ');
    expect(write).not.toMatch(/push|ai-hub|npx/);
  });
});

describe('5.8 — entorno depurado del harness', () => {
  it('quita las credenciales del tracker, Discord, el agente SSH y los helpers; los nombres de .ai-hub/.env también', () => {
    const env = sanitizedEnvironment(
      { PATH: '/bin', GITLAB_TOKEN: 'x', DISCORD_BOT_TOKEN: 'y', AI_HUB_TRACKER_TOKEN_P: 'z', SSH_AUTH_SOCK: '/s', GIT_ASKPASS: '/a', GITHUB_TOKEN: 'g', MI_CLAVE: 'k', CLAUDE_CODE_OAUTH_TOKEN: 'm' },
      { AI_HUB_RUN: 'r' },
      ['MI_CLAVE'],
    );
    expect(env).toMatchObject({ PATH: '/bin', AI_HUB_RUN: 'r', GIT_TERMINAL_PROMPT: '0', CLAUDE_CODE_OAUTH_TOKEN: 'm' });
    for (const key of ['GITLAB_TOKEN', 'DISCORD_BOT_TOKEN', 'AI_HUB_TRACKER_TOKEN_P', 'SSH_AUTH_SOCK', 'GIT_ASKPASS', 'GITHUB_TOKEN', 'MI_CLAVE']) {
      expect(env[key], key).toBeUndefined();
    }
  });

  it('el lanzador en modo escritura usa la invocación medida y la envuelve en el proveedor sin resolver el binario en el host', async () => {
    let resolved = false;
    const calls: Array<{ binary: string; args: string[]; cwd: string }> = [];
    const launch = processLauncher(HARNESS_DECLARATIONS, async () => ((resolved = true), '/host/claude'), 1000, {
      mode: 'write',
      wrap: (input) => (calls.push(input), { command: process.execPath, args: ['-e', 'process.stdout.write("ok")'] }),
    });
    const result = await launch({ harness: 'claude', run: 'r', cwd: h.root, env: {}, task: 'TAREA' });
    expect(resolved).toBe(false);
    expect(calls[0]).toMatchObject({ binary: 'claude', cwd: h.root });
    expect(calls[0].args.slice(0, 4)).toEqual(['-p', 'TAREA', '--permission-mode', 'acceptEdits']);
    expect(result.phase).not.toBe('resolve');
    const codex = await processLauncher(HARNESS_DECLARATIONS, async () => '/x', 1000, { mode: 'write' })({ harness: 'codex', run: 'r', cwd: h.root, env: {}, task: 'T' });
    expect(codex).toMatchObject({ ok: false, reason: 'write_unverified' });
  });
});

describe('11.2 — --enable/--disable: política de etiquetas, lock sellado y since estable', () => {
  async function withhold(): Promise<void> {
    const file = path.join(h.root, 'manifest.yaml');
    const text = await fs.readFile(file, 'utf8');
    expect(text).toContain('  labels:\n    mode: unprotected\n');
    await fs.writeFile(file, text.replace('  labels:\n    mode: unprotected\n', ''));
  }

  async function lockProblems(): Promise<string[]> {
    const lock = await readLock(h.root);
    return (await checkLockIntegrity(h.root, lock)).map((item) => JSON.stringify(item));
  }

  async function dispatchBlock(): Promise<{ enabled?: boolean; since?: string } | undefined> {
    return (await loadManifestContext(h.root)).manifest.control?.dispatch;
  }

  it('--enable con el modo por defecto (withhold) sale 2, no escribe el manifiesto y nombra la acción', async () => {
    await withhold();
    const before = await fs.readFile(path.join(h.root, 'manifest.yaml'), 'utf8');
    h.use(fakeGitlab([]), NOW);
    const result = await h.cli(['control', 'dispatch', '--enable']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('label_update_unprotected');
    expect(result.err).toContain('control.labels.mode: unprotected');
    expect(await fs.readFile(path.join(h.root, 'manifest.yaml'), 'utf8')).toBe(before);
  });

  it('enable → enable → disable → enable: lock íntegro tras cada paso y since nunca se mueve', async () => {
    expect((await h.cli(['sync'])).code).toBe(0);
    let clock = new Date('2026-12-01T10:00:00.000Z');
    const step = async (flag: string): Promise<void> => {
      h.use(fakeGitlab([]), clock);
      const result = await h.cli(['control', 'dispatch', flag]);
      expect(result.code, result.out + result.err).toBe(0);
      expect(await lockProblems()).toEqual([]);
      clock = new Date(clock.getTime() + 86_400_000);
    };
    await step('--enable');
    const since = (await dispatchBlock())?.since;
    expect(since).toBeDefined();
    await step('--enable');
    expect((await dispatchBlock())?.since).toBe(since);
    await step('--disable');
    expect(await dispatchBlock()).toMatchObject({ enabled: false, since });
    await step('--enable');
    expect(await dispatchBlock()).toMatchObject({ enabled: true, since });
    // El lock sellado es el del manifiesto actual: sync --check-lock no ve deriva.
    const check = await h.cli(['sync', '--check-lock']);
    expect(check.code, check.out + check.err).toBe(0);
  });
});

describe('11.2 / 8.5 — doctor, enroll --check y unenroll con el despacho apagado o retenido', () => {
  it('doctor: con manifest.control y sin despacho informa dispatch: disabled; activado y retenido falla con la acción', async () => {
    const { checkControlDispatch } = await import('../src/control/doctor.js');
    const manifest = () => loadManifestContext(h.root).then((context) => context.manifest);
    expect(await checkControlDispatch(h.root, await manifest())).toMatchObject({ ok: true, detail: expect.stringContaining('dispatch: disabled (control.dispatch ausente)') });
    await enableDispatch();
    expect((await h.cli(['control', 'dispatch', '--disable'])).code).toBe(0);
    expect(await checkControlDispatch(h.root, await manifest())).toMatchObject({ ok: true, detail: expect.stringContaining('dispatch: disabled (control.dispatch.enabled = false)') });
    await enableDispatch();
    const file = path.join(h.root, 'manifest.yaml');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('  labels:\n    mode: unprotected\n', ''));
    const withheld = await checkControlDispatch(h.root, await manifest());
    expect(withheld).toMatchObject({ ok: false });
    expect(withheld?.detail).toContain('label_update_unprotected');
    expect(withheld?.detail).toContain('ai-hub control dispatch --disable');
  });

  it('enroll --check: despacho apagado explícito; activado comprueba el script y la política', async () => {
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const off = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(off.lines.join('\n')).toContain('dispatch: disabled (control.dispatch ausente)');
    const { script } = await enableDispatch();
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const on = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(on.lines.join('\n')).toContain(`script de despacho: ${script}`);
    expect(on.lines.join('\n')).not.toContain(`script de despacho: ${script} falta`);
    await fs.rm(path.join(hermes.home, 'profiles', PROFILE, 'scripts', script));
    const missing = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(missing.lines.join('\n')).toContain(`script de despacho: ${script} falta`);
    expect(missing.code).not.toBe(0);
    const file = path.join(h.root, 'manifest.yaml');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('  labels:\n    mode: unprotected\n', ''));
    const withheld = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(withheld.lines.join('\n')).toContain('dispatch: label_update_unprotected');
  });

  it('unenroll retira el job de despacho aunque el despacho esté desactivado y su script ya no exista', async () => {
    const { job, script } = await enableDispatch();
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect((await h.cli(['control', 'dispatch', '--disable'])).code).toBe(0);
    await fs.rm(path.join(hermes.home, 'profiles', PROFILE, 'scripts', script));
    expect(hermes.crons.has(job)).toBe(true);
    const outcome = await runUnenroll(h.root, { mode: 'yes', host: hermes.host });
    expect(outcome.code, outcome.lines.join('\n')).toBe(0);
    expect(hermes.crons.has(job)).toBe(false);
  });
});

describe('8.14 — spawnRunner, spawnProjection y spawnDelivery como procesos reales del CLI compilado', () => {
  const CORE = path.resolve(__dirname, '..');
  const dist = async () => import(pathToFileURL(path.join(CORE, 'dist', 'control', 'dispatch.js')).href) as Promise<typeof import('../src/control/dispatch.js')>;

  it('cliPath del módulo compilado apunta al binario del paquete', async () => {
    const { cliPath } = await dist();
    expect(cliPath()).toBe(path.join(CORE, 'dist', 'bin', 'ai-hub.js'));
    expect(fsSync.existsSync(cliPath())).toBe(true);
  });

  it('spawnRunner lanza desacoplado con cwd en la raíz y devuelve su pid: el hijo real adopta la issue', async () => {
    const { spawnRunner } = await dist();
    const child = spawnRunner(h.root)(['control', 'dispatch', '--adopt', '5']);
    expect(child.pid).toEqual(expect.any(Number));
    const file = path.join(h.root, '.ai-hub', 'runs', 'control', 'state', 'dispatch.json');
    const deadline = Date.now() + 60_000;
    while (!(await fs.readFile(file, 'utf8').then((text) => text.includes('"adopted": true') || text.includes('"adopted":true'), () => false))) {
      expect(Date.now(), 'el hijo no adoptó la issue a tiempo').toBeLessThan(deadline);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    // El proceso desacoplado termina solo.
    const { processAlive } = await import('../src/control/dispatch-engine.js');
    const exited = Date.now() + 30_000;
    while (processAlive(child.pid!)) {
      expect(Date.now()).toBeLessThan(exited);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }, 120_000);

  it('spawnProjection: sync real en un consumidor sale ok; en una carpeta sin manifiesto informa el fallo', async () => {
    const { spawnProjection } = await dist();
    expect(await spawnProjection()(h.root)).toEqual({ ok: true, detail: 'proyectado' });
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-noproj-'));
    try {
      const failed = await spawnProjection()(empty);
      expect(failed.ok).toBe(false);
      expect(failed.detail).toMatch(/^ai-hub sync falló en el worktree: .+/);
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }
  }, 180_000);

  it('spawnDelivery: delivery open real sin asociación devuelve association_missing parseado de la última línea JSON', async () => {
    const { spawnDelivery } = await dist();
    expect(await spawnDelivery(h.root)(77)).toEqual({ ok: false, reason: 'association_missing', changeRequest: null });
    // Un binario que no imprime JSON: delivery_failed, nunca una excepción.
    const fake = path.join(h.root, 'no-json.js');
    await fs.writeFile(fake, 'process.stdout.write("hola\\n"); process.exit(3);\n');
    expect(await spawnDelivery(h.root, fake)(77)).toEqual({ ok: false, reason: 'delivery_failed', changeRequest: null });
  }, 120_000);
});
