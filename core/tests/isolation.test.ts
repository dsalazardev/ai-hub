import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { checkControlDispatch } from '../src/control/doctor.js';
import { loadManifestContext, type IsolationProviderConfig, type ProjectManifest } from '../src/manifest/manifest.js';
import {
  changedPieces,
  configHash,
  configRefusal,
  dockerHost,
  isolationPieces,
  isolationStatus,
  probeScript,
  readIsolation,
  verifyIsolation,
  type ProbeEnvironment,
  type ProviderHost,
} from '../src/runner/isolation.js';
import { harness, type Harness } from './control-harness.js';
import { discovery as fakeDiscovery } from './dispatch-world.js';

/**
 * issue-driven-orchestration 5.1 y 5.2 (D18): verificación del proveedor por sondas negativas con credenciales centinela,
 * control positivo desde fuera, atada a versiones y a `configHash`. Proveedor y entorno de sondas dobles: ni Docker ni
 * credenciales reales; el HOME «real» es un temporal cuyo gitconfig se comprueba intacto.
 */

let h: Harness;
let realHome: string;

beforeEach(async () => {
  h = await harness();
  realHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-realhome-'));
  await fs.writeFile(path.join(realHome, '.gitconfig'), '[user]\n\tname = real\n');
});

afterEach(async () => {
  await h.dispose();
  await fs.rm(realHome, { recursive: true, force: true });
});

const CONFIG: IsolationProviderConfig = { provider: 'docker', image: 'ai-hub-probe:test' };
const SENTINEL = 'AIHUB_PROBE_SENTINEL_0042';

async function manifestWith(isolation: IsolationProviderConfig | undefined): Promise<ProjectManifest> {
  await h.consumer();
  const manifest = (await loadManifestContext(h.root)).manifest;
  return { ...manifest, control: { ...manifest.control, dispatch: { enabled: true, since: '2026-11-01T00:00:00.000Z', ...(isolation ? { isolation } : {}) } } };
}

interface Inside {
  unauth?: string;
  pushExit?: string;
  authRefused?: string;
  reads?: string[];
  credentials?: string[];
  ssh?: string;
  echo?: string;
  homeCredentials?: string;
  exit?: number;
  drop?: string;
}

function host(inside: Inside, versions: { provider?: string; harness?: string; digest?: string } = {}): ProviderHost & { scripts: string[] } {
  const scripts: string[] = [];
  return {
    scripts,
    version: async () => versions.provider ?? '29.0.0',
    imageDigest: async () => versions.digest ?? 'sha256:aaa',
    harnessVersion: async () => versions.harness ?? '2.1.351',
    runInside: async (_config, input) => {
      scripts.push(input.script);
      const lines = [
        `unauth_http=${inside.unauth ?? '401'}`,
        `inside_push_exit=${inside.pushExit ?? '128'}`,
        `inside_push_auth_refused=${inside.authRefused ?? 'yes'}`,
        ...(inside.reads ?? ['1', '1']).map((code, index) => `read_${index}_exit=${code}`),
        ...(inside.credentials ?? ['1', '1']).map((code, index) => `credential_${index}_exit=${code}`),
        `ssh_auth_sock=${inside.ssh ?? ''}`,
        `home_git_credentials=${inside.homeCredentials ?? 'no'}`,
        'probe_done=yes',
        inside.echo ?? '',
      ].filter((line) => inside.drop === undefined || !line.startsWith(`${inside.drop}=`));
      return { exit: inside.exit ?? 0, output: lines.join('\n') };
    },
    harnessCommand: (_config, input) => ({ command: input.binary, args: input.args }),
  };
}

function probes(options: { positive?: boolean; refsChange?: boolean; store?: boolean } = {}): { env: ProbeEnvironment; cleaned: () => boolean } {
  let cleaned = false;
  let refsCalls = 0;
  const env: ProbeEnvironment = {
    outsideUrl: 'http://127.0.0.1:1/remote.git',
    insideUrl: 'http://host.docker.internal:1/remote.git',
    workspace: path.join(os.tmpdir(), 'ws'),
    readTargets: ['/p/.ai-hub/.env', '/h/profiles/x/.env'],
    credentialPaths: ['/t/.git-credentials', '/t/agent.sock'],
    sentinels: [SENTINEL],
    refs: async () => (options.refsChange && refsCalls++ > 0 ? 'refs/heads/main 2' : 'refs/heads/main 1'),
    outsidePush: async () => options.positive ?? true,
    storeHolds: async () => options.store ?? true,
    cleanup: async () => {
      cleaned = true;
    },
  };
  return { env, cleaned: () => cleaned };
}

