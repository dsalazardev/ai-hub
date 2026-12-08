import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { listProposals } from '../src/writes/proposals.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runEnroll, PROFILE } from '../src/control/enroll.js';
import { setControlDeps } from '../src/control/cli.js';
import {
  APPROVER,
  BOT_TOKEN,
  CHANNEL,
  creating,
  fakeHermes,
  treeHash,
  type FakeHermes,
} from './control-onboarding-fake.js';
import { harness, hostNames, type Harness } from './control-harness.js';
import type { ProjectHostNames } from '../src/control/profiles.js';

/** init-fiabilidad 8.8: perfil completo, solo lectura, componentes y causa accionable. */

let h: Harness;
let hermes: FakeHermes;
/** Nombres de este proyecto en el perfil de control (named-hermes-profiles D3). */
let names: ProjectHostNames;

beforeEach(async () => {
  h = await harness();
  await h.consumer();
  hermes = await fakeHermes(h.root);
  names = await hostNames(h.root);
});

afterEach(async () => {
  await h.dispose();
});

const profileDir = (): string => path.join(hermes.home, 'profiles', PROFILE);
const envFile = (): string => path.join(profileDir(), '.env');

async function completeProfile(): Promise<void> {
  const initial = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
  expect(initial.code, initial.lines.join('\n')).toBe(0);
  await fs.appendFile(
    envFile(),
    [
      `DISCORD_BOT_TOKEN=${BOT_TOKEN}`,
      `DISCORD_ALLOWED_USERS=${APPROVER}`,
      `DISCORD_ALLOWED_CHANNELS=${CHANNEL}`,
      `DISCORD_HOME_CHANNEL=${CHANNEL}`,
      '',
    ].join('\n'),
  );
}

const READ_ONLY = (args: string[]): boolean => {
  const rest = args[0] === '-p' ? args.slice(2) : args;
  return rest.includes('list') || (rest[0] === 'gateway' && rest[1] === 'status') || rest[0] === '--version';
};

describe('init-fiabilidad 8.8 — enroll --check completo', () => {
  it('complete profile exits 0 and lists each component without secrets', async () => {
    await completeProfile();
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(outcome.code, outcome.lines.join('\n')).toBe(0);
    const text = outcome.lines.join('\n');
    for (const component of ['perfil', 'configuración', 'canal', 'aprobadores', 'skill', 'scripts', 'identidad', 'webhook', 'ruta', 'cron', 'modelo', 'gateway']) {
      expect(text).toContain(component);
    }
    expect(text).toContain('[OK]');
    expect(text).toContain('[NO VERIFICABLE] modelo');
    expect(text).not.toContain(BOT_TOKEN);
    expect(outcome.missing ?? []).toEqual([]);
  });

  it('read-only: the tree stays byte-identical and only read-only commands run', async () => {
    await completeProfile();
    // webhook-operativo: el config.yaml del perfil ya lleva platforms.webhook; el modelo se añade sin borrarlo.
    await fs.appendFile(path.join(profileDir(), 'config.yaml'), 'model: provider/model\n');
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    hermes.calls.length = 0;
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(outcome.code, outcome.lines.join('\n')).toBe(0);
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
    expect(creating(hermes.calls)).toEqual([]);
    expect(hermes.calls.every((args) => READ_ONLY(args))).toBe(true);
  });

  it('route missing is reported with enroll --yes and exits 1', async () => {
    await completeProfile();
    hermes.routes.clear();
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(outcome.code).toBe(1);
    expect(outcome.stage).toBe('webhook-route');
    expect(outcome.lines.join('\n')).toContain(`[FAIL] ruta: ${names.route}`);
    expect(outcome.action).toBe('ai-hub control enroll --yes');
  });

  it('a profile alone is incomplete and names the missing components', async () => {
    await fs.mkdir(profileDir(), { recursive: true });
    await fs.writeFile(envFile(), 'DISCORD_BOT_TOKEN=sentinel\n');
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(outcome.code).toBe(1);
    expect(outcome.missing).toEqual(expect.arrayContaining(['skill', 'scripts', 'identidad', 'ruta', 'cron']));
    expect(creating(hermes.calls)).toEqual([]);
  });

  it('a gateway that is not installed is reported as not verifiable and does not fail', async () => {
    await completeProfile();
    hermes.gatewayInstalled = false;
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(outcome.code, outcome.lines.join('\n')).toBe(0);
    expect(outcome.lines.join('\n')).toContain('[NO VERIFICABLE] gateway');
  });

  it('a gateway installed but stopped fails with the restart action', async () => {
    await completeProfile();
    hermes.gatewayRunning = false;
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(outcome.code).toBe(1);
    expect(outcome.stage).toBe('gateway');
    expect(outcome.action).toBe('hermes gateway restart');
  });
});

