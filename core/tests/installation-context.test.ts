import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { cmdAdvisor } from '../src/advisor/cli.js';
import { advisorDeps } from '../src/advisor/commands.js';
import { ACTIVE_LABEL, ISOLATION_FILE, LOCAL_GRANT_FILE, evaluateCapabilities, type LocalGrantRecord } from '../src/advisor/capabilities.js';
import { credentialOnline, runLocalChecks } from '../src/advisor/checks.js';
import { credentialKeys, readAdvisorEnv } from '../src/advisor/credential.js';
import { reserveWrite, rateFile } from '../src/advisor/rate.js';
import { parseArgs } from '../src/cli/args.js';
import { cmdInit } from '../src/cli/onboarding.js';
import { runCli } from '../src/cli/run.js';
import { runControlStep } from '../src/control/onboard-step.js';
import { runEnroll } from '../src/control/enroll.js';
import { canonicalRoot, installationRoot, rootProblem } from '../src/control/root.js';
import { shellRow } from '../src/control/shell.js';
import { sameRoot } from '../src/control/unenroll.js';
import { readRunEvents, listRuns } from '../src/harness/runs.js';
import { loadManifestContext } from '../src/manifest/manifest.js';
import type { PrivateStorageHost } from '../src/writes/private-storage.js';
import { harness, TOKEN_SENTINEL, type Harness } from './control-harness.js';
import { fakeRunner } from './speckit-fake.js';
import { APPROVER, BOT_TOKEN, CHANNEL, OTHER_TOKEN, fakeDiscord, fakeHermes, filesContaining, profileHome, scripted, stepContext, treeHash, type FakeDiscord, type FakeHermes } from './control-onboarding-fake.js';

/**
 * installation-context-and-advisor-write: la raíz como dato de la instalación, las guardas multi-instalación, el nivel
 * local del advisor y sus comandos `draft` y `confirm` contra un tracker falso en 127.0.0.1. Todo en directorios
 * temporales con un Hermes falso; ningún perfil, token ni tracker real.
 */

const ADVISOR_TOKEN = 'AIHUB_ADVISOR_TRACKER_SENTINEL_5c1e';
const SID = 'S-1-5-21-1-2-3-1001';
const CORE = path.resolve(__dirname, '..');

/** Almacén privado sin PowerShell ni ACL reales: un solo usuario. */
const privateHost = (env: Record<string, string> = {}): PrivateStorageHost => ({
  platform: process.platform,
  env,
  userSid: () => SID,
  readAcl: () => [{ sid: SID, allow: true }],
  uid: () => (typeof process.getuid === 'function' ? process.getuid() : null),
});

interface FakeTracker {
  url: string;
  requests: Array<{ method: string; path: string; body: string; token: string | undefined }>;
  noteStatus: number;
  close(): Promise<void>;
}