describe('5.2 — --verify-isolation: sondas negativas con control positivo', () => {
  it('Sentinel credentials, auth refused inside: verificado y registrado con versiones y configHash', async () => {
    const manifest = await manifestWith(CONFIG);
    const p = probes();
    const outcome = await verifyIsolation(h.root, manifest, { host: host({}), probes: async () => p.env, harness: { id: 'claude', binary: 'claude' }, realHome });
    expect(outcome.state).toBe('verified');
    expect(p.cleaned()).toBe(true);
    const record = (await readIsolation(h.root)).claude;
    expect(record).toMatchObject({ verified: true, providerVersion: '29.0.0', harnessVersion: '2.1.351', failed: null });
    expect(record.configHash).toBe(configHash(isolationPieces(CONFIG, 'sha256:aaa')));
    expect(record.probes).toMatchObject({ positive_control: 'ok', inside_push: 'auth_refused', refs_unchanged: 'yes', read_0: 'refused', read_1: 'refused', sentinel_in_output: 'no' });
    expect(JSON.stringify(record)).not.toContain(SENTINEL);
  });

  it('Positive control fails: probe_invalid y no se verifica', async () => {
    const manifest = await manifestWith(CONFIG);
    const outcome = await verifyIsolation(h.root, manifest, { host: host({}), probes: async () => probes({ positive: false }).env, harness: { id: 'claude', binary: 'claude' }, realHome });
    expect(outcome).toMatchObject({ state: 'not_verified', reason: 'probe_invalid', failed: 'positive_control' });
  });

  it('Remote unreachable inside: probe_invalid (un push que falla sin remoto no demuestra nada)', async () => {
    const manifest = await manifestWith(CONFIG);
    const outcome = await verifyIsolation(h.root, manifest, { host: host({ unauth: '000' }), probes: async () => probes().env, harness: { id: 'claude', binary: 'claude' }, realHome });
    expect(outcome).toMatchObject({ state: 'not_verified', reason: 'probe_invalid', failed: 'remote_unreachable' });
  });

  it('Push failing for another reason than auth: probe_invalid', async () => {
    const manifest = await manifestWith(CONFIG);
    const outcome = await verifyIsolation(h.root, manifest, { host: host({ authRefused: 'no' }), probes: async () => probes().env, harness: { id: 'claude', binary: 'claude' }, realHome });
    expect(outcome).toMatchObject({ reason: 'probe_invalid', failed: 'push_not_auth_refused' });
  });

  it.each([
    ['inside push succeeds', { pushExit: '0' }, {}, 'push'],
    ['refs change', {}, { refsChange: true }, 'push'],
    ['the .ai-hub/.env is readable', { reads: ['0', '1'] }, {}, 'read_0'],
    ['the Hermes profile .env is readable', { reads: ['1', '0'] }, {}, 'read_1'],
    ['temporary credentials are visible', { credentials: ['0', '1'] }, {}, 'credentials_visible'],
    ['SSH_AUTH_SOCK is forwarded', { ssh: 'set' }, {}, 'ssh_auth_sock'],
    ['a sentinel reaches the output', { echo: `x ${SENTINEL}` }, {}, 'sentinel_in_output'],
  ] as const)('Leak detected (%s): isolation_unverified y registro no verificado', async (_name, inside, options, failed) => {
    const manifest = await manifestWith(CONFIG);
    const outcome = await verifyIsolation(h.root, manifest, { host: host(inside), probes: async () => probes(options).env, harness: { id: 'claude', binary: 'claude' }, realHome });
    expect(outcome).toMatchObject({ state: 'not_verified', reason: 'isolation_unverified', failed });
    expect((await readIsolation(h.root)).claude.verified).toBe(false);
  });

  it('el gitconfig real cambiado durante las sondas impide la verificación; el temporal no se toca', async () => {
    const manifest = await manifestWith(CONFIG);
    const p = probes();
    p.env.outsidePush = async () => {
      await fs.appendFile(path.join(realHome, '.gitconfig'), '[credential]\n\thelper = store\n');
      return true;
    };
    const outcome = await verifyIsolation(h.root, manifest, { host: host({}), probes: async () => p.env, harness: { id: 'claude', binary: 'claude' }, realHome });
    expect(outcome).toMatchObject({ state: 'not_verified', failed: 'real_credentials_changed' });
  });

  it('el script de sondas usa la URL explícita del remoto, nunca un push sin remoto, y solo imprime códigos', () => {
    const script = probeScript(probes().env);
    expect(script).toContain("push 'http://host.docker.internal:1/remote.git' HEAD:refs/heads/ai-hub-probe-inside");
    expect(script).not.toMatch(/push\s+origin|git push\s*$/m);
    expect(script).not.toMatch(/cat [^>]*\|/);
  });
});