describe('fabrica-verificable 1.3 — el check decide por la evidencia del dueño del listener', () => {
  const STORE_SECRET = 'AIHUB_STORE_SECRET_SENTINEL_check';

  async function multiplexed(): Promise<void> {
    hermes.topology = 'multiplex';
    // D-65 (R-119): el dueño compartido recibe una propuesta; la persona la aplica y se repite enroll.
    const proposed = await runEnroll(h.root, { mode: 'yes', host: hermes.host, webhookOwner: 'default' });
    expect(proposed.code).toBe(1);
    const proposal = (await listProposals(h.root)).find((item) => item.capability === 'hermes-webhook');
    expect(proposal).toBeDefined();
    const owner = path.join(hermes.home, 'config.yaml');
    await fs.writeFile(owner, `${await fs.readFile(owner, 'utf8').catch(() => '')}${proposal!.fragment}`);
    const initial = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect(initial.code, initial.lines.join('\n')).toBe(0);
    await fs.appendFile(
      envFile(),
      [`DISCORD_BOT_TOKEN=${BOT_TOKEN}`, `DISCORD_ALLOWED_USERS=${APPROVER}`, `DISCORD_ALLOWED_CHANNELS=${CHANNEL}`, `DISCORD_HOME_CHANNEL=${CHANNEL}`, ''].join('\n'),
    );
    // El store del dueño del listener, tal como lo escribe Hermes: la ruta ligada al perfil de control, con su secreto.
    await fs.writeFile(
      path.join(hermes.home, 'webhook_subscriptions.json'),
      JSON.stringify({ [names.route]: { profile: PROFILE, events: ['Issue Hook', 'Merge Request Hook'], secret: STORE_SECRET, script: names.routeScript } }),
    );
  }

  it('listening, route in the owner store and `webhook list` exiting 1: exit 0, both present, owner named', async () => {
    await multiplexed();
    hermes.failOn.set('webhook list', { status: 1, stdout: 'Webhook platform is not enabled. To set it up:' });
    hermes.calls.length = 0;
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    const text = outcome.lines.join('\n');
    expect(outcome.code, text).toBe(0);
    expect(text).toContain('[OK] webhook: plataforma habilitada y escuchando en 127.0.0.1:8644');
    expect(text).toContain(`[OK] ruta: ${names.route}`);
    expect(text).toMatch(/listener: dueño "default" \(según /);
    expect(text).toMatch(/aviso: .*webhook list/);
    expect(text).not.toContain('[FAIL]');
    expect(text).not.toContain(STORE_SECRET);
    expect(creating(hermes.calls)).toEqual([]);
  });

  it('`gateway status` exiting 1 with the same evidence: the owner is resolved by evidence', async () => {
    await multiplexed();
    hermes.failOn.set('gateway status', { status: 1, stdout: '', stderr: 'gateway status unavailable' });
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    const text = outcome.lines.join('\n');
    expect(outcome.code, text).toBe(0);
    expect(text).toContain('[OK] webhook');
    expect(text).toContain(`[OK] ruta: ${names.route}`);
    expect(text).toMatch(/listener: dueño "default" \(según la evidencia/);
  });

  it('declared but not listening names the restart and --check --wait', async () => {
    await multiplexed();
    hermes.listener = { loaded: false, port: null, secretFromEnv: false };
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    const text = outcome.lines.join('\n');
    expect(outcome.code).toBe(1);
    expect(text).toContain('declarado pero no escucha');
    expect(text).toContain('--check --wait');
    expect(text).toContain(`[OK] ruta: ${names.route}`);
  });

  it('--check --wait waits read-only, and --wait without --check or with a bad value exits 2', async () => {
    await multiplexed();
    setControlDeps({ hermesHost: hermes.host });
    hermes.calls.length = 0;
    const waited = await h.cli(['control', 'enroll', '--check', '--wait']);
    expect(waited.code, waited.out + waited.err).toBe(0);
    expect(creating(hermes.calls)).toEqual([]);
    expect((await h.cli(['control', 'enroll', '--yes', '--wait'])).code).toBe(2);
    expect((await h.cli(['control', 'enroll', '--check', '--wait', '901'])).code).toBe(2);
    expect(creating(hermes.calls)).toEqual([]);
  });
});

describe('enroll --yes nombra por qué la identidad queda pendiente', () => {
  const soulFile = (): string => path.join(profileDir(), 'SOUL.md');

  it('un bloque marcado cuyo hash no está en el historial se informa como editado, no como sin adoptar', async () => {
    await completeProfile();
    const original = await fs.readFile(soulFile(), 'utf8');
    await fs.writeFile(soulFile(), original.replace('Nunca apruebas', 'Sí apruebas'));
    const outcome = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const text = outcome.lines.join('\n');
    expect(outcome.code, text).toBe(1);
    expect(outcome.stage).toBe('identity');
    expect(outcome.pending).toBe(true);
    expect(text).toContain('[FAIL] identidad: editado; el bloque no coincide con el historial; ');
    expect(text).not.toContain('sin adoptar');
  });

  it('un SOUL.md sin bloque gestionado en un perfil existente se informa como sin adoptar', async () => {
    await completeProfile();
    await fs.writeFile(soulFile(), '# Identidad propia del operador\n');
    const outcome = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    const text = outcome.lines.join('\n');
    expect(outcome.code, text).toBe(1);
    expect(outcome.stage).toBe('identity');
    expect(outcome.pending).toBe(true);
    expect(text).toContain('[FAIL] identidad: sin adoptar; ');
    expect(text).not.toContain('editado; el bloque no coincide');
    expect(await fs.readFile(soulFile(), 'utf8')).toBe('# Identidad propia del operador\n');
  });
});

describe('tracker-project-path 3.3 — enroll --check incluye el proyecto del tracker', () => {
  const KEYS = 'GITLAB_URL=https://gitlab.example.test\nGITLAB_TOKEN=glpat-sentinel\n';

  async function setHarnessEnv(text: string): Promise<void> {
    await fs.writeFile(path.join(h.root, '.ai-hub', '.env'), text);
  }

  async function editManifest(edit: (text: string) => string): Promise<void> {
    const file = path.join(h.root, 'manifest.yaml');
    await fs.writeFile(file, edit(await fs.readFile(file, 'utf8')));
  }

  it('resuelto: sale 0 y nombra la fuente', async () => {
    await completeProfile();
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(outcome.code, outcome.lines.join('\n')).toBe(0);
    expect(outcome.lines.join('\n')).toContain('[OK] tracker:project: ruta del proyecto desde .ai-hub/.env › GITLAB_PROJECT_PATH');
    expect(outcome.ready).toContain('tracker:project');
  });

  it('sin proyecto: sale 1 con la acción set-project', async () => {
    await completeProfile();
    await setHarnessEnv(KEYS);
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(outcome.code).toBe(1);
    expect(outcome.missing).toEqual(['tracker:project']);
    expect(outcome.action).toBe('ai-hub tracker set-project <ruta>');
    expect(outcome.lines.join('\n')).toContain('[FAIL] tracker:project: falta la ruta del proyecto');
  });

  it('inválido: nombra la fuente y la regla sin el valor', async () => {
    await completeProfile();
    await setHarnessEnv(`${KEYS}GITLAB_PROJECT_PATH=grupo\n`);
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    const text = outcome.lines.join('\n');
    expect(outcome.code).toBe(1);
    expect(text).toContain('.ai-hub/.env › GITLAB_PROJECT_PATH');
    expect(text).toContain('single_segment');
    expect(text).not.toContain('GITLAB_PROJECT_PATH=grupo');
  });

  it('conflicto: nombra las dos fuentes', async () => {
    await completeProfile();
    await setHarnessEnv(`${KEYS}GITLAB_PROJECT_PATH=grp/other\n`);
    await editManifest((text) => text.replace('  tokenEnv: GITLAB_TOKEN\n', '  tokenEnv: GITLAB_TOKEN\n  project: grp/demo\n'));
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    const text = outcome.lines.join('\n');
    expect(outcome.code).toBe(1);
    expect(text).toContain('manifest.tracker.project');
    expect(text).toContain('.ai-hub/.env › GITLAB_PROJECT_PATH');
    expect(text).not.toContain('grp/other');
  });

  it('sin bloque tracker: sale 1 con init --yes --declare-tracker si las claves están, ai-hub init si no; doctor no se degrada por ello', async () => {
    await completeProfile();
    await editManifest((text) => text.replace('tracker:\n  kind: gitlab\n  urlEnv: GITLAB_URL\n  tokenEnv: GITLAB_TOKEN\n', ''));
    const withKeys = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(withKeys.code).toBe(1);
    expect(withKeys.missing).toContain('tracker:project');
    expect(withKeys.action).toBe('ai-hub init --yes --declare-tracker');
    await setHarnessEnv('');
    const withoutKeys = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(withoutKeys.action).toBe('ai-hub init');
    const doctor = await h.cli(['doctor']);
    expect(doctor.out).toContain('tracker:project');
    expect(doctor.out).toMatch(/tracker:project[^\n]*tracker no configurado/);
  });

  it('solo lectura con el proyecto ausente: el árbol queda idéntico byte a byte', async () => {
    await completeProfile();
    await setHarnessEnv(KEYS);
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    const outcome = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(outcome.code).toBe(1);
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
  });
});