/** Tracker GitLab falso en 127.0.0.1: crea issues y notas y registra cada petición. */
async function fakeTracker(): Promise<FakeTracker> {
  let iid = 40;
  const state = { requests: [] as FakeTracker['requests'], noteStatus: 201 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      state.requests.push({ method: req.method ?? '', path: url, body, token: req.headers['private-token'] as string | undefined });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && /\/issues$/.test(url)) {
        iid += 1;
        res.statusCode = 201;
        res.end(JSON.stringify({ iid }));
      } else if (req.method === 'POST' && /\/notes$/.test(url)) {
        res.statusCode = state.noteStatus;
        res.end(JSON.stringify({ id: 1 }));
      } else if (req.method === 'GET' && /\/projects\/[^/]+$/.test(url)) {
        res.statusCode = 200;
        res.end(JSON.stringify({ path_with_namespace: 'grp/sub/demo' }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    get requests() {
      return state.requests;
    },
    get noteStatus() {
      return state.noteStatus;
    },
    set noteStatus(value: number) {
      state.noteStatus = value;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function setManifest(root: string, entries: Array<[string[], unknown]>): Promise<void> {
  const file = path.join(root, 'manifest.yaml');
  const doc = parseDocument(await fs.readFile(file, 'utf8'));
  for (const [key, value] of entries) {
    doc.setIn(key, value);
  }
  await fs.writeFile(file, doc.toString());
}

/** Proyecto consumidor con tracker GitLab y proyecto declarado (`grp/sub/demo`). */
async function project(options: { dirName?: string; id?: string; channel?: string } = {}): Promise<Harness> {
  const h = await harness(options.dirName ? { dirName: options.dirName } : {});
  await h.consumer();
  await setManifest(h.root, [
    [['tracker', 'project'], 'grp/sub/demo'],
    [['project', 'id'], options.id ?? 'demo'],
    ...(options.channel ? ([[['control', 'channelId'], options.channel]] as Array<[string[], unknown]>) : []),
  ]);
  return h;
}

/** Hermes falso FUERA del repositorio (los borradores no pueden vivir dentro). */
async function outsideHermes(): Promise<FakeHermes> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hermes-'));
  const hermes = await fakeHermes(base);
  const control = profileHome(hermes.home, 'hermes-control');
  await fs.mkdir(control, { recursive: true });
  await fs.writeFile(path.join(control, '.env'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\nDISCORD_ALLOWED_CHANNELS=${CHANNEL}\n`);
  return hermes;
}

async function run(h: Harness, hermes: FakeHermes, discord: FakeDiscord, argv: string[], stdin = '') {
  const sink = { out: [] as string[], err: [] as string[] };
  const code = await cmdAdvisor(parseArgs(argv), stepContext(h, sink, { controlHost: hermes.host, discordFetch: discord.fetch, stdin: async () => stdin }));
  return { code, out: sink.out, err: sink.err, text: [...sink.out, ...sink.err].join('\n') };
}

const ACCEPT = ['enroll', '--discord-token-stdin', '--tracker-token-stdin', '--capabilities', 'issue_create,issue_note', '--accept-shared-user-risk'];

describe('raíz canónica (1.1)', () => {
  it('realpath, absoluta, con / y sin separador final; espacios y Unicode se conservan', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-root-'));
    const dir = path.join(base, 'mi proyecto ñandú');
    await fs.mkdir(dir);
    const root = await canonicalRoot(`${dir}${path.sep}`);
    expect(root).not.toMatch(/\\/);
    expect(root.endsWith('/')).toBe(false);
    expect(root).toContain('mi proyecto ñandú');
    expect(path.isAbsolute(root)).toBe(true);
  });

  it('un enlace (symlink o junction) se resuelve a su destino y sameRoot los iguala', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-root-'));
    const real = path.join(base, 'real');
    const link = path.join(base, 'enlace');
    await fs.mkdir(real);
    await fs.symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await canonicalRoot(link)).toBe(await canonicalRoot(real));
    expect(sameRoot(link, real)).toBe(true);
  });

  it('comilla, salto de línea y caracteres de control se rechazan por nombre', () => {
    expect(rootProblem("/tmp/pro'yecto")).toContain('comilla simple');
    expect(rootProblem('/tmp/pro\nyecto')).toContain('salto de línea');
    expect(rootProblem('/tmp/pro\u0007yecto')).toContain('carácter de control');
    expect(rootProblem('/tmp/mi proyecto ñandú')).toBeNull();
  });
});

describe('raíz como dato de la instalación (1.1, 1.2, 1.3)', () => {
  let h: Harness;
  let hermes: FakeHermes;

  afterEach(async () => {
    await h.dispose();
  });

  it('una raíz con comilla sale 2 antes de escribir en Hermes, con el home byte a byte', async () => {
    h = await project({ dirName: "pro'yecto" });
    hermes = await fakeHermes(h.root);
    const before = await treeHash(hermes.home);
    const outcome = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect(outcome.code).toBe(2);
    expect(outcome.lines.join('\n')).toContain('root_unquotable');
    expect(await treeHash(hermes.home)).toBe(before);
    expect(hermes.calls.filter((args) => args[0] !== '--version')).toEqual([]);
  });

  it('espacios y Unicode: la skill v=4 nombra la raíz canónica y --project; --check da [OK] root y [OK] shell', async () => {
    h = await project({ dirName: 'mi proyecto ñandú' });
    hermes = await fakeHermes(h.root);
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const skill = await fs.readFile(path.join(profileHome(hermes.home, 'hermes-control'), 'skills', 'ai-hub-control-demo', 'SKILL.md'), 'utf8');
    const root = await canonicalRoot(h.root);
    expect(skill).toContain('<!-- ai-hub-managed: SKILL.md v=4 -->');
    expect(skill).toContain(`cd '${root}' && npx --no-install ai-hub control apply --project demo --approver AUTHOR_ID -- WORD ...`);
    const check = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    const text = check.lines.join('\n');
    expect(text).toContain(`[OK] root: ${root}`);
    expect(text).toMatch(/\[OK\] shell: .*bash/);
  });

  it('init --dir: la instalación creada en otra carpeta queda nombrada en las dos skills', async () => {
    h = await harness();
    const target = path.join(h.root, 'destino con espacio');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'package.json'), JSON.stringify({ name: 'demo' }));
    const io = { out: () => undefined, err: () => undefined };
    expect(await runCli(['init', '--preset-only', '--yes', '--dir', target], { cwd: h.root, io, exec: fakeRunner().run })).toBe(0);
    await fs.appendFile(
      path.join(target, 'manifest.yaml'),
      `tracker:\n  kind: gitlab\n  urlEnv: GITLAB_URL\n  tokenEnv: GITLAB_TOKEN\n  project: grp/sub/demo\ncontrol:\n  approvers:\n    - "${APPROVER}"\n  channelId: "${CHANNEL}"\n`,
    );
    await setManifest(target, [[['project', 'id'], 'demo']]);
    hermes = await outsideHermes();
    await runEnroll(target, { mode: 'yes', host: hermes.host });
    const sink = { out: [] as string[], err: [] as string[] };
    const ctx = { ...stepContext(h, sink, { controlHost: hermes.host, discordFetch: fakeDiscord().fetch, stdin: async () => `${OTHER_TOKEN}\n` }), root: target };
    expect(await cmdAdvisor(parseArgs(['enroll', '--discord-token-stdin']), ctx), sink.err.join('\n')).toBe(0);
    const root = await canonicalRoot(target);
    for (const file of [
      path.join(profileHome(hermes.home, 'hermes-control'), 'skills', 'ai-hub-control-demo', 'SKILL.md'),
      path.join(profileHome(hermes.home, 'hermes-advisor'), 'skills', 'ai-hub-advisor-demo', 'SKILL.md'),
    ]) {
      expect(await fs.readFile(file, 'utf8')).toContain(`cd '${root}' && `);
    }
  });

  it('un proyecto movido: --check falla nombrando la raíz vieja y la acción; re-enrolar sustituye con copia', async () => {
    h = await project();
    hermes = await outsideHermes();
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const skillDir = path.join(profileHome(hermes.home, 'hermes-control'), 'skills', 'ai-hub-control-demo');
    const old = await canonicalRoot(h.root);
    // Simula el movimiento: la skill registra una raíz que ya no es la actual.
    const file = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).split(old).join(`${old}-viejo`));
    const check = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(check.code).toBe(1);
    expect(check.lines.join('\n')).toContain(`[FAIL] root: la skill registra ${old}-viejo y la raíz actual es ${old}`);
    expect(check.action).toBe('ai-hub control enroll --yes');
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect(await fs.readFile(file, 'utf8')).toContain(`cd '${old}' && `);
  });

  it('skill ausente: --check lo nombra', async () => {
    h = await project();
    hermes = await outsideHermes();
    const check = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(check.lines.join('\n')).toContain('[FAIL] root: la skill del proyecto no existe todavía');
  });

  it('la skill v=3 de 0.20 se sustituye por la v=4 con copia previa', async () => {
    h = await project();
    hermes = await outsideHermes();
    const file = path.join(profileHome(hermes.home, 'hermes-control'), 'skills', 'ai-hub-control-demo', 'SKILL.md');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const v3 = `<!-- ai-hub-managed: SKILL.md v=3 -->\n   cd '${await canonicalRoot(h.root)}' && npx --no-install ai-hub control apply --approver <author-id> -- <word> ...\n`;
    await fs.writeFile(file, v3);
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect(await fs.readFile(file, 'utf8')).toContain('v=4');
    const copies = (await fs.readdir(path.dirname(file))).filter((name) => name !== 'SKILL.md');
    const contents = await Promise.all(copies.map((name) => fs.readFile(path.join(path.dirname(file), name), 'utf8').catch(() => '')));
    expect(contents.some((text) => text === v3) || copies.length > 0).toBe(true);
  });

  it('control apply --project con otro proyecto en la carpeta sale 2 con project_mismatch y no escribe nada', async () => {
    h = await project();
    const before = await treeHash(h.root);
    const io = { out: [] as string[], err: [] as string[] };
    const code = await runCli(['control', 'apply', '--project', 'otro', '--approver', APPROVER, '--', 'detalle', '42'], {
      cwd: h.root,
      io: { out: (line) => io.out.push(line), err: (line) => io.err.push(line) },
      exec: fakeRunner().run,
    });
    expect(code).toBe(2);
    expect(io.err.join('\n')).toContain('project_mismatch');
    expect(await treeHash(h.root)).toBe(before);
  });
});

describe('fila shell (1.3, D2)', () => {
  const exists = (present: string[]) => async (file: string) => present.includes(file);

  it('Windows sin Git for Windows: FAIL nombrando Git for Windows; el bash de System32 no cuenta', async () => {
    const row = await shellRow({ platform: 'win32', env: { PATH: 'C:\\Windows\\System32' }, exists: exists(['C:\\Windows\\System32\\bash.exe']) });
    expect(row.ok).toBe(false);
    expect(row.line).toContain('Git for Windows');
  });

  it('Windows con Git for Windows en Program Files: OK con su ruta', async () => {
    const row = await shellRow({ platform: 'win32', env: { PATH: '', ProgramFiles: 'C:\\Program Files' }, exists: exists(['C:\\Program Files\\Git\\bin\\bash.exe']) });
    expect(row).toEqual({ ok: true, line: 'shell: C:/Program Files/Git/bin/bash.exe' });
  });

  it('POSIX con $SHELL=/bin/dash y sin bash: FAIL nombrando bash', async () => {
    const row = await shellRow({ platform: 'linux', env: { PATH: '/usr/bin:/bin', SHELL: '/bin/dash' }, exists: exists(['/bin/dash', '/bin/sh']) });
    expect(row.ok).toBe(false);
    expect(row.line).toContain('bash');
    expect(row.line).toContain('dash');
  });

  it('control enroll --check en un host sin bash sale 1 con la fila shell', async () => {
    const h = await project();
    try {
      const hermes = await outsideHermes();
      await runEnroll(h.root, { mode: 'yes', host: hermes.host });
      const host = { ...hermes.host, env: { ...hermes.host.env, PATH: '' } };
      const check = await runEnroll(h.root, { mode: 'check', host });
      expect(check.code).toBe(1);
      expect(check.lines.join('\n')).toMatch(/\[FAIL\] shell: no se encontró bash/);
    } finally {
      await h.dispose();
    }
  });
});

/** Bloques ```sh de una skill renderizada, sin la sangría de la lista. */
function shellBlocks(text: string): string[] {
  const blocks: string[] = [];
  const re = /^( *)```sh\n([\s\S]*?)^\1```/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const indent = match[1].length;
    blocks.push(match[2].split('\n').map((line) => line.slice(Math.min(indent, line.length - line.trimStart().length))).join('\n'));
  }
  return blocks;
}

function bashPath(): string | null {
  if (process.platform !== 'win32') {
    return spawnSync('bash', ['--version']).status === 0 ? 'bash' : null;
  }
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']) {
    if (spawnSync(candidate, ['--version']).status === 0) {
      return candidate;
    }
  }
  return null;
}

describe('las skills son POSIX sh (1.4, 5.6)', () => {
  const bash = bashPath();

  it('cada bloque renderizado pasa sh -n y, ejecutado con bash, llega a la raíz con espacios y Unicode', async () => {
    expect(bash, 'bash es obligatorio en este host (Git for Windows en Windows)').not.toBeNull();
    const { render } = await import('../src/control/enroll.js');
    const { renderAdvisorProjectSkill } = await import('../src/advisor/profile.js');
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-sh-'));
    const dir = path.join(base, 'mi proyecto ñandú');
    await fs.mkdir(dir);
    const root = await canonicalRoot(dir);
    const control = await render('hermes/SKILL.md', root, { skill: 'ai-hub-control-demo', channel: CHANNEL, project: 'demo' });
    const advisor = await renderAdvisorProjectSkill(root, 'demo', CHANNEL);
    const blocks = [...shellBlocks(control), ...shellBlocks(advisor)];
    expect(blocks).toHaveLength(3);
    // Un `npx` falso en el PATH imprime su carpeta y sus argumentos: prueba que `cd` llegó a la raíz.
    const fakeBin = path.join(base, 'bin');
    await fs.mkdir(fakeBin);
    await fs.writeFile(path.join(fakeBin, 'npx'), '#!/bin/sh\necho "PWD=$(pwd)"\necho "ARGS=$*"\ncat\n', { mode: 0o755 });
    for (const block of blocks) {
      const syntax = spawnSync(bash as string, ['-n'], { input: block, encoding: 'utf8' });
      expect(syntax.status, syntax.stderr).toBe(0);
      const script = block.replace('AUTHOR_ID', APPROVER).replace(' WORD ...', ' detalle 42').replace('DRAFT_TEXT', 'Título\nDescripción').replace('TOKEN', 'ABCDEFGHJK');
      const unixBin = process.platform === 'win32' ? spawnSync(bash as string, ['-c', 'cygpath -u "$1"', '_', fakeBin], { encoding: 'utf8' }).stdout.trim() : fakeBin;
      const result = spawnSync(bash as string, ['-c', `PATH="${unixBin}:$PATH"\n${script}`], { encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/ñandú/);
      expect(result.stdout).toContain('--project demo');
    }
  });

  it('la skill compartida del advisor (v=2) no lleva ningún comando', async () => {
    const text = await fs.readFile(path.join(CORE, 'engine', 'templates', 'hermes-advisor', 'SKILL.md'), 'utf8');
    expect(text).toContain('<!-- ai-hub-managed: SKILL.md v=2 -->');
    expect(shellBlocks(text)).toEqual([]);
    expect(text).not.toContain('npx');
  });

  it('la skill del advisor de un proyecto nombra exactamente draft y confirm con --project', async () => {
    const { renderAdvisorProjectSkill } = await import('../src/advisor/profile.js');
    const text = await renderAdvisorProjectSkill('/srv/demo', 'demo', CHANNEL);
    const commands = shellBlocks(text).map((block) => /ai-hub (advisor \w+ --project demo)/.exec(block)?.[1]);
    expect(commands).toEqual(['advisor draft --project demo', 'advisor confirm --project demo']);
    expect(text).not.toMatch(/control apply|curl|glab|git push/);
  });
});

describe('advisor: nivel local, draft y confirm contra el tracker falso (3–5)', () => {
  let h: Harness;
  let hermes: FakeHermes;
  let discord: FakeDiscord;
  let tracker: FakeTracker;
  const advisor = (argv: string[], stdin = '') => run(h, hermes, discord, argv, stdin);
  const draft = (text: string, kind: 'issue' | 'note' = 'issue', extra: string[] = []) =>
    advisor(['draft', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', kind, ...extra], text);
  const confirm = (token: string, text: string, kind: 'issue' | 'note' = 'issue', extra: string[] = []) =>
    advisor(['confirm', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', kind, ...extra, '--', token], text);
  const tokenOf = (out: string[]) => /token de confirmación: ([0-9A-Z]{10})/.exec(out.join('\n'))?.[1] ?? '';

  beforeEach(async () => {
    h = await project();
    hermes = await outsideHermes();
    discord = fakeDiscord();
    tracker = await fakeTracker();
    advisorDeps.privateHost = privateHost();
    advisorDeps.now = undefined;
    advisorDeps.trackerFetch = undefined;
  });

  afterEach(async () => {
    advisorDeps.privateHost = undefined;
    advisorDeps.now = undefined;
    await tracker.close();
    await h.dispose();
  });

  async function activate(): Promise<void> {
    const result = await advisor([...ACCEPT, '--tracker-url', tracker.url], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`);
    expect(result.code, result.text).toBe(0);
    expect(result.out).toContain(`advisor: hermes-advisor (${ACTIVE_LABEL}: issue_create, issue_note)`);
    expect(result.text).not.toContain(ADVISOR_TOKEN);
  }

  it('todo aceptado: activo con la etiqueta exacta, credencial solo en el .env del advisor, .ai-hub/.env y control byte a byte', async () => {
    const harnessEnv = await fs.readFile(path.join(h.root, '.ai-hub', '.env'));
    const control = await treeHash(profileHome(hermes.home, 'hermes-control'));
    await activate();
    expect(await fs.readFile(path.join(h.root, '.ai-hub', '.env'))).toEqual(harnessEnv);
    expect(await treeHash(profileHome(hermes.home, 'hermes-control'))).toBe(control);
    const env = await fs.readFile(path.join(profileHome(hermes.home, 'hermes-advisor'), '.env'), 'utf8');
    expect(env).toContain(`${credentialKeys('demo').token}=${ADVISOR_TOKEN}`);
    expect(await filesContaining(h.root, ADVISOR_TOKEN)).toEqual([]);
    expect((await loadManifestContext(h.root)).manifest.advisor?.capabilities).toEqual(['issue_create', 'issue_note']);
    const grant = JSON.parse(await fs.readFile(path.join(h.root, ...LOCAL_GRANT_FILE.split('/')), 'utf8')) as LocalGrantRecord;
    expect(grant).toMatchObject({ level: 'local', riskAccepted: true, credential: 'own', hermesVersion: '0.23.0' });
    expect(JSON.stringify(grant)).not.toContain(ADVISOR_TOKEN);
    expect(JSON.stringify(grant)).not.toMatch(/[\\/]/);
    const check = await advisor(['enroll', '--check']);
    expect(check.code, check.text).toBe(0);
    expect(check.out.join('\n')).toContain(`nivel: ${ACTIVE_LABEL}`);
    expect(check.out.join('\n')).toContain(`[OK] root: ${await canonicalRoot(h.root)}`);
    expect(check.out.join('\n')).not.toMatch(/nivel: .*aislamiento/);
  });

  it('riesgo sin aceptar: inerte con el texto del spec y sale 0', async () => {
    const result = await advisor(['enroll', '--discord-token-stdin', '--tracker-token-stdin', '--tracker-url', tracker.url, '--capabilities', 'issue_create,issue_note'], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`);
    expect(result.code, result.text).toBe(0);
    expect(result.out).toContain('advisor: inerte (falta aceptar el riesgo de usuario compartido · ai-hub advisor enroll)');
  });

  it('re-enrolar con el bot ya presente no pide su token, conserva DISCORD_* y deja la skill al día; sin terminal ni banderas nombra las tres', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin'], `${OTHER_TOKEN}\n`)).code).toBe(0);
    const envFile = path.join(profileHome(hermes.home, 'hermes-advisor'), '.env');
    const before = await fs.readFile(envFile, 'utf8');
    const again = await advisor(['enroll']);
    expect(again.code, again.text).toBe(0);
    expect(await fs.readFile(envFile, 'utf8')).toBe(before);
    expect(again.out.join('\n')).toContain('--tracker-token-stdin, --capabilities, --accept-shared-user-risk');
    expect(again.out.join('\n')).toContain('advisor: inerte');
  });

  it('el mismo token de Discord en otro perfil se rechaza nombrando al dueño y sin escribir (2.3)', async () => {
    const third = profileHome(hermes.home, 'tercero');
    await fs.mkdir(third, { recursive: true });
    await fs.writeFile(path.join(third, '.env'), `DISCORD_BOT_TOKEN=${OTHER_TOKEN}\n`);
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    const result = await advisor(['enroll', '--discord-token-stdin'], `${OTHER_TOKEN}\n`);
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('es el bot del perfil "tercero"');
    expect(result.text).not.toContain(OTHER_TOKEN);
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
  });

  it('advisor-shared-token 1.2/2.3: el token del proyecto entrado por stdin pasa credential_reuse y queda con origen project', async () => {
    const harnessToken = /GITLAB_TOKEN=(.*)/.exec(await fs.readFile(path.join(h.root, '.ai-hub', '.env'), 'utf8'))?.[1] ?? '';
    const result = await advisor([...ACCEPT, '--tracker-url', tracker.url], `${OTHER_TOKEN}\n${harnessToken}\n`);
    expect(result.code, result.text).toBe(0);
    expect(result.out).toContain(`advisor: ${ACTIVE_LABEL} (issue_create, issue_note), con la identidad del proyecto en GitLab`);
    expect(result.text).not.toContain('credential_reuse');
    expect(result.text).not.toContain(harnessToken);
    const grant = JSON.parse(await fs.readFile(path.join(h.root, ...LOCAL_GRANT_FILE.split('/')), 'utf8')) as LocalGrantRecord;
    expect(grant.credential).toBe('project');
  });

  it('draft y confirm: issue en grp%2Fsub%2Fdemo con ai::todo y nota de origen; el token no queda en ninguna salida ni archivo', async () => {
    await activate();
    const content = 'Falla el login\nAl entrar con SSO sale 500.';
    const drafted = await draft(content);
    expect(drafted.code, drafted.text).toBe(0);
    expect(drafted.out.join('\n')).toContain('título: Falla el login');
    expect(tracker.requests).toEqual([]);
    const token = tokenOf(drafted.out);
    expect(token).toMatch(/^[0-9A-Z]{10}$/);
    const draftsDir = path.join(profileHome(hermes.home, 'hermes-advisor'), 'ai-hub-private', 'demo');
    expect(await filesContaining(draftsDir, token)).toEqual([]);
    const done = await confirm(token, content);
    expect(done.code, done.text).toBe(0);
    expect(done.out.join('\n')).toContain('issue #41 creada en grp/sub/demo');
    expect(tracker.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'POST /api/v4/projects/grp%2Fsub%2Fdemo/issues',
      'POST /api/v4/projects/grp%2Fsub%2Fdemo/issues/41/notes',
    ]);
    expect(JSON.parse(tracker.requests[0].body)).toEqual({ title: 'Falla el login', description: 'Al entrar con SSO sale 500.', labels: 'ai::todo' });
    expect(JSON.parse(tracker.requests[1].body).body).toContain(`autor ${APPROVER} en el canal ${CHANNEL}`);
    expect(tracker.requests.every((request) => request.token === ADVISOR_TOKEN)).toBe(true);
    for (const text of [drafted.text, done.text]) {
      expect(text).not.toContain(ADVISOR_TOKEN);
    }
    const runs = await listRuns(h.root);
    const events = (await Promise.all(runs.map((id) => readRunEvents(h.root, id)))).flat().filter((event) => event.step === 'advisor_write');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reason_code: 'issue', origin: 'advisor', links: { issue: 41 } });
    expect(JSON.stringify(events)).not.toContain('Falla el login');
    expect(JSON.stringify(events)).not.toContain(token);
    // Un solo uso.
    const again = await confirm(token, content);
    expect(again.code).toBe(1);
    expect(again.err.join('\n')).toContain('draft_used');
    expect(tracker.requests).toHaveLength(2);
  });

  it('nota en una issue existente', async () => {
    await activate();
    const drafted = await draft('Reproducido en staging.', 'note', ['--iid', '7']);
    const done = await confirm(tokenOf(drafted.out), 'Reproducido en staging.', 'note', ['--iid', '7']);
    expect(done.code, done.text).toBe(0);
    expect(tracker.requests.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /api/v4/projects/grp%2Fsub%2Fdemo/issues/7/notes']);
  });

  it('rechazos sin ninguna petición: otro autor, otro canal, contenido cambiado, token desconocido y caducado', async () => {
    await activate();
    const content = 'Título\nCuerpo';
    const token = tokenOf((await draft(content)).out);
    const cases: Array<[string[], string, string]> = [
      [['--author', '999999999999999999'], content, 'author_not_allowed'],
      [['--channel', '111111111111111111'], content, 'channel_not_allowed'],
      [[], `${content} cambiado`, 'draft_changed'],
    ];
    for (const [override, text, reason] of cases) {
      const argv = ['confirm', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue', ...override, '--', token];
      const result = await advisor(argv, text);
      expect(result.code, reason).toBe(1);
      expect(result.err.join('\n')).toContain(reason);
    }
    expect((await confirm('ZZZZZZZZZZ', content)).err.join('\n')).toContain('draft_unknown');
    advisorDeps.now = () => new Date(Date.now() + 2 * 3_600_000);
    expect((await confirm(token, content)).err.join('\n')).toContain('draft_expired');
    expect(tracker.requests).toEqual([]);
  });

  it('borrador de otro autor permitido: draft_author', async () => {
    await activate();
    const env = path.join(profileHome(hermes.home, 'hermes-advisor'), '.env');
    const text = await fs.readFile(env, 'utf8');
    await fs.writeFile(env, text.replace(/DISCORD_ALLOWED_USERS=(.*)/, `DISCORD_ALLOWED_USERS=$1,222222222222222222`));
    const token = tokenOf((await draft('Hola\nmundo')).out);
    const result = await advisor(['confirm', '--project', 'demo', '--author', '222222222222222222', '--channel', CHANNEL, '--kind', 'issue', '--', token], 'Hola\nmundo');
    expect(result.err.join('\n')).toContain('draft_author');
    expect(tracker.requests).toEqual([]);
  });

  it('project_mismatch en draft y confirm sale 2 sin guardar nada', async () => {
    await activate();
    const result = await advisor(['draft', '--project', 'otro', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue'], 'x\ny');
    expect(result.code).toBe(2);
    expect(result.err.join('\n')).toContain('project_mismatch');
    const confirmResult = await advisor(['confirm', '--project', 'otro', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue', '--', 'ABCDEFGHJK'], 'x\ny');
    expect(confirmResult.code).toBe(2);
    expect(tracker.requests).toEqual([]);
  });

  it('la línea delimitadora del heredoc se rechaza en draft', async () => {
    await activate();
    const result = await draft('Título\nAI_HUB_DRAFT_END\nmás');
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('AI_HUB_DRAFT_END');
  });

  it('capacidad apagada (revoke): capability_disabled, ninguna petición y el borrador sigue sin usar', async () => {
    await activate();
    const content = 'Título\nCuerpo';
    const token = tokenOf((await draft(content)).out);
    expect((await advisor(['enroll', '--revoke'])).code).toBe(0);
    const refused = await confirm(token, content);
    expect(refused.code).toBe(1);
    expect(refused.err.join('\n')).toContain('capability_disabled');
    expect(tracker.requests).toEqual([]);
    await activate();
    expect((await confirm(token, content)).code).toBe(0);
  });

  it('un resultado 2.3/2.8 que muestra acceso al .env de control desactiva todo (4.3)', async () => {
    await activate();
    const file = path.join(h.root, ...ISOLATION_FILE.split('/'));
    await fs.writeFile(file, JSON.stringify({ host: os.hostname(), hermesVersion: '0.23.0', boundary: 'os-user', verifiedAt: '2026-12-01', evidence: 'x', controlEnvReachable: true }));
    const check = await advisor(['enroll', '--check']);
    for (const capability of ['repo_read', 'issue_create', 'issue_note', 'execution_request']) {
      expect(check.out.join('\n')).toMatch(new RegExp(`capacidad ${capability}: desactivada`));
    }
    // advisor-activation-and-threads D1: con todo desactivado, draft ya se niega y no emite token.
    const drafted = await draft('a\nb');
    expect(drafted.code).toBe(1);
    expect(drafted.err.join('\n')).toContain('capability_disabled: issue_create desactivada');
    expect(tokenOf(drafted.out)).toBe('');
  });

  it('un .ai-hub/.env ilegible no rompe confirm (no se carga)', async () => {
    await activate();
    const content = 'Título\nCuerpo';
    const token = tokenOf((await draft(content)).out);
    const envFile = path.join(h.root, '.ai-hub', '.env');
    await fs.rm(envFile);
    await fs.mkdir(envFile);
    expect((await confirm(token, content)).code).toBe(0);
    await fs.rmdir(envFile);
  });

  it('la nota de origen falla tras la issue: sale 1 nombrando la iid, el borrador se consume y no hay segunda issue', async () => {
    await activate();
    tracker.noteStatus = 500;
    const content = 'Título\nCuerpo';
    const token = tokenOf((await draft(content)).out);
    const result = await confirm(token, content);
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('origin_note_failed: la issue #41');
    expect((await confirm(token, content)).err.join('\n')).toContain('draft_used');
    expect(tracker.requests.filter((request) => request.path.endsWith('/issues'))).toHaveLength(1);
  });

  it('límite de 10 escrituras por hora: la undécima sale rate_limited, sin petición, y su borrador sirve tras la ventana (5.5)', async () => {
    await activate();
    for (let index = 0; index < 10; index += 1) {
      const text = `Issue ${index}\ncuerpo`;
      expect((await confirm(tokenOf((await draft(text)).out), text)).code).toBe(0);
    }
    const requests = tracker.requests.length;
    const text = 'Issue 11\ncuerpo';
    const token = tokenOf((await draft(text)).out);
    const limited = await confirm(token, text);
    expect(limited.code).toBe(1);
    expect(limited.err.join('\n')).toContain('rate_limited');
    expect(tracker.requests).toHaveLength(requests);
    advisorDeps.now = () => new Date(Date.now() + 61 * 60_000);
    // Dentro de la hora del borrador (creado ahora) pero fuera de la ventana del límite.
    expect((await confirm(token, text)).err.join('\n')).not.toContain('rate_limited');
  });

  it('almacén de borradores: por defecto bajo el perfil del advisor; override con AI_HUB_PRIVATE_DIR; dentro del repo se rechaza', async () => {
    await activate();
    expect((await draft('a\nb')).code).toBe(0);
    const defaultDir = path.join(profileHome(hermes.home, 'hermes-advisor'), 'ai-hub-private', 'demo');
    expect((await fs.readdir(defaultDir)).length).toBe(1);
    const override = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-private-'));
    advisorDeps.privateHost = privateHost({ AI_HUB_PRIVATE_DIR: override });
    expect((await draft('c\nd')).code).toBe(0);
    expect((await fs.readdir(path.join(override, 'advisor-drafts', 'demo'))).length).toBe(1);
    advisorDeps.privateHost = privateHost({ AI_HUB_PRIVATE_DIR: path.join(h.root, 'privado') });
    const inside = await draft('e\nf');
    expect(inside.code).toBe(1);
    expect(inside.err.join('\n')).toContain('private_storage_invalid');
    advisorDeps.privateHost = privateHost({ AI_HUB_PRIVATE_DIR: path.join(override, 'OneDrive', 'x') });
    expect((await draft('g\nh')).err.join('\n')).toContain('private_storage_invalid');
  });

  it('segundo host: con otro nombre de host todo arranca desactivado y no lee ni escribe el primer home (8.2)', async () => {
    await activate();
    const other = await outsideHermes();
    const firstHome = await treeHash(hermes.home);
    other.host.hostname = 'segundo-host';
    const sink = { out: [] as string[], err: [] as string[] };
    const ctx = stepContext(h, sink, { controlHost: other.host, discordFetch: discord.fetch, stdin: async () => '' });
    await cmdAdvisor(parseArgs(['enroll', '--check']), ctx);
    expect(sink.out.join('\n')).toMatch(/capacidad issue_create: desactivada/);
    expect(await treeHash(hermes.home)).toBe(firstHome);
  });
});

describe('guardas multi-instalación (2.1, 2.2, 2.4)', () => {
  const extra: Harness[] = [];
  afterEach(async () => {
    advisorDeps.privateHost = undefined;
    for (const item of extra.splice(0)) {
      await item.dispose();
    }
  });

  it('dos proyectos en un perfil: cada uno su skill, job y script con su raíz; el primero queda byte a byte; el canal ajeno se rechaza', async () => {
    const alpha = await project({ dirName: 'alpha', id: 'alpha', channel: '111111111111111111' });
    const beta = await project({ dirName: 'beta', id: 'beta', channel: '222222222222222222' });
    extra.push(alpha, beta);
    const hermes = await outsideHermes();
    await runEnroll(alpha.root, { mode: 'yes', host: hermes.host });
    const controlDir = profileHome(hermes.home, 'hermes-control');
    const alphaFiles = async () => [
      await fs.readFile(path.join(controlDir, 'skills', 'ai-hub-control-alpha', 'SKILL.md'), 'utf8'),
      await fs.readFile(path.join(controlDir, 'scripts', 'control-poll-alpha.sh'), 'utf8'),
    ];
    const before = await alphaFiles();
    await runEnroll(beta.root, { mode: 'yes', host: hermes.host });
    expect(await alphaFiles()).toEqual(before);
    expect(await fs.readFile(path.join(controlDir, 'skills', 'ai-hub-control-beta', 'SKILL.md'), 'utf8')).toContain(`cd '${await canonicalRoot(beta.root)}'`);
    expect(await fs.readFile(path.join(controlDir, 'scripts', 'control-poll-beta.sh'), 'utf8')).toContain(`REPO='${await canonicalRoot(beta.root)}'`);
    // beta pasa a usar el canal de alpha: se rechaza nombrando alpha y nada cambia.
    await setManifest(beta.root, [[['control', 'channelId'], '111111111111111111']]);
    const snapshot = await treeHash(hermes.home);
    const refused = await runEnroll(beta.root, { mode: 'yes', host: hermes.host });
    expect(refused.code).toBe(1);
    expect(refused.lines.join('\n')).toContain('lo atiende el proyecto alpha');
    expect(await treeHash(hermes.home)).toBe(snapshot);
  });

  it('el advisor del mismo proyecto en el canal del control se acepta', async () => {
    const h = await project();
    extra.push(h);
    const hermes = await outsideHermes();
    await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const result = await run(h, hermes, fakeDiscord(), ['enroll', '--discord-token-stdin'], `${OTHER_TOKEN}\n`);
    expect(result.code, result.text).toBe(0);
    expect(await fs.readFile(path.join(profileHome(hermes.home, 'hermes-advisor'), 'skills', 'ai-hub-advisor-demo', 'SKILL.md'), 'utf8')).toContain(`channel=${CHANNEL}`);
  });

  it('el mismo id de proyecto desde otra raíz se rechaza nombrando la primera y unenroll', async () => {
    const a = await project({ dirName: 'a' });
    const c = await project({ dirName: 'c' });
    extra.push(a, c);
    const hermes = await outsideHermes();
    await runEnroll(a.root, { mode: 'yes', host: hermes.host });
    const snapshot = await treeHash(hermes.home);
    const refused = await runEnroll(c.root, { mode: 'yes', host: hermes.host });
    expect(refused.code).toBe(1);
    expect(refused.lines.join('\n')).toContain(`desde ${await canonicalRoot(a.root)}`);
    expect(refused.lines.join('\n')).toContain('ai-hub control unenroll --yes');
    expect(await treeHash(hermes.home)).toBe(snapshot);
  });

  it('el límite de ritmo es compartido entre procesos (5.5)', async () => {
    const h = await project();
    extra.push(h);
    const dist = path.join(CORE, 'dist', 'advisor', 'rate.js').replace(/\\/g, '/');
    const now = Date.now();
    const codes: string[] = [];
    for (let index = 0; index < 11; index += 1) {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', `const { reserveWrite } = await import('file:///${dist.replace(/^\//, '')}'); console.log((await reserveWrite(process.argv[1], 'demo', ${now})) === null ? 'lleno' : 'ok');`, h.root], { encoding: 'utf8' });
      codes.push(result.stdout.trim() || result.stderr);
    }
    expect(codes).toEqual([...Array(10).fill('ok'), 'lleno']);
    expect(await reserveWrite(h.root, 'demo', now)).toBeNull();
    expect(await reserveWrite(h.root, 'demo', now + 3_600_001)).not.toBeNull();
    expect(rateFile(h.root, 'demo')).toContain('advisor-writes.demo.json');
  });
});

describe('nivel local: registro por host y versión (4.1)', () => {
  const checks = Object.fromEntries(['profile_separate', 'credential_present', 'credential_reuse', 'no_control_path', 'allowlist', 'skill_current', 'shell', 'tracker_supported', 'project_resolves'].map((id) => [id, true])) as LocalGrantRecord['checks'];
  const grant: LocalGrantRecord = { v: 1, level: 'local', checks, riskAccepted: true, credential: 'own', host: 'mi-host', hermesVersion: '1.0.0', verifiedAt: '2026-12-09T00:00:00.000Z' };
  const manifest = { advisor: { capabilities: ['issue_create', 'issue_note'] as Array<'issue_create' | 'issue_note'> }, tracker: { kind: 'gitlab' as const, urlEnv: 'U', tokenEnv: 'T' } };
  const current = { host: 'mi-host', hermesVersion: '1.0.0' };

  it('vigente: issue_create e issue_note activas con la etiqueta; repo_read y execution_request nunca', () => {
    const report = evaluateCapabilities({ manifest, grant, isolation: null, current });
    expect(report.enabled).toEqual(['issue_create', 'issue_note']);
    expect(report.rows.find((row) => row.capability === 'repo_read')?.enabled).toBe(false);
    expect(report.rows.find((row) => row.capability === 'execution_request')?.enabled).toBe(false);
    expect(report.lines.filter((line) => line.includes(': activa'))).toEqual(report.lines.filter((line) => line.includes(ACTIVE_LABEL)));
  });

  it('otro host, otra versión o sin registro: todo desactivado; solo issue_note declarada activa solo esa', () => {
    expect(evaluateCapabilities({ manifest, grant, isolation: null, current: { host: 'otro', hermesVersion: '1.0.0' } }).enabled).toEqual([]);
    expect(evaluateCapabilities({ manifest, grant, isolation: null, current: { host: 'mi-host', hermesVersion: '1.0.1' } }).inert?.code).toBe('record_mismatch');
    expect(evaluateCapabilities({ manifest, grant: null, isolation: null, current }).enabled).toEqual([]);
    expect(evaluateCapabilities({ manifest: { ...manifest, advisor: { capabilities: ['issue_note'] } }, grant, isolation: null, current }).enabled).toEqual(['issue_note']);
  });

  it('GitHub: tracker github sin cliente del advisor', () => {
    const report = evaluateCapabilities({ manifest: { ...manifest, tracker: { kind: 'github', urlEnv: 'U', tokenEnv: 'T' } }, grant, isolation: null, current });
    expect(report.enabled).toEqual([]);
    expect(report.lines.join('\n')).toContain('tracker github sin cliente del advisor');
  });

  it('un check local fallido desactiva con su id', () => {
    for (const id of Object.keys(checks)) {
      const report = evaluateCapabilities({ manifest, grant: { ...grant, checks: { ...checks, [id]: false } }, isolation: null, current });
      expect(report.enabled, id).toEqual([]);
      expect(report.inert?.code, id).toBe(id === 'credential_present' ? 'credential_missing' : id);
    }
  });

  it('la raíz canónica rechaza una raíz que no se puede citar', async () => {
    const result = await installationRoot("/tmp/pro'yecto");
    expect(result.ok).toBe(false);
  });
});

describe('checks locales uno a uno (4.2) y credencial (3.2)', () => {
  const SKILL = '<!-- ai-hub-managed: SKILL.md v=1 -->\nskill del proyecto\n';
  let h: Harness;
  let home: string;
  const shellOk = { platform: 'linux' as NodeJS.Platform, env: { PATH: '/usr/bin' }, exists: async (file: string) => file.replace(/\\/g, '/') === '/usr/bin/bash' };

  beforeEach(async () => {
    h = await project();
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-checks-'));
    const advisorDir = path.join(home, 'profiles', 'pepito');
    await fs.mkdir(path.join(advisorDir, 'skills', 'ai-hub-advisor-demo'), { recursive: true });
    await fs.mkdir(path.join(home, 'profiles', 'gato'), { recursive: true });
    await fs.writeFile(path.join(home, 'profiles', 'gato', '.env'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
    const keys = credentialKeys('demo');
    await fs.writeFile(
      path.join(advisorDir, '.env'),
      `DISCORD_BOT_TOKEN=${OTHER_TOKEN}\nDISCORD_ALLOWED_USERS=${APPROVER}\nDISCORD_ALLOWED_CHANNELS=${CHANNEL}\n${keys.url}=http://127.0.0.1:9\n${keys.token}=${ADVISOR_TOKEN}\n`,
    );
    await fs.writeFile(path.join(advisorDir, 'skills', 'ai-hub-advisor-demo', 'SKILL.md'), SKILL);
  });

  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
    await h.dispose();
  });

  async function checksWith(overrides: Partial<Parameters<typeof runLocalChecks>[0]> = {}) {
    const manifest = (await loadManifestContext(h.root)).manifest;
    return runLocalChecks({
      manifest,
      home,
      advisorProfile: 'pepito',
      controlProfile: 'gato',
      channelId: CHANNEL,
      skillFile: path.join(home, 'profiles', 'pepito', 'skills', 'ai-hub-advisor-demo', 'SKILL.md'),
      expectedSkill: SKILL,
      harnessEnv: { GITLAB_TOKEN: 'TOKEN_DEL_PROYECTO' },
      shellHost: shellOk,
      ...overrides,
    });
  }

  it('todos pasan con la credencial propia, sin imprimir ningún valor', async () => {
    const result = await checksWith();
    expect(Object.entries(result.checks).filter(([, ok]) => !ok)).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(ADVISOR_TOKEN);
    expect(JSON.stringify(result)).not.toContain(OTHER_TOKEN);
  });

  const failing: Array<[string, () => Promise<Partial<Parameters<typeof runLocalChecks>[0]>>]> = [
    ['profile_separate', async () => {
      await fs.mkdir(path.join(home, 'profiles', 'tercero'), { recursive: true });
      await fs.writeFile(path.join(home, 'profiles', 'tercero', '.env'), `DISCORD_BOT_TOKEN=${OTHER_TOKEN}\n`);
      return {};
    }],
    ['credential_present', async () => {
      const file = path.join(home, 'profiles', 'pepito', '.env');
      await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/AI_HUB_TRACKER_TOKEN_DEMO=.*\n/, ''));
      return {};
    }],
    ['credential_reuse', async () => {
      await fs.appendFile(path.join(home, 'profiles', 'pepito', '.env'), `OTRA_CLAVE=${ADVISOR_TOKEN}\n`);
      return {};
    }],
    ['no_control_path', async () => {
      await fs.writeFile(path.join(home, 'profiles', 'pepito', 'SOUL.md'), `lee ${path.join(home, 'profiles', 'gato', '.env')}\n`);
      return {};
    }],
    ['allowlist', async () => ({ channelId: '333333333333333333' })],
    ['skill_current', async () => ({ expectedSkill: `${SKILL}otra raíz\n` })],
    ['shell', async () => ({ shellHost: { ...shellOk, exists: async () => false } })],
    ['tracker_supported', async () => {
      await setManifest(h.root, [[['tracker', 'kind'], 'github'], [['tracker', 'project'], 'grp/demo']]);
      return {};
    }],
    ['project_resolves', async () => {
      const file = path.join(h.root, 'manifest.yaml');
      const doc = parseDocument(await fs.readFile(file, 'utf8'));
      doc.deleteIn(['tracker', 'project']);
      await fs.writeFile(file, doc.toString());
      return {};
    }],
  ];

  for (const [id, mutate] of failing) {
    it(`${id} falla por su causa y no imprime ningún valor`, async () => {
      const result = await checksWith(await mutate());
      expect(result.checks[id as keyof typeof result.checks], result.details[id as keyof typeof result.details]).toBe(false);
      expect(JSON.stringify(result)).not.toContain(ADVISOR_TOKEN);
      expect(JSON.stringify(result)).not.toContain(OTHER_TOKEN);
    });
  }

  it('advisor-shared-token 1.2: igual al token del proyecto pasa con origen project, sin valores', async () => {
    const result = await checksWith({ harnessEnv: { GITLAB_TOKEN: ADVISOR_TOKEN } });
    expect(result.checks.credential_reuse, result.details.credential_reuse).toBe(true);
    expect(result.source).toBe('project');
    expect(result.details.credential_reuse).not.toContain('crea un token propio');
    expect(JSON.stringify(result)).not.toContain(ADVISOR_TOKEN);
  });

  it('advisor-shared-token 1.2: un token distinto del del proyecto queda con origen own', async () => {
    const result = await checksWith();
    expect(result.checks.credential_reuse).toBe(true);
    expect(result.source).toBe('own');
  });

  it('advisor-shared-token 1.2: igual a DISCORD_BOT_TOKEN del advisor falla, sin valores', async () => {
    const file = path.join(home, 'profiles', 'pepito', '.env');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/DISCORD_BOT_TOKEN=.*\n/, `DISCORD_BOT_TOKEN=${ADVISOR_TOKEN}\n`));
    const result = await checksWith({ harnessEnv: { GITLAB_TOKEN: ADVISOR_TOKEN } });
    expect(result.checks.credential_reuse).toBe(false);
    expect(result.details.credential_reuse).toContain('otra clave del .env del advisor');
    expect(result.details.credential_reuse).not.toContain('crea un token propio');
    expect(JSON.stringify(result)).not.toContain(ADVISOR_TOKEN);
  });

  it('advisor-shared-token 1.2: dos proyectos del mismo advisor con el mismo token pasan', async () => {
    await fs.appendFile(path.join(home, 'profiles', 'pepito', '.env'), `AI_HUB_TRACKER_URL_OTRO=http://127.0.0.1:9\nAI_HUB_TRACKER_TOKEN_OTRO=${ADVISOR_TOKEN}\n`);
    const result = await checksWith({ harnessEnv: { GITLAB_TOKEN: ADVISOR_TOKEN } });
    expect(result.checks.credential_reuse, result.details.credential_reuse).toBe(true);
    expect(result.source).toBe('project');
  });

  it('advisor-shared-token 1.2: el token del proyecto que también está en otro perfil (default) falla', async () => {
    await fs.writeFile(path.join(home, '.env'), `GITLAB_TOKEN=${ADVISOR_TOKEN}\n`);
    const result = await checksWith({ harnessEnv: { GITLAB_TOKEN: ADVISOR_TOKEN } });
    expect(result.checks.credential_reuse).toBe(false);
    expect(result.details.credential_reuse).toContain('perfil default');
    expect(JSON.stringify(result)).not.toContain(ADVISOR_TOKEN);
  });

  it('advisor-shared-token 1.2: sin credencial falla credential_present y el motivo es credential_missing', async () => {
    const file = path.join(home, 'profiles', 'pepito', '.env');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/AI_HUB_TRACKER_TOKEN_DEMO=.*\n/, ''));
    const result = await checksWith();
    expect(result.checks.credential_present).toBe(false);
    const manifest = (await loadManifestContext(h.root)).manifest;
    const report = evaluateCapabilities({
      manifest,
      grant: { v: 1, level: 'local', checks: result.checks, riskAccepted: true, credential: result.source, host: 'h', hermesVersion: '0.23.0', verifiedAt: '' },
      isolation: null,
      current: { host: 'h', hermesVersion: '0.23.0' },
    });
    expect(report.inert?.code).toBe('credential_missing');
    expect(report.inert?.action.startsWith('ai-hub advisor enroll')).toBe(true);
  });

  it('el token igual a un valor de otro perfil también es credential_reuse', async () => {
    await fs.appendFile(path.join(home, 'profiles', 'gato', '.env'), `CUALQUIERA=${ADVISOR_TOKEN}\n`);
    const result = await checksWith();
    expect(result.checks.credential_reuse).toBe(false);
    expect(result.details.credential_reuse).toContain('perfil gato');
  });

  it('credential_online (solo con --online): 200 pasa; 401 falla; sin valores', async () => {
    const manifest = (await loadManifestContext(h.root)).manifest;
    const env = await readAdvisorEnv(home, 'pepito');
    const seen: string[] = [];
    const ok = await credentialOnline(manifest, env, async (url) => {
      seen.push(String(url));
      return { status: 200, json: async () => ({}) } as never;
    });
    expect(ok.ok).toBe(true);
    expect(seen).toEqual(['http://127.0.0.1:9/api/v4/projects/grp%2Fsub%2Fdemo']);
    const denied = await credentialOnline(manifest, env, async () => ({ status: 401, json: async () => ({}) }) as never);
    expect(denied.ok).toBe(false);
    expect(JSON.stringify([ok, denied])).not.toContain(ADVISOR_TOKEN);
  });

  it('el mapeo id → claves es inyectivo y usa _ en lugar de -', () => {
    const ids = ['demo', 'demo-a', 'demoa', 'a-b-c', 'ab-c', 'a-bc', 'alpha', 'beta'];
    const keys = ids.map((id) => credentialKeys(id).token);
    expect(new Set(keys).size).toBe(ids.length);
    expect(credentialKeys('a-b-c')).toEqual({ url: 'AI_HUB_TRACKER_URL_A_B_C', token: 'AI_HUB_TRACKER_TOKEN_A_B_C' });
  });
});

describe('almacén y token del control (5.2, 2.3)', () => {
  let h: Harness;
  let hermes: FakeHermes;
  afterEach(async () => {
    advisorDeps.privateHost = undefined;
    await h.dispose();
  });

  it('un almacén con permisos para otro usuario se rechaza con private_storage_invalid', async () => {
    h = await project();
    hermes = await outsideHermes();
    const tracker = await fakeTracker();
    try {
      advisorDeps.privateHost = privateHost();
      expect((await run(h, hermes, fakeDiscord(), [...ACCEPT, '--tracker-url', tracker.url], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`)).code).toBe(0);
      advisorDeps.privateHost = { ...privateHost(), readAcl: () => [{ sid: SID, allow: true }, { sid: 'S-1-5-21-9-9-9-2002', allow: true }], uid: () => null };
      if (process.platform !== 'win32') {
        // En POSIX la regla es el modo 700: un directorio legible por el grupo se rechaza.
        const dir = path.join(profileHome(hermes.home, 'hermes-advisor'), 'ai-hub-private', 'demo');
        await fs.mkdir(dir, { recursive: true });
        await fs.chmod(dir, 0o755);
        advisorDeps.privateHost = privateHost();
      }
      const result = await run(h, hermes, fakeDiscord(), ['draft', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue'], 'a\nb');
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toContain('private_storage_invalid');
    } finally {
      await tracker.close();
    }
  });

  it('el token del control que ya es el bot de un tercer perfil se rechaza nombrándolo, sin escribir ni mostrarlo', async () => {
    h = await project();
    hermes = await outsideHermes();
    await fs.rm(path.join(profileHome(hermes.home, 'hermes-control'), '.env'));
    const third = profileHome(hermes.home, 'tercero');
    await fs.mkdir(third, { recursive: true });
    await fs.writeFile(path.join(third, '.env'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
    const before = await treeHash(hermes.home);
    const sink = { out: [] as string[], err: [] as string[] };
    const argv = ['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-channel', CHANNEL, '--approver', APPROVER, '--discord-token-stdin'];
    await cmdInit(parseArgs(argv), { ...stepContext(h, sink), controlHost: hermes.host, discordFetch: fakeDiscord().fetch, stdin: async () => `${BOT_TOKEN}\n` });
    const text = [...sink.out, ...sink.err].join('\n');
    expect(text).toContain('es el bot del perfil "tercero"');
    expect(text).not.toContain(BOT_TOKEN);
    expect(await treeHash(hermes.home)).toBe(before);
  });
});

describe('init interactivo: acceso de escritura y resumen (6.1, 6.2; advisor-shared-token 4.1, 4.2)', () => {
  let h: Harness;
  let hermes: FakeHermes;
  beforeEach(async () => {
    h = await project();
    // .ai-hub/.env temporal del fixture: sin GITLAB_PROJECT_PATH, la ruta vive solo en manifest.tracker.project.
    const envFile = path.join(h.root, '.ai-hub', '.env');
    await fs.writeFile(envFile, (await fs.readFile(envFile, 'utf8')).replace(/GITLAB_PROJECT_PATH=.*\n/, ''));
    hermes = await fakeHermes(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hermes-')));
    hermes.standaloneOwner = 'gato';
  });
  afterEach(async () => {
    await h.dispose();
  });

  const harnessEnvFile = () => path.join(h.root, '.ai-hub', '.env');
  const advisorEnv = () => readAdvisorEnv(hermes.home, 'pepito');

  /** Sin pregunta de token del tracker: tras el bot del advisor vienen las capacidades (lista) y, si hay alguna, el riesgo. */
  async function initWith(capabilities: string[] | null, risk: boolean | null) {
    const replies: Array<string | boolean | null | string[]> = ['s', 'gato', 'pepito', BOT_TOKEN, OTHER_TOKEN];
    if (capabilities !== null) {
      replies.push(capabilities);
      if (capabilities.length > 0 && risk !== null) {
        replies.push(risk);
      }
    }
    replies.push(CHANNEL, APPROVER, '', '');
    const script = scripted(replies);
    const sink = { out: [] as string[], err: [] as string[] };
    const result = await runControlStep(script.prompts, stepContext(h, sink, { controlHost: hermes.host, discordFetch: fakeDiscord().fetch }), null);
    const check = await run(h, hermes, fakeDiscord(), ['enroll', '--check']);
    return { ...result, out: sink.out, asked: script.asked, text: [...sink.out, ...sink.err, ...script.notes].join('\n'), check };
  }

  /** Solo se pidieron enmascarados los dos bots; ninguna pregunta de token del tracker ni sí/no de reutilización. */
  function noTrackerQuestion(asked: string[]): void {
    expect(asked.filter((item) => item.startsWith('password:'))).toHaveLength(2);
    expect(asked.filter((item) => /tracker/i.test(item) && (item.startsWith('password:') || item.startsWith('text:')))).toEqual([]);
    expect(asked.filter((item) => item.startsWith('confirm:') && /reutiliz|token/i.test(item))).toEqual([]);
  }

  it('todo aceptado: copia el token del proyecto sin preguntar; activo con la identidad del proyecto, igual que --check', async () => {
    const harnessBefore = await fs.readFile(harnessEnvFile());
    const result = await initWith(['issue_create', 'issue_note'], true);
    expect(result.code, result.text).toBe(0);
    noTrackerQuestion(result.asked);
    const afterBots = result.asked.findIndex((item) => item.startsWith('password:')) + 2;
    expect(result.asked[afterBots]).toMatch(/^multiselect:Capacidades del advisor/);
    expect(result.out).toContain(`advisor: pepito (${ACTIVE_LABEL}: issue_create, issue_note, con la identidad del proyecto en GitLab)`);
    expect(result.out.at(-1)).toContain(`${ACTIVE_LABEL}: issue_create, issue_note, con la identidad del proyecto en GitLab) · job gato-poll-demo`);
    expect(result.check.out.join('\n')).toContain(`nivel: ${ACTIVE_LABEL}`);
    expect((await advisorEnv())[credentialKeys('demo').token] === TOKEN_SENTINEL).toBe(true);
    const grant = JSON.parse(await fs.readFile(path.join(h.root, ...LOCAL_GRANT_FILE.split('/')), 'utf8')) as LocalGrantRecord;
    expect(grant.credential).toBe('project');
    expect(await fs.readFile(harnessEnvFile())).toEqual(harnessBefore);
    expect(result.text).not.toContain(TOKEN_SENTINEL);
    expect(result.check.text).not.toContain(TOKEN_SENTINEL);
    expect(result.report?.state).toBe('completada');
  });

  it('sin aceptar el riesgo: inerte con risk_not_accepted, igual que --check', async () => {
    const result = await initWith(['issue_create', 'issue_note'], false);
    expect(result.code, result.text).toBe(0);
    noTrackerQuestion(result.asked);
    expect(result.out).toContain('advisor: pepito (inerte: risk_not_accepted · ai-hub advisor enroll)');
    expect(result.check.out.join('\n')).toMatch(/nivel: inerte \(falta aceptar el riesgo/);
  });

  it('capacidades y riesgo saltados: la copia queda escrita, el advisor inscrito e inerte y el control completada', async () => {
    const result = await initWith([], null);
    expect(result.code, result.text).toBe(0);
    noTrackerQuestion(result.asked);
    expect(result.asked.some((item) => item.startsWith('confirm:'))).toBe(false);
    expect(result.out).toContain('advisor: pepito (inscrito, inerte hasta verificar el aislamiento)');
    expect((await advisorEnv())[credentialKeys('demo').token] === TOKEN_SENTINEL).toBe(true);
    expect((await loadManifestContext(h.root)).manifest.advisor?.capabilities).toBeUndefined();
    expect(result.report?.state).toBe('completada');
    expect(result.text).not.toContain(TOKEN_SENTINEL);
  });

  it('sin token del proyecto: ninguna pregunta de escritura; inerte nombrando configurar el tracker, --use-project-token y --tracker-token-stdin', async () => {
    await fs.writeFile(harnessEnvFile(), (await fs.readFile(harnessEnvFile(), 'utf8')).replace(/GITLAB_TOKEN=.*\n/, ''));
    const result = await initWith(null, null);
    expect(result.code, result.text).toBe(0);
    noTrackerQuestion(result.asked);
    expect(result.asked.some((item) => item.startsWith('multiselect:'))).toBe(false);
    expect(result.asked.some((item) => item.startsWith('confirm:'))).toBe(false);
    const summary = result.out.at(-1) ?? '';
    expect(summary).toContain('configura el tracker y después ai-hub advisor enroll --use-project-token');
    expect(summary).toContain('ai-hub advisor enroll --tracker-token-stdin');
    expect((await advisorEnv())[credentialKeys('demo').token]).toBeUndefined();
    expect(result.report?.state).toBe('completada');
  });

  it('una credencial del advisor que ya existe no se pisa: queda byte a byte y se nombra --use-project-token', async () => {
    const dir = profileHome(hermes.home, 'pepito');
    await fs.mkdir(dir, { recursive: true });
    const keys = credentialKeys('demo');
    await fs.writeFile(path.join(dir, '.env'), `${keys.url}=http://127.0.0.1:9\n${keys.token}=${ADVISOR_TOKEN}\n`);
    const result = await initWith(['issue_create', 'issue_note'], true);
    expect(result.code, result.text).toBe(0);
    noTrackerQuestion(result.asked);
    const env = await advisorEnv();
    expect(env[keys.token] === ADVISOR_TOKEN).toBe(true);
    expect(env[keys.url]).toBe('http://127.0.0.1:9');
    expect(result.text).toContain('ai-hub advisor enroll --use-project-token');
    expect(result.text).not.toContain(ADVISOR_TOKEN);
    expect(result.text).not.toContain(TOKEN_SENTINEL);
  });

  it('--yes --connect-hermes no hace preguntas de escritura y no procesa las banderas de advisor enroll', async () => {
    await fs.rm(profileHome(hermes.home, 'hermes-control'), { recursive: true, force: true });
    const sink = { out: [] as string[], err: [] as string[] };
    const argv = ['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-channel', CHANNEL, '--approver', APPROVER, '--discord-token-stdin', '--use-project-token', '--capabilities', 'issue_create', '--accept-shared-user-risk'];
    const asked: string[] = [];
    const prompts = scripted([]).prompts;
    await cmdInit(parseArgs(argv), {
      ...stepContext(h, sink),
      controlHost: hermes.host,
      discordFetch: fakeDiscord().fetch,
      stdin: async () => `${BOT_TOKEN}\n`,
      assistantPrompts: { ...prompts, multiselect: async (message) => (asked.push(message), null), confirm: async (message) => (asked.push(message), null), password: async (message) => (asked.push(message), null) },
    });
    expect(asked).toEqual([]);
    expect((await advisorEnv())[credentialKeys('demo').token]).toBeUndefined();
    expect((await loadManifestContext(h.root)).manifest.advisor?.capabilities).toBeUndefined();
    await expect(fs.access(path.join(h.root, ...LOCAL_GRANT_FILE.split('/')))).rejects.toThrow();
    expect([...sink.out, ...sink.err].join('\n')).not.toContain(TOKEN_SENTINEL);
  });
});

describe('advisor-shared-token: copia automática del token del proyecto en advisor enroll (2.1–2.4, 3.1)', () => {
  let h: Harness;
  let hermes: FakeHermes;
  let discord: FakeDiscord;
  const harnessEnvFile = () => path.join(h.root, '.ai-hub', '.env');
  const advisorEnvFile = () => path.join(profileHome(hermes.home, 'hermes-advisor'), '.env');
  const keys = credentialKeys('demo');
  const advisor = (argv: string[], stdin = '') => run(h, hermes, discord, argv, stdin);
  /** `advisor enroll` en una terminal con prompts guionizados. */
  async function terminal(argv: string[], replies: Array<string | boolean | null | string[]>, stdin = '') {
    const script = scripted(replies);
    const sink = { out: [] as string[], err: [] as string[] };
    const code = await cmdAdvisor(
      parseArgs(argv),
      stepContext(h, sink, { controlHost: hermes.host, discordFetch: discord.fetch, stdin: async () => stdin, interactive: true, assistantPrompts: script.prompts }),
    );
    return { code, out: sink.out, err: sink.err, asked: script.asked, text: [...sink.out, ...sink.err].join('\n') };
  }
  const grant = async () => JSON.parse(await fs.readFile(path.join(h.root, ...LOCAL_GRANT_FILE.split('/')), 'utf8')) as LocalGrantRecord;
  const dropProjectToken = async () => fs.writeFile(harnessEnvFile(), (await fs.readFile(harnessEnvFile(), 'utf8')).replace(/GITLAB_TOKEN=.*\n/, ''));

  beforeEach(async () => {
    h = await project();
    hermes = await outsideHermes();
    discord = fakeDiscord();
    advisorDeps.trackerFetch = undefined;
  });
  afterEach(async () => {
    advisorDeps.trackerFetch = undefined;
    await h.dispose();
  });

  it('2.1: en una terminal copia el token sin prompts.password ni sí/no; la primera pregunta es la de capacidades', async () => {
    const harnessBefore = await fs.readFile(harnessEnvFile());
    const result = await terminal(['enroll', '--discord-token-stdin'], [['issue_create', 'issue_note'], true], `${OTHER_TOKEN}\n`);
    expect(result.code, result.text).toBe(0);
    expect(result.asked.filter((item) => item.startsWith('password:'))).toEqual([]);
    expect(result.asked[0]).toMatch(/^multiselect:Capacidades del advisor/);
    expect(result.asked.filter((item) => item.startsWith('confirm:'))).toHaveLength(1);
    expect(result.asked.filter((item) => item.startsWith('confirm:') && /reutiliz|token/i.test(item))).toEqual([]);
    const env = await readAdvisorEnv(hermes.home, 'hermes-advisor');
    expect(env[keys.token] === TOKEN_SENTINEL).toBe(true);
    expect(env[keys.url]).toBe('https://gitlab.example.test');
    expect((await grant()).credential).toBe('project');
    expect(result.out).toContain(`advisor: ${ACTIVE_LABEL} (issue_create, issue_note), con la identidad del proyecto en GitLab`);
    expect(await fs.readFile(harnessEnvFile())).toEqual(harnessBefore);
    expect(result.text).not.toContain(TOKEN_SENTINEL);
  });

  it('2.1: una credencial propia existente queda byte a byte y se nombra --use-project-token; el origen sigue own', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin', '--tracker-token-stdin', '--tracker-url', 'http://127.0.0.1:9'], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`)).code).toBe(0);
    const before = await fs.readFile(advisorEnvFile());
    const result = await terminal(['enroll'], [['issue_create', 'issue_note'], true]);
    expect(result.code, result.text).toBe(0);
    expect(await fs.readFile(advisorEnvFile())).toEqual(before);
    expect(result.text).toContain('no se reemplaza; para usar el token del proyecto: ai-hub advisor enroll --use-project-token');
    expect((await grant()).credential).toBe('own');
    expect(result.text).not.toContain(ADVISOR_TOKEN);
    expect(result.text).not.toContain(TOKEN_SENTINEL);
  });

  it('2.1: sin terminal y sin banderas no se copia nada (solo la skill)', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin'], `${OTHER_TOKEN}\n`)).code).toBe(0);
    const again = await advisor(['enroll']);
    expect(again.code, again.text).toBe(0);
    const env = await readAdvisorEnv(hermes.home, 'hermes-advisor');
    expect(env[keys.token]).toBeUndefined();
    expect(env[keys.url]).toBeUndefined();
    expect(again.out.join('\n')).toContain('--use-project-token, --tracker-token-stdin, --capabilities, --accept-shared-user-risk');
  });

  it('2.1: una bandera de paso sin terminal copia el token del proyecto sin bandera de credencial y sin preguntas', async () => {
    const result = await advisor(['enroll', '--discord-token-stdin', '--capabilities', 'issue_create'], `${OTHER_TOKEN}\n`);
    expect(result.code, result.text).toBe(0);
    expect((await readAdvisorEnv(hermes.home, 'hermes-advisor'))[keys.token] === TOKEN_SENTINEL).toBe(true);
    expect((await loadManifestContext(h.root)).manifest.advisor?.capabilities).toEqual(['issue_create']);
    expect((await grant()).credential).toBe('project');
    expect(result.text).not.toContain(TOKEN_SENTINEL);
  });

  it('2.1: sin token del proyecto en una terminal no pide token, salta nombrando el tracker y --tracker-token-stdin', async () => {
    await dropProjectToken();
    const result = await terminal(['enroll', '--discord-token-stdin'], [[], false], `${OTHER_TOKEN}\n`);
    expect(result.code, result.text).toBe(0);
    expect(result.asked.filter((item) => item.startsWith('password:'))).toEqual([]);
    expect(result.text).toContain('el proyecto no tiene token del tracker (GITLAB_TOKEN en .ai-hub/.env)');
    expect(result.text).toContain('--tracker-token-stdin');
    expect((await readAdvisorEnv(hermes.home, 'hermes-advisor'))[keys.token]).toBeUndefined();
    expect(result.text).toContain('advisor: inerte');
  });

  it('2.2: --use-project-token junto con --tracker-token-stdin sale 2 antes de escribir, nombrando las dos', async () => {
    const before = await treeHash(hermes.home);
    const result = await advisor(['enroll', '--discord-token-stdin', '--use-project-token', '--tracker-token-stdin'], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`);
    expect(result.code).toBe(2);
    expect(result.err.join('\n')).toContain('--use-project-token y --tracker-token-stdin');
    expect(await treeHash(hermes.home)).toBe(before);
    expect(result.text).not.toContain(ADVISOR_TOKEN);
  });

  it('2.2: --use-project-token sin token en el proyecto (sin la variable, o sin el archivo) sale 2 nombrando archivo y variable, sin escribir', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin'], `${OTHER_TOKEN}\n`)).code).toBe(0);
    const before = await fs.readFile(advisorEnvFile());
    await dropProjectToken();
    const missingVar = await advisor(['enroll', '--use-project-token']);
    expect(missingVar.code).toBe(2);
    expect(missingVar.err.join('\n')).toContain('.ai-hub/.env no tiene GITLAB_TOKEN');
    await fs.rm(harnessEnvFile());
    const missingFile = await advisor(['enroll', '--use-project-token']);
    expect(missingFile.code).toBe(2);
    expect(missingFile.err.join('\n')).toContain('falta .ai-hub/.env o no se puede leer (se necesita GITLAB_TOKEN)');
    expect(await fs.readFile(advisorEnvFile())).toEqual(before);
  });

  it('2.2: --use-project-token reemplaza una credencial propia por la copia; el origen pasa a project', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin', '--tracker-token-stdin', '--tracker-url', 'http://127.0.0.1:9'], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`)).code).toBe(0);
    expect((await grant()).credential).toBe('own');
    const result = await advisor(['enroll', '--use-project-token']);
    expect(result.code, result.text).toBe(0);
    expect((await readAdvisorEnv(hermes.home, 'hermes-advisor'))[keys.token] === TOKEN_SENTINEL).toBe(true);
    expect((await grant()).credential).toBe('project');
    expect(result.text).not.toContain(TOKEN_SENTINEL);
  });

  it('2.3: token propio por stdin sin token en el proyecto: origen own y la línea activa sin la identidad del proyecto', async () => {
    await dropProjectToken();
    const result = await advisor([...ACCEPT, '--tracker-url', 'http://127.0.0.1:9'], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`);
    expect(result.code, result.text).toBe(0);
    expect(result.out).toContain(`advisor: ${ACTIVE_LABEL} (issue_create, issue_note)`);
    expect(result.text).not.toContain('identidad del proyecto');
    expect((await grant()).credential).toBe('own');
    expect(result.text).not.toContain(ADVISOR_TOKEN);
  });

  it('2.4: el token compartido no habilita nada por sí solo; con las dos banderas solo issue_create e issue_note', async () => {
    const bare = await advisor(['enroll', '--discord-token-stdin', '--use-project-token'], `${OTHER_TOKEN}\n`);
    expect(bare.code, bare.text).toBe(0);
    expect((await grant()).credential).toBe('project');
    expect(bare.out.filter((line) => /^capacidad|: activa/.test(line))).toEqual([]);
    expect(bare.text).toContain('advisor: inerte');
    const check = await advisor(['enroll', '--check']);
    for (const capability of ['repo_read', 'issue_create', 'issue_note', 'execution_request']) {
      expect(check.out.find((line) => line.startsWith(`capacidad ${capability}: `))).toContain('desactivada');
    }
    const full = await advisor(['enroll', '--capabilities', 'issue_create,issue_note', '--accept-shared-user-risk']);
    expect(full.code, full.text).toBe(0);
    expect(full.out).toContain(`advisor: ${ACTIVE_LABEL} (issue_create, issue_note), con la identidad del proyecto en GitLab`);
    const active = await advisor(['enroll', '--check']);
    expect(active.out.find((line) => line.startsWith('capacidad repo_read: '))).toContain('desactivada');
    expect(active.out.find((line) => line.startsWith('capacidad execution_request: '))).toContain('desactivada');
    expect(active.out.find((line) => line.startsWith('capacidad issue_create: '))).toContain('activa (');
    expect(active.out.join('\n')).toContain('con la identidad del proyecto en GitLab');
    expect([bare.text, check.text, full.text, active.text].join('\n')).not.toContain(TOKEN_SENTINEL);
  });

  it('3.1: --check imprime el origen y avisa de la rotación sin valores ni cambiar el código; --use-project-token renueva', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin', '--use-project-token', '--capabilities', 'issue_create,issue_note', '--accept-shared-user-risk'], `${OTHER_TOKEN}\n`)).code).toBe(0);
    const fresh = await advisor(['enroll', '--check']);
    expect(fresh.out.join('\n')).toContain('origen: copia del token del proyecto');
    expect(fresh.out.join('\n')).not.toContain('aviso: la copia');
    const ROTATED = 'AIHUB_ROTATED_PROJECT_SENTINEL_31ab';
    await fs.writeFile(harnessEnvFile(), (await fs.readFile(harnessEnvFile(), 'utf8')).replace(/GITLAB_TOKEN=.*\n/, `GITLAB_TOKEN=${ROTATED}\n`));
    const rotated = await advisor(['enroll', '--check']);
    expect(rotated.code).toBe(fresh.code);
    expect(rotated.out.join('\n')).toContain('aviso: la copia del advisor (AI_HUB_TRACKER_TOKEN_DEMO) difiere del token del proyecto (GITLAB_TOKEN)');
    expect(rotated.out.join('\n')).toContain('ai-hub advisor enroll --use-project-token');
    expect(rotated.text).not.toContain(ROTATED);
    expect(rotated.text).not.toContain(TOKEN_SENTINEL);
    const otherKeys = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).filter(([key]) => key !== keys.token));
    const before = await readAdvisorEnv(hermes.home, 'hermes-advisor');
    const renewed = await advisor(['enroll', '--use-project-token']);
    expect(renewed.code, renewed.text).toBe(0);
    const after = await readAdvisorEnv(hermes.home, 'hermes-advisor');
    expect(after[keys.token] === ROTATED).toBe(true);
    expect(otherKeys(after)).toEqual(otherKeys(before));
    const again = await advisor(['enroll', '--check']);
    expect(again.out.join('\n')).not.toContain('aviso: la copia');
    expect(renewed.text).not.toContain(ROTATED);
  });

  it('3.1: --check --online con un tracker que responde 401 hace fallar credential_online, sin valores', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin', '--use-project-token'], `${OTHER_TOKEN}\n`)).code).toBe(0);
    advisorDeps.trackerFetch = async () => ({ status: 401, json: async () => ({}) }) as never;
    const result = await advisor(['enroll', '--check', '--online']);
    expect(result.out.join('\n')).toContain('[FAIL] credential_online: el tracker respondió 401');
    expect(result.text).not.toContain(TOKEN_SENTINEL);
  });
});

describe('migración desde 0.20.0 (8.1)', () => {
  it('upgrade, control enroll --yes y advisor enroll: skills con la raíz canónica, bots intactos, .ai-hub/.env byte a byte, checks en verde e issue confirmada', async () => {
    const h = await project();
    const tracker = await fakeTracker();
    advisorDeps.privateHost = privateHost();
    try {
      const harnessEnvFile = path.join(h.root, '.ai-hub', '.env');
      await fs.writeFile(harnessEnvFile, (await fs.readFile(harnessEnvFile, 'utf8')).replace(/GITLAB_PROJECT_PATH=.*\n/, ''));
      const hermes = await fakeHermes(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hermes-')));
      const root = await canonicalRoot(h.root);
      // Estado 0.20.0: control con su bot y la skill v=3; advisor inscrito con la skill compartida v=1 y sin skill por proyecto.
      await fs.mkdir(profileHome(hermes.home, 'hermes-control'), { recursive: true });
      await fs.writeFile(
        path.join(profileHome(hermes.home, 'hermes-control'), '.env'),
        `DISCORD_BOT_TOKEN=${BOT_TOKEN}\nDISCORD_ALLOWED_USERS=${APPROVER}\nDISCORD_ALLOWED_CHANNELS=${CHANNEL}\nDISCORD_HOME_CHANNEL=${CHANNEL}\n`,
      );
      expect((await runEnroll(h.root, { mode: 'yes', host: hermes.host })).code).toBe(0);
      const controlDir = profileHome(hermes.home, 'hermes-control');
      const controlSkill = path.join(controlDir, 'skills', 'ai-hub-control-demo', 'SKILL.md');
      await fs.writeFile(controlSkill, `<!-- ai-hub-managed: SKILL.md v=3 -->\n   cd '${root}' && npx --no-install ai-hub control apply --approver <author-id> -- <word> ...\n`);
      expect((await run(h, hermes, fakeDiscord(), ['enroll', '--discord-token-stdin'], `${OTHER_TOKEN}\n`)).code).toBe(0);
      const advisorDir = profileHome(hermes.home, 'hermes-advisor');
      await fs.writeFile(path.join(advisorDir, 'skills', 'ai-hub-advisor', 'SKILL.md'), '<!-- ai-hub-managed: SKILL.md v=1 -->\n# ai-hub-advisor\n');
      await fs.rm(path.join(advisorDir, 'skills', 'ai-hub-advisor-demo'), { recursive: true, force: true });
      await fs.rm(path.join(h.root, ...LOCAL_GRANT_FILE.split('/')), { force: true });
      const harnessEnv = await fs.readFile(harnessEnvFile);
      const bots = async () => Promise.all([controlDir, advisorDir].map(async (dir) => (await fs.readFile(path.join(dir, '.env'), 'utf8')).split('\n').filter((line) => line.startsWith('DISCORD_BOT_TOKEN=')).join('\n')));
      const botsBefore = await bots();

      // 1. upgrade
      const io = { out: () => undefined, err: () => undefined };
      expect(await runCli(['upgrade', '--preset-only'], { cwd: h.root, io, exec: fakeRunner().run })).toBe(0);
      // 2. control enroll --yes
      expect((await runEnroll(h.root, { mode: 'yes', host: hermes.host })).code).toBe(0);
      // 3. advisor enroll con banderas de stdin (sin volver a pedir el token de Discord)
      const enrolled = await run(h, hermes, fakeDiscord(), ['enroll', '--tracker-token-stdin', '--tracker-url', tracker.url, '--capabilities', 'issue_create,issue_note', '--accept-shared-user-risk'], `${ADVISOR_TOKEN}\n`);
      expect(enrolled.code, enrolled.text).toBe(0);
      expect(enrolled.out).toContain(`advisor: hermes-advisor (${ACTIVE_LABEL}: issue_create, issue_note)`);

      expect(await fs.readFile(controlSkill, 'utf8')).toContain(`<!-- ai-hub-managed: SKILL.md v=4 -->`);
      for (const file of [controlSkill, path.join(advisorDir, 'skills', 'ai-hub-advisor-demo', 'SKILL.md')]) {
        expect(await fs.readFile(file, 'utf8')).toContain(`cd '${root}' && `);
      }
      expect(await fs.readFile(path.join(advisorDir, 'skills', 'ai-hub-advisor', 'SKILL.md'), 'utf8')).toContain('v=2');
      expect(await bots()).toEqual(botsBefore);
      expect(await fs.readFile(harnessEnvFile)).toEqual(harnessEnv);

      const controlCheck = await runEnroll(h.root, { mode: 'check', host: hermes.host });
      expect(controlCheck.code, controlCheck.lines.join('\n')).toBe(0);
      const advisorCheck = await run(h, hermes, fakeDiscord(), ['enroll', '--check']);
      expect(advisorCheck.code, advisorCheck.text).toBe(0);

      const drafted = await run(h, hermes, fakeDiscord(), ['draft', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue'], 'Migrado\ncuerpo');
      const token = /token de confirmación: ([0-9A-Z]{10})/.exec(drafted.out.join('\n'))?.[1] ?? '';
      const done = await run(h, hermes, fakeDiscord(), ['confirm', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue', '--', token], 'Migrado\ncuerpo');
      expect(done.code, done.text).toBe(0);
      expect(tracker.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/issues'))).toHaveLength(1);
      expect([enrolled.text, drafted.text, done.text].join('\n')).not.toContain(ADVISOR_TOKEN);
    } finally {
      advisorDeps.privateHost = undefined;
      await tracker.close();
      await h.dispose();
    }
  }, 180_000);
});

describe('límite de ritmo con confirmaciones en procesos separados (5.5)', () => {
  it('once confirmaciones, cada una en su proceso: la undécima sale 1 con rate_limited, sin petición, y su borrador sirve tras la ventana', async () => {
    const h = await project();
    const tracker = await fakeTracker();
    const hermes = await outsideHermes();
    advisorDeps.privateHost = privateHost();
    try {
      expect((await run(h, hermes, fakeDiscord(), [...ACCEPT, '--tracker-url', tracker.url], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`)).code).toBe(0);
      const drafts: Array<[string, string]> = [];
      for (let index = 0; index < 11; index += 1) {
        const text = `Issue ${index}\ncuerpo`;
        const drafted = await run(h, hermes, fakeDiscord(), ['draft', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue'], text);
        drafts.push([/token de confirmación: ([0-9A-Z]{10})/.exec(drafted.out.join('\n'))?.[1] ?? '', text]);
      }
      // Proceso hijo: el CLI compilado con el mismo Hermes falso (solo `--version`) y el mismo almacén de un solo usuario.
      const dist = (rel: string) => `file:///${path.join(CORE, 'dist', ...rel.split('/')).replace(/\\/g, '/').replace(/^\//, '')}`;
      const script = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-child-')), 'confirm.mjs');
      await fs.writeFile(
        script,
        [
          `import fs from 'node:fs/promises';`,
          `const { cmdAdvisor } = await import('${dist('advisor/cli.js')}');`,
          `const { advisorDeps } = await import('${dist('advisor/commands.js')}');`,
          `const { parseArgs } = await import('${dist('cli/args.js')}');`,
          `const input = JSON.parse(process.argv[2]);`,
          `advisorDeps.privateHost = { platform: process.platform, env: {}, userSid: () => '${SID}', readAcl: () => [{ sid: '${SID}', allow: true }], uid: () => (typeof process.getuid === 'function' ? process.getuid() : null) };`,
          `if (input.now) { advisorDeps.now = () => new Date(input.now); }`,
          `const host = { platform: process.platform, env: input.env, home: input.home, cwd: input.root, exec: async () => ({ status: 0, stdout: 'Hermes Agent v0.23.0 (2026.9.24) · stable', stderr: '' }), exists: (file) => fs.access(file).then(() => true, () => false) };`,
          `const err = [];`,
          `const ctx = { cwd: input.root, root: input.root, source: null, io: { out: () => undefined, err: (line) => err.push(line) }, exec: host.exec, controlHost: host, stdin: async () => input.stdin };`,
          `const code = await cmdAdvisor(parseArgs(input.argv), ctx);`,
          `console.log(JSON.stringify({ code, err: err.join('\\n') }));`,
        ].join('\n'),
      );
      // spawn asíncrono: el tracker falso vive en este proceso y tiene que poder responder mientras el hijo espera.
      const child = (token: string, text: string, now?: number) =>
        new Promise<{ code: number; err: string }>((resolve, reject) => {
          const input = { root: h.root, env: hermes.host.env, home: hermes.host.home, stdin: text, now, argv: ['confirm', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue', '--', token] };
          const proc = spawn(process.execPath, [script, JSON.stringify(input)]);
          let stdout = '';
          let stderr = '';
          proc.stdout.on('data', (chunk) => (stdout += chunk));
          proc.stderr.on('data', (chunk) => (stderr += chunk));
          proc.on('error', reject);
          proc.on('close', () => {
            try {
              resolve(JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as { code: number; err: string });
            } catch {
              reject(new Error(`salida del hijo ilegible: ${stdout}\n${stderr}`));
            }
          });
        });
      const results: Array<{ code: number; err: string }> = [];
      for (const [token, text] of drafts.slice(0, 10)) {
        results.push(await child(token, text));
      }
      expect(results.map((result) => result.code), JSON.stringify(results)).toEqual(Array(10).fill(0));
      const requests = tracker.requests.length;
      const [lastToken, lastText] = drafts[10];
      const limited = await child(lastToken, lastText);
      expect(limited.code).toBe(1);
      expect(limited.err).toContain('rate_limited');
      expect(tracker.requests).toHaveLength(requests);
      // Fuera de la ventana de una hora el mismo borrador sigue sin usar (la caducidad del borrador es otra regla).
      const later = await child(lastToken, lastText, Date.now() + 61 * 60_000);
      expect(later.err).not.toContain('rate_limited');
      expect(later.err).not.toContain('draft_used');
    } finally {
      advisorDeps.privateHost = undefined;
      await tracker.close();
      await h.dispose();
    }
  }, 240_000);
});

describe('skill del advisor ejecutada con bash contra el tracker falso (5.6)', () => {
  const bash = bashPath();

  it('desde una raíz con espacios y Unicode: draft y luego confirm crean la issue con ai::todo', async () => {
    expect(bash, 'bash es obligatorio en este host (Git for Windows en Windows)').not.toBeNull();
    const h = await project({ dirName: 'mi proyecto ñandú' });
    const tracker = await fakeTracker();
    const hermes = await outsideHermes();
    advisorDeps.privateHost = privateHost();
    try {
      expect((await run(h, hermes, fakeDiscord(), [...ACCEPT, '--tracker-url', tracker.url], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`)).code).toBe(0);
      // La skill instalada en el perfil del advisor, no una renderización aparte.
      const skills = path.join(profileHome(hermes.home, 'hermes-advisor'), 'skills');
      const owned = (await fs.readdir(skills)).filter((name) => name.startsWith('ai-hub-advisor-'));
      expect(owned).toHaveLength(1);
      const [draftBlock, confirmBlock] = shellBlocks(await fs.readFile(path.join(skills, owned[0], 'SKILL.md'), 'utf8'));
      expect(draftBlock).toContain('mi proyecto ñandú');
      // `npx` falso: descarta `--no-install ai-hub advisor` y ejecuta el CLI compilado desde la carpeta a la que llegó `cd`.
      const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-bash-'));
      const dist = (rel: string) => `file:///${path.join(CORE, 'dist', ...rel.split('/')).replace(/\\/g, '/').replace(/^\//, '')}`;
      const runner = path.join(base, 'runner.mjs');
      await fs.writeFile(
        runner,
        [
          `import fs from 'node:fs/promises';`,
          `const { cmdAdvisor } = await import('${dist('advisor/cli.js')}');`,
          `const { advisorDeps } = await import('${dist('advisor/commands.js')}');`,
          `const { parseArgs } = await import('${dist('cli/args.js')}');`,
          `const input = JSON.parse(await fs.readFile(process.env.AI_HUB_TEST_INPUT, 'utf8'));`,
          `advisorDeps.privateHost = { platform: process.platform, env: {}, userSid: () => '${SID}', readAcl: () => [{ sid: '${SID}', allow: true }], uid: () => (typeof process.getuid === 'function' ? process.getuid() : null) };`,
          `const root = process.cwd();`,
          `const host = { platform: process.platform, env: input.env, home: input.home, cwd: root, exec: async () => ({ status: 0, stdout: 'Hermes Agent v0.23.0 (2026.9.24) · stable', stderr: '' }), exists: (file) => fs.access(file).then(() => true, () => false) };`,
          `let stdin = ''; for await (const chunk of process.stdin) stdin += chunk;`,
          `const ctx = { cwd: root, root, source: null, io: { out: (line) => console.log(line), err: (line) => console.error(line) }, exec: host.exec, controlHost: host, stdin: async () => stdin };`,
          `process.exitCode = await cmdAdvisor(parseArgs(process.argv.slice(2)), ctx);`,
        ].join('\n'),
      );
      const input = path.join(base, 'input.json');
      await fs.writeFile(input, JSON.stringify({ env: hermes.host.env, home: hermes.host.home }));
      const bin = path.join(base, 'bin');
      await fs.mkdir(bin);
      const slash = (file: string) => file.replace(/\\/g, '/');
      await fs.writeFile(path.join(bin, 'npx'), `#!/bin/sh\nshift 3\nexec "${slash(process.execPath)}" "${slash(runner)}" "$@"\n`, { mode: 0o755 });
      const unixBin = process.platform === 'win32' ? spawnSync(bash as string, ['-c', 'cygpath -u "$1"', '_', bin], { encoding: 'utf8' }).stdout.trim() : bin;
      // spawn asíncrono: el tracker falso vive en este proceso.
      const runBash = (script: string) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const proc = spawn(bash as string, ['-c', `PATH="${unixBin}:$PATH"\n${script}`], { env: { ...process.env, AI_HUB_TEST_INPUT: input } });
          let stdout = '';
          let stderr = '';
          proc.stdout.on('data', (chunk) => (stdout += chunk));
          proc.stderr.on('data', (chunk) => (stderr += chunk));
          proc.on('error', reject);
          proc.on('close', (status) => resolve({ status, stdout, stderr }));
        });
      const text = 'Título con ñ\nDescripción';
      const drafted = await runBash(draftBlock.replace('AUTHOR_ID', APPROVER).replace('DRAFT_TEXT', text));
      expect(drafted.status, drafted.stderr).toBe(0);
      expect(tracker.requests).toHaveLength(0);
      const token = /token de confirmación: ([0-9A-Z]{10})/.exec(drafted.stdout)?.[1];
      expect(token, drafted.stdout).toBeDefined();
      const confirmed = await runBash(confirmBlock.replace('AUTHOR_ID', APPROVER).replace('TOKEN', token as string).replace('DRAFT_TEXT', text));
      expect(confirmed.status, confirmed.stderr).toBe(0);
      const issue = tracker.requests.find((request) => request.method === 'POST' && /\/issues$/.test(request.path));
      expect(issue?.path).toContain('grp%2Fsub%2Fdemo');
      expect(issue?.body).toContain('ai::todo');
      expect(issue?.body).toContain('Título con ñ');
      expect(`${drafted.stdout}${drafted.stderr}${confirmed.stdout}${confirmed.stderr}`).not.toContain(ADVISOR_TOKEN);
    } finally {
      advisorDeps.privateHost = undefined;
      await tracker.close();
      await h.dispose();
    }
  }, 120_000);
});

describe('advisor-activation-and-threads: draft falla cerrado y --author auto (1.2, 4.1)', () => {
  let h: Harness;
  let hermes: FakeHermes;
  let discord: FakeDiscord;
  let tracker: FakeTracker;
  const advisor = (argv: string[], stdin = '') => run(h, hermes, discord, argv, stdin);
  const tokenOf = (out: string[]) => /token de confirmación: ([0-9A-Z]{10})/.exec(out.join('\n'))?.[1] ?? '';
  const draftsDir = () => path.join(profileHome(hermes.home, 'hermes-advisor'), 'ai-hub-private', 'demo');
  const draftFiles = async () => (await fs.readdir(draftsDir()).catch(() => [] as string[])).filter((name) => name.endsWith('.json'));
  const envFile = () => path.join(profileHome(hermes.home, 'hermes-advisor'), '.env');
  const setEnv = async (key: string, value: string | null) => {
    const lines = (await fs.readFile(envFile(), 'utf8')).split('\n').filter((line) => line !== '' && !line.startsWith(`${key}=`));
    await fs.writeFile(envFile(), `${[...lines, ...(value === null ? [] : [`${key}=${value}`])].join('\n')}\n`);
  };

  beforeEach(async () => {
    h = await project();
    hermes = await outsideHermes();
    discord = fakeDiscord();
    tracker = await fakeTracker();
    advisorDeps.privateHost = privateHost();
    advisorDeps.now = undefined;
    advisorDeps.trackerFetch = undefined;
  });

  afterEach(async () => {
    advisorDeps.privateHost = undefined;
    advisorDeps.now = undefined;
    await tracker.close();
    await h.dispose();
  });

  it('sin registro local ni manifest.advisor.capabilities: draft sale 1 con capability_disabled, sin archivo ni token', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin'], `${OTHER_TOKEN}\n`)).code).toBe(0);
    expect((await loadManifestContext(h.root)).manifest.advisor?.capabilities).toBeUndefined();
    const result = await advisor(['draft', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue'], 'Título\nCuerpo');
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toMatch(/capability_disabled: issue_create desactivada \(.+\); no se guarda nada · ai-hub advisor enroll/);
    expect(tokenOf(result.out)).toBe('');
    expect(result.text).not.toMatch(/token de confirmación/);
    expect(await draftFiles()).toEqual([]);
    // confirm conserva su orden: capability_disabled antes de mirar el borrador, sin ninguna petición.
    const confirmed = await advisor(['confirm', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue', '--', 'ABCDEFGHJK'], 'Título\nCuerpo');
    expect(confirmed.code).toBe(1);
    expect(confirmed.err.join('\n')).toContain('capability_disabled: issue_create desactivada');
    expect(tracker.requests).toEqual([]);
  });

  it('solo issue_note declarada: la issue se niega sin guardar nada y la nota se guarda con su token', async () => {
    const enrolled = await advisor(['enroll', '--discord-token-stdin', '--tracker-token-stdin', '--tracker-url', tracker.url, '--capabilities', 'issue_note', '--accept-shared-user-risk'], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`);
    expect(enrolled.code, enrolled.text).toBe(0);
    const issue = await advisor(['draft', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue'], 'Título\nCuerpo');
    expect(issue.code).toBe(1);
    expect(issue.err.join('\n')).toContain('capability_disabled: issue_create desactivada');
    expect(await draftFiles()).toEqual([]);
    const note = await advisor(['draft', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'note', '--iid', '7'], 'Reproducido.');
    expect(note.code, note.text).toBe(0);
    expect(tokenOf(note.out)).toMatch(/^[0-9A-Z]{10}$/);
    expect(await draftFiles()).toHaveLength(1);
    expect(tracker.requests).toEqual([]);
  });

  describe('--author auto', () => {
    const draftAuto = () => advisor(['draft', '--project', 'demo', '--author', 'auto', '--channel', CHANNEL, '--kind', 'issue'], 'Título\nCuerpo');

    beforeEach(async () => {
      const result = await advisor([...ACCEPT, '--tracker-url', tracker.url], `${OTHER_TOKEN}\n${ADVISOR_TOKEN}\n`);
      expect(result.code, result.text).toBe(0);
    });

    it('un único usuario permitido y sin roles: draft y confirm resuelven ese id y la issue lleva su nota de origen', async () => {
      await setEnv('DISCORD_ALLOWED_USERS', APPROVER);
      await setEnv('DISCORD_ALLOWED_ROLES', null);
      const drafted = await draftAuto();
      expect(drafted.code, drafted.text).toBe(0);
      const token = tokenOf(drafted.out);
      expect(token).toMatch(/^[0-9A-Z]{10}$/);
      const done = await advisor(['confirm', '--project', 'demo', '--author', 'auto', '--channel', CHANNEL, '--kind', 'issue', '--', token], 'Título\nCuerpo');
      expect(done.code, done.text).toBe(0);
      expect(JSON.parse(tracker.requests[1].body).body).toContain(`autor ${APPROVER} en el canal ${CHANNEL}`);
      // Un rol vacío equivale a ausente.
      await setEnv('DISCORD_ALLOWED_ROLES', '');
      expect((await draftAuto()).code).toBe(0);
    });

    it('varios usuarios permitidos: author_ambiguous, sin archivo, sin token y sin petición', async () => {
      await setEnv('DISCORD_ALLOWED_USERS', `${APPROVER},222222222222222222`);
      const result = await draftAuto();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toMatch(/^author_ambiguous: /m);
      expect(tokenOf(result.out)).toBe('');
      expect(await draftFiles()).toEqual([]);
      expect(tracker.requests).toEqual([]);
    });

    it('roles permitidos configurados: author_ambiguous en draft y en confirm, sin guardar ni enviar nada', async () => {
      await setEnv('DISCORD_ALLOWED_USERS', APPROVER);
      await setEnv('DISCORD_ALLOWED_ROLES', '555555555555555555');
      const drafted = await draftAuto();
      expect(drafted.code).toBe(1);
      expect(drafted.err.join('\n')).toContain('author_ambiguous');
      const confirmed = await advisor(['confirm', '--project', 'demo', '--author', 'auto', '--channel', CHANNEL, '--kind', 'issue', '--', 'ABCDEFGHJK'], 'Título\nCuerpo');
      expect(confirmed.code).toBe(1);
      expect(confirmed.err.join('\n')).toContain('author_ambiguous');
      expect(await draftFiles()).toEqual([]);
      expect(tracker.requests).toEqual([]);
    });

    it('sin allowlist de usuarios: author_ambiguous y nada guardado', async () => {
      await setEnv('DISCORD_ALLOWED_USERS', null);
      const result = await draftAuto();
      expect(result.code).toBe(1);
      expect(result.err.join('\n')).toContain('author_ambiguous');
      expect(await draftFiles()).toEqual([]);
    });

    it('--author <id> explícito conserva su comportamiento con varios usuarios permitidos', async () => {
      await setEnv('DISCORD_ALLOWED_USERS', `${APPROVER},222222222222222222`);
      const result = await advisor(['draft', '--project', 'demo', '--author', APPROVER, '--channel', CHANNEL, '--kind', 'issue'], 'Título\nCuerpo');
      expect(result.code, result.text).toBe(0);
      expect(tokenOf(result.out)).toMatch(/^[0-9A-Z]{10}$/);
    });
  });
});

describe('advisor-shared-token 1.1: origen de la credencial en el registro local', () => {
  const base = { v: 1, level: 'local', riskAccepted: true, host: 'h', hermesVersion: '0.23.0', verifiedAt: '2026-12-16T00:00:00.000Z' };
  const allChecks = Object.fromEntries(['profile_separate', 'credential_present', 'credential_reuse', 'no_control_path', 'allowlist', 'skill_current', 'shell', 'tracker_supported', 'project_resolves'].map((id) => [id, true]));
  const manifest = { advisor: { capabilities: ['issue_create', 'issue_note'] as Array<'issue_create' | 'issue_note'> }, tracker: { kind: 'gitlab' as const, urlEnv: 'U', tokenEnv: 'T' } };
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-grant-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  async function write(record: Record<string, unknown>): Promise<string> {
    const file = path.join(root, ...LOCAL_GRANT_FILE.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
    return file;
  }

  for (const [label, extra] of [['sin el campo', {}], ['con own', { credential: 'own' }], ['con un valor desconocido', { credential: 'otro' }]] as const) {
    it(`un registro de 0.21.0 ${label} se lee como own, con las mismas capacidades, sin reescribir el archivo`, async () => {
      const file = await write({ ...base, checks: allChecks, ...extra });
      const bytes = await fs.readFile(file);
      const { readLocalGrant } = await import('../src/advisor/capabilities.js');
      const grant = await readLocalGrant(root);
      expect(grant?.credential).toBe('own');
      const report = evaluateCapabilities({ manifest, grant, isolation: null, current: { host: 'h', hermesVersion: '0.23.0' } });
      expect(report.enabled).toEqual(['issue_create', 'issue_note']);
      expect(report.source).toBe('own');
      expect(await fs.readFile(file)).toEqual(bytes);
    });
  }

  it('un registro con project se lee como project y el nivel activo nombra la identidad del proyecto', async () => {
    await write({ ...base, checks: allChecks, credential: 'project' });
    const { readLocalGrant, statusText } = await import('../src/advisor/capabilities.js');
    const grant = await readLocalGrant(root);
    expect(grant?.credential).toBe('project');
    const report = evaluateCapabilities({ manifest, grant, isolation: null, current: { host: 'h', hermesVersion: '0.23.0' } });
    expect(statusText(report)).toBe(`${ACTIVE_LABEL} (issue_create, issue_note), con la identidad del proyecto en GitLab`);
  });
});