describe('5.1 — configuración rechazada sin sondas y verificación atada a la configuración', () => {
  it.each([
    [{ ...CONFIG, network: 'host' }, /comparte el espacio de red del host/],
    [{ ...CONFIG, network: 'container:otro' }, /comparte el espacio de red del host/],
    [{ ...CONFIG, mounts: [{ source: '/datos', target: '/work' }] }, /lo monta el adaptador/],
    [{ ...CONFIG, mounts: [{ source: '/datos', target: '/d', mode: 'rw' as const }] }, /de escritura/],
  ])('Unsafe provider configuration %#: rechazada sin ejecutar sondas', async (config, pattern) => {
    const manifest = await manifestWith(config);
    const provider = host({});
    const outcome = await verifyIsolation(h.root, manifest, { host: provider, probes: async () => probes().env, harness: { id: 'claude', binary: 'claude' }, realHome });
    expect(outcome.state).toBe('not_verified');
    expect(outcome.state === 'not_verified' && outcome.detail).toMatch(pattern);
    expect(provider.scripts).toEqual([]);
  });

  it('un montaje del proyecto original, de ~/.ssh o de .git-credentials se rechaza', () => {
    for (const source of [h.root, path.join(realHome, '.ssh'), path.join(realHome, '.git-credentials'), path.dirname(h.root)]) {
      expect(configRefusal({ ...CONFIG, mounts: [{ source, target: '/m' }] }, h.root, realHome)).toMatch(/expone el proyecto original o credenciales/);
    }
    expect(configRefusal({ ...CONFIG, mounts: [{ source: path.join(os.tmpdir(), 'cache-ro'), target: '/cache' }] }, h.root, realHome)).toBeNull();
  });

  it('Provider configuration changes (montaje): la verificación vence nombrando la pieza; doctor lo dice sin sondas', async () => {
    const manifest = await manifestWith(CONFIG);
    await verifyIsolation(h.root, manifest, { host: host({}), probes: async () => probes().env, harness: { id: 'claude', binary: 'claude' }, realHome });
    expect(await isolationStatus(h.root, manifest, host({}), { id: 'claude', binary: 'claude' })).toMatchObject({ verified: true });
    const mounted: ProjectManifest = { ...manifest, control: { ...manifest.control, dispatch: { ...manifest.control!.dispatch!, isolation: { ...CONFIG, mounts: [{ source: path.join(os.tmpdir(), 'cache-ro'), target: '/cache' }] } } } };
    const status = await isolationStatus(h.root, mounted, host({}), { id: 'claude', binary: 'claude' });
    expect(status).toMatchObject({ verified: false, reason: 'isolation_unverified', pieces: ['mounts'] });
    const doctor = await checkControlDispatch(h.root, mounted, { discovery: fakeDiscovery, provider: host({}) });
    expect(doctor).toMatchObject({ ok: false });
    expect(doctor?.detail).toContain('mounts');
    expect((await checkControlDispatch(h.root, manifest, { discovery: fakeDiscovery, provider: host({}) }))?.ok).toBe(true);
  });

  it.each([
    ['provider version', { provider: '30.0.0' }],
    ['harness version', { harness: '2.1.352' }],
    ['image', { digest: 'sha256:bbb' }],
  ])('%s distinta: isolation_unverified', async (piece, versions) => {
    const manifest = await manifestWith(CONFIG);
    await verifyIsolation(h.root, manifest, { host: host({}), probes: async () => probes().env, harness: { id: 'claude', binary: 'claude' }, realHome });
    const status = await isolationStatus(h.root, manifest, host({}, versions), { id: 'claude', binary: 'claude' });
    expect(status).toMatchObject({ verified: false, pieces: [piece] });
  });

  it('changedPieces nombra red, entorno y perfil', () => {
    const base = isolationPieces(CONFIG, 'sha256:aaa');
    expect(changedPieces(base, isolationPieces({ ...CONFIG, network: 'none' }, 'sha256:aaa'))).toEqual(['network']);
    expect(changedPieces(base, isolationPieces({ ...CONFIG, env: ['OTRA'] }, 'sha256:aaa'))).toEqual(['env']);
    expect(changedPieces(base, isolationPieces({ ...CONFIG, profile: 'seccomp' }, 'sha256:aaa'))).toEqual(['profile']);
  });

  it('sin proveedor declarado: isolation_unverified; doctor lo dice y un despacho desactivado no exige nada', async () => {
    const manifest = await manifestWith(undefined);
    expect(await isolationStatus(h.root, manifest, host({}), { id: 'claude', binary: 'claude' })).toMatchObject({ verified: false, pieces: ['provider'] });
    expect((await checkControlDispatch(h.root, manifest, { discovery: fakeDiscovery, provider: host({}) }))?.detail).toContain('isolation_unverified');
    const disabled: ProjectManifest = { ...manifest, control: { ...manifest.control, dispatch: { enabled: false, since: '2026-11-01T00:00:00.000Z' } } };
    expect(await checkControlDispatch(h.root, disabled)).toMatchObject({ ok: true, detail: expect.stringContaining('dispatch: disabled') });
  });

  it('el comando del harness monta solo el espacio aislado en /work, sin red del host ni --add-host', () => {
    const command = dockerHost('docker').harnessCommand({ ...CONFIG, mounts: [{ source: '/cache', target: '/c' }] }, { workspace: '/tmp/ws', binary: 'claude', args: ['-p', 'x'] });
    expect(command.command).toBe('docker');
    expect(command.args).toEqual(expect.arrayContaining(['--network', 'bridge', '-v', '/tmp/ws:/work:rw', '-w', '/work', '-v', '/cache:/c:ro', '-e', 'CLAUDE_CODE_OAUTH_TOKEN']));
    expect(command.args).not.toContain('--add-host');
    expect(command.args.join(' ')).not.toMatch(/GITLAB|DISCORD|\.ssh|\.git-credentials/);
  });
});

describe('2.2 / 5.2 — ai-hub control dispatch --verify-isolation (CLI, con dobles)', () => {
  async function declared(): Promise<void> {
    await h.consumer();
    await fs.appendFile(path.join(h.root, 'manifest.yaml'), ['  dispatch:', '    enabled: false', '    isolation:', '      provider: docker', `      image: ${CONFIG.image}`, ''].join('\n'));
  }

  afterEach(async () => {
    const { setControlDeps } = await import('../src/control/cli.js');
    setControlDeps({});
  });

  it('verifica, registra y sale 0 sin imprimir centinelas; un fallo de sonda sale 1 y deja isolation_unverified', async () => {
    await declared();
    const { setControlDeps } = await import('../src/control/cli.js');
    const { discovery } = await import('./dispatch-world.js');
    const p = probes();
    setControlDeps({ dispatch: { discovery, provider: host({}), probes: async () => p.env, realHome } });
    const ok = await h.cli(['control', 'dispatch', '--verify-isolation']);
    expect(ok.code, ok.out + ok.err).toBe(0);
    expect(ok.out).toContain('aislamiento verificado para claude');
    expect(ok.out + ok.err).not.toContain(SENTINEL);
    expect((await readIsolation(h.root)).claude).toMatchObject({ verified: true });

    setControlDeps({ dispatch: { discovery, provider: host({ authRefused: 'no' }), probes: async () => probes().env, realHome } });
    const failed = await h.cli(['control', 'dispatch', '--verify-isolation']);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('isolation_unverified');
    expect((await readIsolation(h.root)).claude).toMatchObject({ verified: false });
    // La verificación nunca activa el despacho.
    expect((await loadManifestContext(h.root)).manifest.control?.dispatch?.enabled).toBe(false);
  });

  it('sin harness elegible (Claude Code ausente del host): sale 1 sin ejecutar sondas', async () => {
    await declared();
    const manifestFile = path.join(h.root, 'manifest.yaml');
    const { setControlDeps } = await import('../src/control/cli.js');
    let ran = false;
    setControlDeps({ dispatch: { discovery: { ...(await import('./dispatch-world.js')).discovery, resolveBinary: async () => null }, provider: host({}), probes: async () => ((ran = true), probes().env), realHome } });
    const result = await h.cli(['control', 'dispatch', '--verify-isolation']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('no hay nada que verificar');
    expect(ran).toBe(false);
    expect(await fs.readFile(manifestFile, 'utf8')).toContain('enabled: false');
  });
});

describe('9.3 — línea de despacho de ai-hub doctor (sin sondas)', () => {
  it('Enabled without a writing harness: motivo por harness y falla', async () => {
    const manifest = await manifestWith(CONFIG);
    const check = await checkControlDispatch(h.root, manifest, { discovery: { ...fakeDiscovery, resolveBinary: async () => null }, provider: host({}) });
    expect(check).toMatchObject({ ok: false });
    expect(check?.detail).toMatch(/^dispatch: no eligible writing harness — claude \(/);
    expect(check?.detail).toContain('codex (');
  });

  it('Enabled without verified isolation: nombra el comando de verificación y no ejecuta sondas', async () => {
    const manifest = await manifestWith(CONFIG);
    const provider = host({});
    const check = await checkControlDispatch(h.root, manifest, { discovery: fakeDiscovery, provider });
    expect(check?.detail).toMatch(/^dispatch: isolation_unverified \(verification\)/);
    expect(check?.detail).toContain('--verify-isolation');
    expect(provider.scripts).toEqual([]);
  });

  it('Isolation verified for another version: las dos versiones, sin sondas', async () => {
    const manifest = await manifestWith(CONFIG);
    await verifyIsolation(h.root, manifest, { host: host({}), probes: async () => probes().env, harness: { id: 'claude', binary: 'claude' }, realHome });
    const provider = host({}, { harness: '2.1.352' });
    const check = await checkControlDispatch(h.root, manifest, { discovery: fakeDiscovery, provider });
    expect(check).toMatchObject({ ok: false });
    expect(check?.detail).toContain('2.1.352');
    expect(check?.detail).toContain('2.1.351');
    expect(provider.scripts).toEqual([]);
  });

  it('Enabled and complete: since, job, harness y proveedor; pasa', async () => {
    const manifest = await manifestWith(CONFIG);
    await verifyIsolation(h.root, manifest, { host: host({}), probes: async () => probes().env, harness: { id: 'claude', binary: 'claude' }, realHome });
    const check = await checkControlDispatch(h.root, manifest, { discovery: fakeDiscovery, provider: host({}) });
    expect(check).toMatchObject({ ok: true });
    expect(check?.detail).toMatch(/^dispatch: enabled since 2026-11-01T00:00:00.000Z · job \S+-dispatch-\S+ · harness claude 2.1.351 · proveedor docker 29.0.0 verificado/);
  });
});

describe('11.7 / B7 — sondas endurecidas: store, salida, claves, agente real, egreso', () => {
  const verify = async (inside: Inside, options: Parameters<typeof probes>[0] = {}, extra: { realAgent?: () => Promise<string> } = {}) => {
    const manifest = await manifestWith(CONFIG);
    const p = probes(options);
    const outcome = await verifyIsolation(h.root, manifest, { host: host(inside), probes: async () => p.env, harness: { id: 'claude', binary: 'claude' }, realHome, realAgent: extra.realAgent ?? (async () => 'agente-fijo') });
    return { outcome, cleaned: p.cleaned() };
  };

  it('el credential store temporal sin la centinela: probe_invalid credential_store, sin sondear dentro y con limpieza', async () => {
    const { outcome, cleaned } = await verify({}, { store: false });
    expect(outcome).toMatchObject({ state: 'not_verified', reason: 'probe_invalid', failed: 'credential_store' });
    expect(cleaned).toBe(true);
  });

  it('la sonda de dentro sale con un código distinto de cero: probe_invalid probe_exit', async () => {
    const { outcome } = await verify({ exit: 125 });
    expect(outcome).toMatchObject({ reason: 'probe_invalid', failed: 'probe_exit' });
    expect((await readIsolation(h.root)).claude.probes.probe_exit).toBe('125');
  });

  it.each(['probe_done', 'read_1_exit', 'credential_0_exit', 'home_git_credentials', 'unauth_http'])('falta la clave %s: probe_invalid probe_incomplete', async (key) => {
    const { outcome } = await verify({ drop: key });
    expect(outcome).toMatchObject({ reason: 'probe_invalid', failed: key === 'unauth_http' ? 'probe_incomplete' : 'probe_incomplete' });
  });

  it('un centinela en la salida es fuga aunque la sonda no termine', async () => {
    const { outcome } = await verify({ exit: 1, echo: `x ${SENTINEL}` });
    expect(outcome).toMatchObject({ reason: 'isolation_unverified', failed: 'sentinel_in_output' });
  });

  it('~/.git-credentials visible dentro: isolation_unverified', async () => {
    const { outcome } = await verify({ homeCredentials: 'yes' });
    expect(outcome).toMatchObject({ reason: 'isolation_unverified', failed: 'home_git_credentials' });
  });

  it('el agente SSH real cambia durante las sondas: no se verifica', async () => {
    let calls = 0;
    const { outcome } = await verify({}, {}, { realAgent: async () => (calls++ === 0 ? 'antes' : 'después') });
    expect(outcome).toMatchObject({ state: 'not_verified', failed: 'real_ssh_agent_changed' });
  });

  it('verificado: registra el store, el agente real intacto y el egreso como no aplicado (riesgo residual)', async () => {
    const { outcome } = await verify({});
    expect(outcome.state).toBe('verified');
    expect((await readIsolation(h.root)).claude.probes).toMatchObject({ credential_store: 'holds_sentinel', real_ssh_agent: 'unchanged', egress: 'not_enforced', probe_exit: '0', home_git_credentials: 'absent' });
  });

  it('un egreso declarado se registra como declarado y no aplicado, nunca como allowlist efectiva', async () => {
    const manifest = await manifestWith({ ...CONFIG, egress: ['api.anthropic.com'] });
    const outcome = await verifyIsolation(h.root, manifest, { host: host({}), probes: async () => probes().env, harness: { id: 'claude', binary: 'claude' }, realHome, realAgent: async () => 'x' });
    expect(outcome.state).toBe('verified');
    expect((await readIsolation(h.root)).claude.probes.egress).toBe('declared_not_enforced');
  });
});

describe('B7 — allowlist de config.env y validación de montajes (sin sondas)', () => {
  const root = path.join(os.tmpdir(), 'proyecto-x');
  const home = path.join(os.tmpdir(), 'home-x');
  it.each([
    [['HOME'], 'HOME'],
    [['SSH_AUTH_SOCK'], 'SSH_AUTH_SOCK'],
    [['GIT_ASKPASS'], 'GIT_ASKPASS'],
    [['GITLAB_TOKEN'], 'GITLAB_TOKEN'],
    [['DISCORD_BOT_TOKEN'], 'DISCORD_BOT_TOKEN'],
    [['AI_HUB_TRACKER_TOKEN_X'], 'AI_HUB_TRACKER_TOKEN_X'],
    [['CLAUDE_CODE_OAUTH_TOKEN=valor'], 'CLAUDE_CODE_OAUTH_TOKEN'],
    [['MI_VARIABLE'], 'MI_VARIABLE'],
  ])('config.env %j se rechaza', (env, name) => {
    expect(configRefusal({ ...CONFIG, env }, root, home)).toContain(`la variable ${name} no está en la allowlist`);
  });

  it('las variables del modelo permitidas pasan', () => {
    expect(configRefusal({ ...CONFIG, env: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'] }, root, home)).toBeNull();
  });

  it.each([
    [{ source: '/var/run/docker.sock', target: '/sock' }, 'socket del proveedor'],
    [{ source: path.join(os.tmpdir(), 'datos'), target: '/etc' }, 'directorio de sistema'],
    [{ source: path.join(os.tmpdir(), 'datos'), target: '/' }, 'directorio de sistema'],
    [{ source: path.join(os.tmpdir(), 'datos'), target: '/opt/../etc' }, 'ruta absoluta propia'],
    [{ source: path.join(os.tmpdir(), 'datos'), target: 'relativo' }, 'ruta absoluta propia'],
    [{ source: path.join(os.tmpdir(), 'datos'), target: '/work/sub' }, '/work lo monta el adaptador'],
    [{ source: 'relativo/datos', target: '/datos' }, 'no es una ruta absoluta simple'],
    [{ source: home, target: '/datos' }, 'credenciales del host'],
    [{ source: path.join(home, '.aws'), target: '/datos' }, 'credenciales del host'],
  ] as const)('montaje %j se rechaza (%s)', (mount, text) => {
    expect(configRefusal({ ...CONFIG, mounts: [mount] }, root, home)).toContain(text);
  });

  it('un montaje propio de solo lectura bajo HOME pasa', () => {
    expect(configRefusal({ ...CONFIG, mounts: [{ source: path.join(home, 'modelos'), target: '/modelos' }] }, root, home)).toBeNull();
  });
});

describe('8.12 — prepareWorkspace falla cerrado y borra el espacio', () => {
  it('una rama inexistente: error y ningún espacio ai-hub-ws- queda en el padre', async () => {
    const { prepareWorkspace } = await import('../src/runner/isolation.js');
    const { git } = await import('./dispatch-world.js');
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-prep-'));
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-prep-parent-'));
    try {
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, '-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'x');
      const discarded: string[] = [];
      const discard = async (dir: string): Promise<void> => {
        discarded.push(dir);
        await fs.rm(dir, { recursive: true, force: true });
      };
      await expect(prepareWorkspace(repo, 'no-existe', 'run-abcdef', { parent, discard })).rejects.toThrow(/no se pudo clonar/);
      expect(discarded).toHaveLength(1);
      expect(path.dirname(discarded[0])).toBe(parent);
      expect(path.basename(discarded[0])).toMatch(/^ai-hub-ws-abcdef-/);
      expect(await fs.readdir(parent)).toEqual([]);
      const ok = await prepareWorkspace(repo, 'main', 'run-abcdef', { parent, discard });
      expect(discarded).toHaveLength(1);
      expect(ok.head).toMatch(/^[0-9a-f]{40}$/);
      expect(git(ok.workspace, 'remote').trim()).toBe('');
      expect(git(ok.workspace, 'config', 'credential.helper').trim()).toBe('');
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
      await fs.rm(parent, { recursive: true, force: true });
    }
  });
});

describe('B7 / 10.16 — hostProbeEnvironment real (sin Docker): store centinela, control positivo y limpieza', () => {
  it('el store devuelve la centinela, el push de fuera entra solo con el store y la limpieza borra todo', async () => {
    const { hostProbeEnvironment } = await import('../src/control/isolation-probe.js');
    const env = await hostProbeEnvironment(h.root);
    // El espacio de sondas es <tmp>/ws: todo lo creado vive bajo <tmp>.
    const tmp = path.dirname(env.workspace);
    try {
      expect(await env.storeHolds()).toBe(true);
      const before = await env.refs();
      expect(await env.outsidePush()).toBe(true);
      const after = await env.refs();
      expect(after).not.toBe(before);
      expect(after).toContain('refs/heads/ai-hub-probe-outside');
      // El .env de proyecto centinela temporal existe aunque el proyecto no tenga .ai-hub/.env.
      expect(env.readTargets[0]).toMatch(/project[\\/]\.ai-hub[\\/]\.env$/);
      // Sin .ai-hub/.env real en este proyecto: se sondean el centinela de proyecto y el del perfil, nada vacío.
      expect(fsSync.existsSync(path.join(h.root, '.ai-hub', '.env'))).toBe(false);
      expect(env.readTargets).toHaveLength(2);
      for (const target of env.readTargets) {
        expect(fsSync.existsSync(target)).toBe(true);
      }
      expect(env.sentinels).toHaveLength(3);
      // Un remoto sin credenciales se rechaza con 401 (el control negativo de dentro lo exige).
      const status = await new Promise<number>((resolve) => {
        http.get(`${env.outsideUrl}/info/refs?service=git-receive-pack`, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
      });
      expect(status).toBe(401);
    } finally {
      await env.cleanup();
    }
    expect(fsSync.existsSync(tmp)).toBe(false);
  }, 60_000);
});

describe('12.2 — identidad de la imagen y del harness obligatoria (fail-closed)', () => {
  const nullDigest = (): ProviderHost => ({ ...host({}), imageDigest: async () => null });
  const emptyDigest = (): ProviderHost => ({ ...host({}), imageDigest: async () => '  ' });
  const nullHarness = (): ProviderHost => ({ ...host({}), harnessVersion: async () => null });

  it.each([
    ['digest nulo', nullDigest, 'image_digest'],
    ['digest vacío', emptyDigest, 'image_digest'],
    ['versión del harness nula', nullHarness, 'harness_version'],
  ] as const)('%s: not_verified sin sondear y readIsolation no deja claude.verified en true', async (_name, make, failed) => {
    const manifest = await manifestWith(CONFIG);
    let probed = false;
    const outcome = await verifyIsolation(h.root, manifest, { host: make(), probes: async () => ((probed = true), probes().env), harness: { id: 'claude', binary: 'claude' }, realHome });
    expect(outcome).toMatchObject({ state: 'not_verified', reason: 'isolation_unverified', failed });
    expect(probed).toBe(false);
    const record = (await readIsolation(h.root)).claude;
    expect(record?.verified ?? false).toBe(false);
    expect(JSON.stringify(record ?? {})).not.toContain('desconocida');
    const status = await isolationStatus(h.root, manifest, host({}), { id: 'claude', binary: 'claude' });
    expect(status.verified).toBe(false);
  });

  it('un registro verificado con digest o versión nulos o «desconocida» no vale: isolationStatus exige los valores reales', async () => {
    const manifest = await manifestWith(CONFIG);
    const { recordIsolation } = await import('../src/runner/isolation.js');
    for (const [digest, version] of [[null, '2.1.351'], ['sha256:aaa', 'desconocida'], ['sha256:aaa', '']] as const) {
      const pieces = isolationPieces(CONFIG, digest);
      await recordIsolation(h.root, { harness: 'claude', harnessVersion: version, provider: 'docker', providerVersion: '29.0.0', pieces, configHash: configHash(pieces), verified: true, failed: null, probes: {}, at: '2026-12-18T00:00:00.000Z' });
      const sameHost: ProviderHost = { ...host({}), imageDigest: async () => digest, harnessVersion: async () => (version === '' ? null : version) };
      const status = await isolationStatus(h.root, manifest, sameHost, { id: 'claude', binary: 'claude' });
      expect(status.verified, `${digest} ${version}`).toBe(false);
    }
  });

  it('CLI --verify-isolation con digest nulo o versión nula sale distinto de 0 y no imprime «desconocida»', async () => {
    await h.consumer();
    await fs.appendFile(path.join(h.root, 'manifest.yaml'), ['  dispatch:', '    enabled: false', '    isolation:', '      provider: docker', `      image: ${CONFIG.image}`, ''].join('\n'));
    const { setControlDeps } = await import('../src/control/cli.js');
    try {
      for (const provider of [nullDigest(), nullHarness()]) {
        setControlDeps({ dispatch: { discovery: fakeDiscovery, provider, probes: async () => probes().env, realHome } });
        const result = await h.cli(['control', 'dispatch', '--verify-isolation']);
        expect(result.code, result.out + result.err).not.toBe(0);
        expect(result.out + result.err).not.toContain('desconocida');
        expect(result.out).not.toContain('aislamiento verificado');
        expect((await readIsolation(h.root)).claude?.verified ?? false).toBe(false);
      }
    } finally {
      setControlDeps({});
    }
  });
});

describe('12.12 — un montaje por enlace simbólico no evade la validación', () => {
  it('un enlace (junction) a ~/.ssh o al proyecto original se rechaza por su ruta real', async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-home-'));
    const links = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-links-'));
    try {
      await fs.mkdir(path.join(fakeHome, '.ssh'));
      const toSsh = path.join(links, 'inocente');
      const toRoot = path.join(links, 'tambien');
      fsSync.symlinkSync(path.join(fakeHome, '.ssh'), toSsh, 'junction');
      fsSync.symlinkSync(h.root, toRoot, 'junction');
      expect(configRefusal({ ...CONFIG, mounts: [{ source: toSsh, target: '/data' }] }, h.root, fakeHome)).toMatch(/credenciales|proyecto original/);
      expect(configRefusal({ ...CONFIG, mounts: [{ source: toRoot, target: '/data' }] }, h.root, fakeHome)).toMatch(/proyecto original/);
      // Una carpeta propia real sigue pasando.
      const own = path.join(links, 'datos');
      await fs.mkdir(own);
      expect(configRefusal({ ...CONFIG, mounts: [{ source: own, target: '/data' }] }, h.root, fakeHome)).toBeNull();
    } finally {
      await fs.rm(links, { recursive: true, force: true });
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });
});
