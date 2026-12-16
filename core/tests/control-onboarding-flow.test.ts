import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { listProposals } from '../src/writes/proposals.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from '../src/cli/args.js';
import { cmdInit } from '../src/cli/onboarding.js';
import { writeBacklogSeed, type AssistantPrompts } from '../src/cli/assistant.js';
import { ADVISOR_DECISION, advisorTokenQuestion, offerControlStep, runControlStep } from '../src/control/onboard-step.js';
import { runEnroll } from '../src/control/enroll.js';
import { runUnenroll } from '../src/control/unenroll.js';
import { profiles, projectHostNames } from '../src/control/profiles.js';
import { RETAKE_ACTION } from '../src/cli/integrations.js';
import { parseDotenv } from '../src/env/dotenv.js';
import { loadManifestContext } from '../src/manifest/manifest.js';
import { runSync } from '../src/sync/sync.js';
import { diagnose } from '../src/cli/doctor.js';
import {
  APPROVER,
  BOT_TOKEN,
  CHANNEL,
  DEFAULT_PROFILE_ENV,
  DEFAULT_SOUL,
  OTHER_TOKEN,
  SimulatedCrash,
  creating,
  fakeDiscord,
  fakeHermes,
  filesContaining,
  noHermesHost,
  scripted,
  stepContext,
  treeHash,
  type FakeDiscord,
  type FakeHermes,
} from './control-onboarding-fake.js';
import { harness, type Harness } from './control-harness.js';

/** control-onboarding, fases 2–5: preguntas obligatorias, validación, escritura, enroll, gateway, idea y no interactivo. */

let h: Harness;
let hermes: FakeHermes;
let discord: FakeDiscord;
let template: Harness;

/** Archivos del consumidor que mencionan la parte única de su ruta (deben ser ninguno para poder copiarlo). */
async function pathsNaming(root: string): Promise<string[]> {
  const found: string[] = [];
  // La parte única es el temporal que contiene la raíz; se compara sin mayúsculas porque los identificadores derivados
  // de la ruta se guardan en minúsculas y `mkdtemp` genera mayúsculas.
  const needle = path.basename(path.dirname(root)).toLowerCase();
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if ((await fs.readFile(full, 'utf8')).toLowerCase().includes(needle)) {
        found.push(path.relative(root, full));
      }
    }
  }
  await walk(root);
  return found;
}

// El consumidor de partida es idéntico en todos los casos (mismo `init --preset-only --yes` y mismo bloque de tracker):
// se prepara una vez y cada caso recibe una copia en su propio directorio temporal. Repetir el `init` en cada
// `beforeEach` costaba 1,6–2,4 s en reposo y superaba el hookTimeout de 10 s del proyecto unit bajo la carga de la
// suite completa. La identidad del proyecto sale del nombre del directorio: plantilla y casos usan el mismo
// (`CONSUMER_DIR`) dentro de su propio temporal, y la copia solo vale si el árbol no nombra esa parte única de su ruta:
// se comprueba, no se supone.
const CONSUMER_DIR = 'ai-control-consumer';

beforeAll(async () => {
  template = await harness({ dirName: CONSUMER_DIR });
  await template.consumer({ control: false });
  expect(await pathsNaming(template.root), 'el consumidor de partida nombra su propio directorio: no se puede copiar').toEqual([]);
}, 120_000);

afterAll(async () => {
  await template.dispose();
});

beforeEach(async () => {
  h = await harness({ dirName: CONSUMER_DIR });
  await fs.cp(template.root, h.root, { recursive: true });
  hermes = await fakeHermes(h.root);
  discord = fakeDiscord();
});

afterEach(async () => {
  await h.dispose();
});

const ACCEPT = ['s', '', '', BOT_TOKEN, '', CHANNEL, APPROVER, '', ''];

async function step(replies: Array<string | boolean | null | string[]>, idea: string | null = null) {
  const sink = { out: [] as string[], err: [] as string[] };
  const script = scripted(replies);
  const code = await offerControlStep(script.prompts, stepContext(h, sink, { controlHost: hermes.host, discordFetch: discord.fetch }), idea);
  const text = [...sink.out, ...sink.err, ...script.notes, ...script.asked].join('\n');
  return { code, out: sink.out, err: sink.err, notes: script.notes, asked: script.asked, text };
}

const profileEnv = () => path.join(hermes.home, 'profiles', 'hermes-control', '.env');

async function noWrites(): Promise<void> {
  expect(await filesContaining(h.root, BOT_TOKEN)).toEqual([]);
  expect(await filesContaining(hermes.home, BOT_TOKEN)).toEqual([]);
  expect(creating(hermes.calls)).toEqual([]);
  expect((await loadManifestContext(h.root)).manifest.control).toBeUndefined();
}

describe('fase 2 — token obligatorio y enmascarado (2.1)', () => {
  it('asks for the token first through the masked prompt and repeats an empty one', async () => {
    const result = await step(['s', '', '', '', BOT_TOKEN, '', CHANNEL, APPROVER, '', '']);
    expect(result.code, result.text).toBe(0);
    const tokenAsks = result.asked.filter((call) => call.includes('Token del bot de Discord (obligatorio'));
    expect(tokenAsks).toHaveLength(2);
    expect(tokenAsks.every((call) => call.startsWith('password:'))).toBe(true);
    expect(result.asked[3].startsWith('password:')).toBe(true);
    expect(result.notes.join('\n')).toContain('El token es obligatorio');
    expect(result.text).not.toContain(BOT_TOKEN);
  });
});

describe('fase 2 — validación con Discord (2.2)', () => {
  it('a valid token shows the bot name, never the token', async () => {
    const result = await step(ACCEPT);
    expect(result.notes.join('\n')).toContain('bot "ai-hub-control-bot"');
    expect(result.text).not.toContain(BOT_TOKEN);
  });

  it('a 401 token is rejected, never saved, and asked again', async () => {
    discord.tokenStatus = 401;
    const result = await step(['s', '', '', BOT_TOKEN, null]);
    expect(result.notes.join('\n')).toContain('Discord rechazó el token (HTTP 401)');
    expect(result.asked.filter((call) => call.startsWith('password:'))).toHaveLength(2);
    await noWrites();
  });

  it('unreachable Discord asks before saving; declining asks for the token again', async () => {
    discord.tokenStatus = 'network';
    const result = await step(['s', '', '', BOT_TOKEN, false, null]);
    expect(result.asked.some((call) => call.startsWith('confirm:') && call.includes('sin validar'))).toBe(true);
    expect(result.asked.filter((call) => call.startsWith('password:'))).toHaveLength(2);
    await noWrites();
  });
});

describe('fase 2 — canal, aprobador y valores por defecto (2.3, 2.4)', () => {
  it('an invisible channel id is asked again; a name resolves to its id', async () => {
    const result = await step(['s', '', '', BOT_TOKEN, '', '111111111111111111', '#control', APPROVER, '', '']);
    expect(result.code, result.text).toBe(0);
    expect(result.notes.join('\n')).toContain('Ningún canal con ese id es visible para el bot (HTTP 404)');
    expect(result.notes.join('\n')).toContain(`Canal: ${CHANNEL} (#control)`);
  });

  it('an ambiguous name asks for the numeric id', async () => {
    discord.guildChannels.push({ id: '222222222222222222', name: 'control', type: 0 });
    const result = await step(['s', '', '', BOT_TOKEN, '', 'control', null]);
    expect(result.notes.join('\n')).toContain('Hay 2 canales con ese nombre');
    await noWrites();
  });

  it('a non-numeric approver is asked again; empty TTL and expiry take 24 and block', async () => {
    const result = await step(['s', '', '', BOT_TOKEN, '', CHANNEL, '@persona', APPROVER, '', '']);
    expect(result.code, result.text).toBe(0);
    expect(result.notes.join('\n')).toContain('id numérico de usuario');
    expect((await loadManifestContext(h.root)).manifest.control).toEqual({ approvers: [APPROVER], channelId: CHANNEL, ttlHours: 24, expire: 'block', pollMinutes: 15 });
  });
});

describe('fase 2 — cancelar tras el token (2.5)', () => {
  it('cancelling at the channel leaves no token anywhere and runs no Hermes command that writes', async () => {
    await fs.mkdir(hermes.home, { recursive: true });
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    const result = await step(['s', '', '', BOT_TOKEN, null]);
    expect(result.out.join('\n')).toContain('control: cancelado; no se escribió nada');
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
    await noWrites();
  });
});

describe('fase 3 — perfil independiente y escritura (3.1–3.4)', () => {
  it('refuses a token already used by another profile before the channel, printing nothing secret', async () => {
    const other = path.join(hermes.home, 'profiles', 'personal');
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(path.join(other, '.env'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
    const result = await step(['s', '', '', BOT_TOKEN, null]);
    expect(result.code).toBe(0);
    expect(result.notes.join('\n')).toContain('perfil "personal"');
    expect(result.asked.filter((call) => call.includes('Canal de Discord'))).toEqual([]);
    expect(result.text).not.toContain(BOT_TOKEN);
    expect(await filesContaining(hermes.home, BOT_TOKEN)).toEqual(['profiles/personal/.env']);
    expect(creating(hermes.calls)).toEqual([]);
  });

  it('creates the profile without cloning and writes only the profile env, keeping other keys', async () => {
    await fs.mkdir(path.dirname(profileEnv()), { recursive: true });
    await fs.writeFile(profileEnv(), 'KEEP_ME=1\n');
    const result = await step(ACCEPT);
    expect(result.code, result.text).toBe(0);
    const env = parseDotenv(await fs.readFile(profileEnv(), 'utf8'));
    expect(Object.keys(env).sort()).toEqual(['DISCORD_ALLOWED_CHANNELS', 'DISCORD_ALLOWED_USERS', 'DISCORD_BOT_TOKEN', 'DISCORD_HOME_CHANNEL', 'KEEP_ME']);
    expect(env.DISCORD_ALLOWED_USERS).toBe(APPROVER);
    expect(env.DISCORD_ALLOWED_CHANNELS).toBe(CHANNEL);
    expect(await filesContaining(h.root, BOT_TOKEN)).toEqual([]);
    expect(await filesContaining(hermes.home, BOT_TOKEN)).toEqual(['profiles/hermes-control/.env']);
    expect(hermes.calls.flat().some((arg) => /^--clone/.test(arg))).toBe(false);
    expect(result.text).not.toContain(BOT_TOKEN);
  });

  // idea-input (desviación 10): 30 s; con la máquina cargada superó los 10 s del proyecto unit (10,9 s).
  it('a fresh profile is created with exactly profile create hermes-control --no-skills', { timeout: 30_000 }, async () => {
    const result = await step(ACCEPT);
    expect(result.code, result.text).toBe(0);
    expect(creating(hermes.calls)[0]).toEqual(['profile', 'create', 'hermes-control', '--no-skills']);
    const manifest = (await loadManifestContext(h.root)).manifest;
    expect(manifest.control).toEqual({ approvers: [APPROVER], channelId: CHANNEL, ttlHours: 24, expire: 'block', pollMinutes: 15 });
    const doctor = await h.cli(['doctor']);
    expect(doctor.out).toMatch(/^\[OK\]\s+control: 1 aprobador\(es\) en Discord/m);
  });

  it('a profile with another bot is not overwritten when reconfiguration is declined', async () => {
    await fs.mkdir(path.dirname(profileEnv()), { recursive: true });
    await fs.writeFile(profileEnv(), `DISCORD_BOT_TOKEN=${OTHER_TOKEN}\n`);
    const before = await fs.readFile(profileEnv(), 'utf8');
    const result = await step([...ACCEPT, false]);
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('ya tiene otro bot');
    expect(await fs.readFile(profileEnv(), 'utf8')).toBe(before);
    expect((await loadManifestContext(h.root)).manifest.control).toBeUndefined();
  });
});

describe('fase 3 — el hash del plan no cambia (3.5)', () => {
  it('the same choices give the same plan hash when skipping and when completing the control step', async () => {
    // init-fiabilidad (DEV-02): fuera de h.root, que tiene manifest.yaml; dentro, el asistente preguntaría por la raíz.
    const plans = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-plans-'));
    const run = async (name: string, control: Array<string | boolean | null>) => {
      // Mismo nombre de carpeta en los dos: el nombre del proyecto (que sale de la carpeta) entra en el plan.
      const dir = path.join(plans, name, 'consumer');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
      const sink = { out: [] as string[], err: [] as string[] };
      // tracker-project-path D4: el check del paso de control exige un tracker con proyecto; las tres corridas lo
      // configuran igual (URL, token, proyecto y sin verificación), así que el hash del plan sigue siendo comparable.
      const tracker = ['s', 'https://gitlab.example.test', 'glpat-plan-hash', 'grp/demo', ''];
      const replies: Array<unknown> = [['claude'], 'full', ['py', 'sh', 'ps'], 'sh', '', true, ...tracker, ...control];
      let index = 0;
      const next = (): unknown => (index < replies.length ? replies[index++] : null);
      const prompts = {
        intro: () => undefined,
        note: () => undefined,
        multiselect: async () => {
          const reply = next();
          return Array.isArray(reply) ? (reply as string[]) : null;
        },
        select: async () => {
          const reply = next();
          return typeof reply === 'string' ? reply : null;
        },
        text: async () => {
          const reply = next();
          return typeof reply === 'string' ? reply : null;
        },
        confirm: async () => next() === true,
        password: async () => {
          const reply = next();
          return typeof reply === 'string' ? reply : null;
        },
      };
      const ctx = { ...stepContext(h, sink), cwd: dir, root: dir, interactive: true, assistantPrompts: prompts, controlHost: hermes.host, discordFetch: discord.fetch };
      expect(await cmdInit(parseArgs([]), ctx)).toBe(0);
      const out = [...sink.out, ...sink.err].join('\n');
      return { hash: /plan: ([0-9a-f]{64})/.exec(out)?.[1], out };
    };
    const skip = await run('skip', ['']);
    const accept = await run('accept', ACCEPT);
    // named-hermes-profiles 6.2: los nombres de los perfiles no entran en el hash del plan.
    hermes.standaloneOwner = 'gato';
    // Otro bot: el de la corrida anterior ya es de hermes-control y el paso nunca comparte un token entre perfiles.
    const named = await run('named', ['s', 'gato', 'pepito', OTHER_TOKEN, '', CHANNEL, APPROVER, '', '']);
    expect(skip.hash).toBeDefined();
    expect(accept.hash).toBe(skip.hash);
    expect(named.hash).toBe(skip.hash);
    expect(named.out).toContain('control: perfil gato');
    expect(accept.out).toContain('control: perfil hermes-control');
    expect(accept.out).not.toContain(BOT_TOKEN);
    await fs.rm(plans, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, { timeout: 300_000 });
});

describe('named-hermes-profiles 6.2 — los nombres primero', () => {
  const NAME_QUESTION = 'Nombre del perfil de Hermes';

  it('cancelar en el nombre del advisor no deja perfil, bloque del manifiesto ni línea de integración', async () => {
    const before = await treeHash(hermes.home);
    const result = await assistantInit([''], ['s', 'gato', null]);
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain('control: cancelado; no se escribió nada');
    expect(result.out.filter((line) => /name=(control|advisor)\b/.test(line))).toEqual([]);
    expect(creating(hermes.calls)).toEqual([]);
    expect(await treeHash(hermes.home)).toBe(before);
    const manifest = (await loadManifestContext(h.root)).manifest;
    expect(manifest.control).toBeUndefined();
    expect(manifest.advisor).toBeUndefined();
  }, 60_000);

  it('Gato se rechaza y se vuelve a preguntar; gato vale y llega al perfil y al manifiesto', async () => {
    hermes.standaloneOwner = 'gato';
    const result = await step(['s', 'Gato', 'gato', '', BOT_TOKEN, '', CHANNEL, APPROVER, '', '']);
    expect(result.code, result.text).toBe(0);
    expect(result.asked.filter((call) => call.includes(NAME_QUESTION))).toHaveLength(3);
    expect(result.notes.join('\n')).toContain('"Gato" no vale');
    expect(creating(hermes.calls).map((args) => args.join(' '))).toContain('profile create gato --no-skills');
    expect((await loadManifestContext(h.root)).manifest.control?.profile).toBe('gato');
    await expect(fs.access(path.join(hermes.home, 'profiles', 'hermes-control'))).rejects.toThrow();
  });

  it('el advisor no puede llamarse como el control ni "default"', async () => {
    const result = await step(['s', 'gato', 'gato', 'default', null]);
    expect(result.notes.join('\n')).toContain('deben llamarse distinto');
    expect(result.notes.join('\n')).toContain('"default" está reservado');
    expect(creating(hermes.calls)).toEqual([]);
  });

  it('Enter acepta los nombres de siempre, el manifiesto no declara profile y los nombres se ven antes de escribir', async () => {
    const result = await step(ACCEPT);
    expect(result.code, result.text).toBe(0);
    expect(result.asked.slice(1, 3).every((call) => call.startsWith(`text:${NAME_QUESTION}`))).toBe(true);
    expect(result.asked[3].startsWith('password:')).toBe(true);
    const project = (await loadManifestContext(h.root)).manifest.project.id;
    expect(result.notes).toContain(
      `Perfiles: control hermes-control (${path.join(hermes.home, 'profiles', 'hermes-control')}) · advisor hermes-advisor (${path.join(hermes.home, 'profiles', 'hermes-advisor')}) · job hermes-control-poll-${project} · script control-poll-${project}.sh.`,
    );
    expect((await loadManifestContext(h.root)).manifest.control?.profile).toBeUndefined();
  });
});

describe('fase 4 — enroll, gateway y resumen (4.1, 4.2, 4.4)', () => {
  it('runs the enrolment and ends with a gateway restart and exactly five summary lines', async () => {
    const result = await step(ACCEPT);
    expect(result.code, result.text).toBe(0);
    const writes = creating(hermes.calls).map((args) => args.join(' '));
    expect(writes.some((line) => line.includes('webhook subscribe ai-hub-gitlab'))).toBe(true);
    expect(writes.some((line) => line.includes('cron create'))).toBe(true);
    // webhook-operativo D2: el reinicio va al dueño del listener (aquí el propio perfil, `-p hermes-control`).
    expect(writes.at(-1)).toBe('-p hermes-control gateway restart');
    expect(result.out.at(-2)).toBe('pendiente: advisor (ai-hub advisor enroll)');
    expect(result.out.slice(-7, -2)).toEqual([
      `control: perfil hermes-control (${path.join(hermes.home, 'profiles', 'hermes-control')})`,
      `control: canal ${CHANNEL} (#control)`,
      `control: aprobador ${APPROVER}`,
      'control: ttl 24 h · expire block',
      'control: comprueba con ai-hub control enroll --check',
    ]);
    expect(result.text).not.toContain(BOT_TOKEN);
  });

  it('without an installed gateway it does not restart and the summary names the command', async () => {
    hermes.gatewayInstalled = false;
    const result = await step(ACCEPT);
    expect(result.code, result.text).toBe(0);
    expect(hermes.calls.some((args) => args[0] === 'gateway' && args[1] === 'restart')).toBe(false);
    expect(result.out.at(-3)).toBe('control: comprueba con ai-hub control enroll --check · inicia el gateway con hermes gateway install');
  });

  it('a failed profile creation stops, names the command, writes no token and keeps the init applied', async () => {
    hermes.fail.add('profile create');
    const result = await step(ACCEPT);
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('falló "hermes profile create hermes-control --no-skills"');
    expect(await filesContaining(hermes.home, BOT_TOKEN)).toEqual([]);
    expect(await filesContaining(h.root, BOT_TOKEN)).toEqual([]);
    expect((await loadManifestContext(h.root)).manifest.control).toBeUndefined();
    await expect(fs.access(path.join(h.root, 'sync.lock.json'))).resolves.toBeUndefined();
  });
});

describe('fase 5 — IDEA.md (4.3)', () => {
  // init-fiabilidad (CO-R1): el paso de control ya no escribe IDEA.md; lo escribe la base junto al seed
  // (backlog-seed › «Init writes IDEA.md next to the seed», probado en idea-input-e2e.test.ts).
  it('the control step alone never writes IDEA.md (CO-R1)', async () => {
    const result = await step(ACCEPT, 'Una fábrica de facturas recurrentes');
    expect(result.code, result.text).toBe(0);
    await expect(fs.access(path.join(h.root, 'IDEA.md'))).rejects.toThrow();
  });

  it('keeps an existing IDEA.md byte-identical and writes nothing without an idea', async () => {
    await fs.writeFile(path.join(h.root, 'IDEA.md'), '# Mía\n');
    await step(ACCEPT, 'otra idea');
    expect(await fs.readFile(path.join(h.root, 'IDEA.md'), 'utf8')).toBe('# Mía\n');
    await fs.rm(path.join(h.root, 'IDEA.md'));
    await step(ACCEPT, null);
    await expect(fs.access(path.join(h.root, 'IDEA.md'))).rejects.toThrow();
  });
});

describe('fase 5 — modo no interactivo explícito (5.1)', () => {
  const connect = ['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-channel', CHANNEL, '--approver', APPROVER, '--discord-token-stdin'];

  async function init(argv: string[], stdin = `${BOT_TOKEN}\n`) {
    const sink = { out: [] as string[], err: [] as string[] };
    const code = await cmdInit(parseArgs(argv), {
      ...stepContext(h, sink),
      controlHost: hermes.host,
      discordFetch: discord.fetch,
      stdin: async () => stdin,
    });
    return { code, text: [...sink.out, ...sink.err].join('\n'), out: sink.out };
  }

  it('connects without questions with the token from standard input', async () => {
    const result = await init(connect);
    expect(result.code, result.text).toBe(0);
    // init-fiabilidad (DEV-08): el resumen de cinco líneas, el advisor pendiente y la línea de instalación van antes de las líneas de estado.
    expect(result.out.slice(-5, -3)).toEqual(['control: comprueba con ai-hub control enroll --check', 'pendiente: advisor (ai-hub advisor enroll)']);
    expect(result.out.at(-2)).toBe('ai-hub-integration: name=control state=completada stage=- action=-');
    expect(result.text).not.toContain(BOT_TOKEN);
    expect(await filesContaining(hermes.home, BOT_TOKEN)).toEqual(['profiles/hermes-control/.env']);
  });

  it('a token as a flag value exits 2 before writing anything', async () => {
    const before = await treeHash(h.root);
    const result = await init(['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-token', 'valor-visible']);
    expect(result.code).toBe(2);
    expect(result.text).toContain('--discord-token-stdin');
    expect(await treeHash(h.root)).toBe(before);
  });

  it('unreachable Discord saves only with --allow-unvalidated', async () => {
    discord.tokenStatus = 'network';
    const refused = await init(connect);
    // init-fiabilidad (P-01): con la base verificada, init sale 0 y la integración queda fallida en la etapa discord.
    expect(refused.code).toBe(0);
    expect(refused.out.at(-2)).toBe('ai-hub-integration: name=control state=fallida stage=discord action=ai-hub init --yes --connect-hermes --advisor-pending --discord-channel <id> --approver <id> --discord-token-stdin');
    expect(refused.text).toContain('--allow-unvalidated');
    expect(await filesContaining(hermes.home, BOT_TOKEN)).toEqual([]);
    const allowed = await init([...connect, '--allow-unvalidated']);
    expect(allowed.code, allowed.text).toBe(0);
    expect(allowed.out.at(-2)).toBe('ai-hub-integration: name=control state=no-verificable stage=discord action=ai-hub control enroll --check');
  });
});

describe('fase 5 — idempotencia y regresión sin Hermes (5.2, 5.3)', () => {
  it('a second run with the same answers creates nothing and leaves the profile env identical', async () => {
    expect((await step(ACCEPT)).code).toBe(0);
    const env = await fs.readFile(profileEnv(), 'utf8');
    hermes.calls.length = 0;
    const again = await step(ACCEPT);
    expect(again.code, again.text).toBe(0);
    expect(hermes.calls.some((args) => args[0] === 'profile' && args[1] === 'create')).toBe(false);
    expect(creating(hermes.calls).filter((args) => args.includes('subscribe') || (args.includes('cron') && args.includes('create')))).toEqual([]);
    expect(await fs.readFile(profileEnv(), 'utf8')).toBe(env);
  });

  it('init --yes without Hermes prints no control line and writes no control configuration', async () => {
    const sink = { out: [] as string[], err: [] as string[] };
    const code = await cmdInit(parseArgs(['--preset-only', '--yes']), { ...stepContext(h, sink), controlHost: noHermesHost(h.root) });
    expect(code).toBe(0);
    expect(sink.out.join('\n')).not.toMatch(/^control:/m);
    expect((await loadManifestContext(h.root)).manifest.control).toBeUndefined();
    await expect(fs.access(path.join(h.root, 'IDEA.md'))).rejects.toThrow();
  });
});

describe('fase 4 — documentación (4.5)', () => {
  it('README and SECURITY describe the control step, the only token the package writes and where', async () => {
    const readme = await fs.readFile(path.resolve(__dirname, '..', 'README.md'), 'utf8');
    const security = await fs.readFile(path.resolve(__dirname, '..', 'SECURITY.md'), 'utf8');
    expect(readme).toContain('### Conectar desde `init`');
    expect(readme).toContain('--discord-token-stdin');
    expect(readme).toContain('solo en el `.env` del perfil de control');
    expect(readme).not.toContain('ni escribe tokens');
    // init-fiabilidad (DEV-07): la política lista las dos credenciales que se escriben; ya no dice «the only credential».
    expect(security).toContain('## Credentials the package writes');
    expect(security).not.toMatch(/the only credential the package writes/i);
    expect(security).toContain('`hermes-control`');
    for (const text of [readme, security]) {
      expect(text).not.toMatch(/telegram/i);
    }
  });
});

describe('idea-input 5.3 — IDEA.md con el mismo fence y la idea en --connect-hermes', () => {
  const markdownIdea = `## Encabezado de la idea\n\n${'`'.repeat(4)}md\nfence de cuatro\n${'`'.repeat(4)}\nfin`;

  function fencedIdea(text: string): string | null {
    const lines = text.split('\n');
    const open = lines.findIndex((line) => /^`{3,}markdown$/.test(line));
    if (open < 0) {
      return null;
    }
    const fence = lines[open].replace('markdown', '');
    const close = lines.findIndex((line, index) => index > open && line === fence);
    return close < 0 ? null : lines.slice(open + 1, close).join('\n');
  }

  // init-fiabilidad (CO-R1 → SEED-01): el fence lo garantiza el escritor de la base, no el paso de control.
  it('la base escribe IDEA.md con un fence más largo que la racha interna', async () => {
    const sink = { out: [] as string[], err: [] as string[] };
    await writeBacklogSeed(stepContext(h, sink), markdownIdea, 'una prueba');
    expect(sink.out).toEqual([]);
    const ideaFile = await fs.readFile(path.join(h.root, 'IDEA.md'), 'utf8');
    expect(ideaFile).toContain('[backlog/seed.md](backlog/seed.md)');
    expect(ideaFile.split('\n').find((line) => /^`{3,}markdown$/.test(line))).toBe(`${'`'.repeat(5)}markdown`);
    expect(fencedIdea(ideaFile)).toBe(markdownIdea);
  });

  it('init --yes --idea-file … --connect-hermes --discord-token-stdin lleva la idea del archivo a IDEA.md y a seed.md', async () => {
    const ideaPath = path.join(h.root, '..', `idea-${path.basename(h.root)}.md`);
    await fs.writeFile(ideaPath, markdownIdea);
    const sink = { out: [] as string[], err: [] as string[] };
    const code = await cmdInit(
      parseArgs([
        '--preset-only',
        '--yes',
        '--idea-file',
        ideaPath,
        '--connect-hermes', '--advisor-pending',
        '--discord-channel',
        CHANNEL,
        '--approver',
        APPROVER,
        '--discord-token-stdin',
      ]),
      { ...stepContext(h, sink), controlHost: hermes.host, discordFetch: discord.fetch, stdin: async () => `${BOT_TOKEN}\n` },
    );
    const text = [...sink.out, ...sink.err].join('\n');
    expect(code, text).toBe(0);
    expect(sink.out.slice(-5, -3)).toEqual(['control: comprueba con ai-hub control enroll --check', 'pendiente: advisor (ai-hub advisor enroll)']);
    expect(sink.out.at(-2)).toBe('ai-hub-integration: name=control state=completada stage=- action=-');
    expect(sink.out).toContain('backlog: seed.md escrito');
    expect(fencedIdea(await fs.readFile(path.join(h.root, 'IDEA.md'), 'utf8'))).toBe(markdownIdea);
    expect(fencedIdea(await fs.readFile(path.join(h.root, 'backlog', 'seed.md'), 'utf8'))).toBe(markdownIdea);
    expect(text).not.toContain(BOT_TOKEN);
    await fs.rm(ideaPath, { force: true });
  });
});

// ── init-fiabilidad 4.1: aislamiento de integraciones y línea de estado (IO-01, IO-02, DEV-08, CO-M1, CO-M3, CO-07) ──

const STATUS = /^ai-hub-integration: name=(\S+) state=(\S+) stage=(\S+) action=(.*)$/;

function assistantPrompts(replies: unknown[]): AssistantPrompts {
  let index = 0;
  const next = (): unknown => (index < replies.length ? replies[index++] : null);
  return {
    intro: () => undefined,
    note: () => undefined,
    multiselect: async () => {
      const reply = next();
      return Array.isArray(reply) ? (reply as string[]) : null;
    },
    select: async () => {
      const reply = next();
      return typeof reply === 'string' ? reply : null;
    },
    text: async () => {
      const reply = next();
      return typeof reply === 'string' ? reply : null;
    },
    confirm: async () => next() === true,
    password: async () => {
      const reply = next();
      return typeof reply === 'string' ? reply : null;
    },
  };
}

/** Asistente completo: destinos, perfil, scripts, activo, idea vacía, confirmar, tracker y control. */
// `preset-only`: estos casos comprueban las líneas de integración y la ausencia de secretos, no el catálogo; con
// `full` cada uno instalaba el catálogo completo (25–32 s en reposo, más de 60 s bajo carga). El camino `full` del
// asistente sigue cubierto en assistant.test.ts.
const ASSISTANT = [['claude'], 'preset-only', ['py', 'sh', 'ps'], 'sh', '', true];

async function assistantInit(tracker: unknown[], control: unknown[]) {
  const sink = { out: [] as string[], err: [] as string[] };
  const ctx = { ...stepContext(h, sink), interactive: true, assistantPrompts: assistantPrompts([...ASSISTANT, ...tracker, ...control]), controlHost: hermes.host, discordFetch: discord.fetch };
  const code = await cmdInit(parseArgs([]), ctx);
  return { code, out: sink.out, err: sink.err, text: [...sink.out, ...sink.err].join('\n') };
}

const CONNECT_FLAGS = ['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-channel', CHANNEL, '--approver', APPROVER, '--discord-token-stdin'];

async function flagsInit(argv: string[], extra: Record<string, unknown> = {}) {
  const sink = { out: [] as string[], err: [] as string[] };
  const code = await cmdInit(parseArgs(argv), { ...stepContext(h, sink), controlHost: hermes.host, discordFetch: discord.fetch, stdin: async () => `${BOT_TOKEN}\n`, ...extra });
  return { code, out: sink.out, err: sink.err, text: [...sink.out, ...sink.err].join('\n') };
}

describe('init-fiabilidad 4.1 — aislamiento y línea de estado', () => {
  it('simulated webhook failure keeps init at 0 (interactive)', async () => {
    hermes.failOn.set('webhook subscribe', { stderr: 'Error: route refused' });
    const result = await assistantInit([''], ACCEPT);
    expect(result.code, result.text).toBe(0);
    expect(result.text).not.toContain('Error inesperado');
    expect(result.out.slice(-2)).toEqual([
      'ai-hub-integration: name=control state=fallida stage=webhook-route action=ai-hub control enroll --yes',
      'ai-hub-integration: name=advisor state=pendiente stage=advisor-token action=ai-hub advisor enroll',
    ]);
    expect(result.err.join('\n')).toContain('control');
  }, 60_000);

  it('simulated webhook failure keeps init at 0 (--yes --connect-hermes) and the status line parses', async () => {
    hermes.failOn.set('webhook subscribe', { stderr: 'Error: route refused' });
    const result = await flagsInit(CONNECT_FLAGS);
    expect(result.code, result.text).toBe(0);
    expect(result.text).not.toContain('Error inesperado');
    const match = STATUS.exec(result.out.at(-2) ?? '');
    expect(match?.slice(1)).toEqual(['control', 'fallida', 'webhook-route', 'ai-hub control enroll --yes']);
  }, 60_000);

  it('unexpected error inside an integration is a state', async () => {
    const exec = hermes.host.exec;
    hermes.host = {
      ...hermes.host,
      exec: async (command, args, options) => {
        if (args.includes('cron') && args.includes('create')) {
          throw new Error('kaboom');
        }
        return exec(command, args, options);
      },
    };
    const result = await flagsInit(CONNECT_FLAGS);
    expect(result.code, result.text).toBe(0);
    expect(result.text).not.toContain('Error inesperado');
    expect(STATUS.exec(result.out.at(-2) ?? '')?.slice(1)).toEqual(['control', 'fallida', 'cron', 'ai-hub control enroll --yes']);
  }, 60_000);

  it('both skipped are no-solicitada', async () => {
    const result = await assistantInit([''], ['']);
    expect(result.code, result.text).toBe(0);
    expect(result.out.slice(-2)).toEqual([
      'ai-hub-integration: name=tracker state=no-solicitada stage=- action=-',
      'ai-hub-integration: name=control state=no-solicitada stage=- action=-',
    ]);
  }, 60_000);

  it('invalid connection args exit 2 before applying', async () => {
    const fresh = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-args-'));
    await fs.writeFile(path.join(fresh, 'package.json'), JSON.stringify({ name: 'demo' }));
    const sink = { out: [] as string[], err: [] as string[] };
    const ctx = { ...stepContext(h, sink), cwd: fresh, root: fresh, controlHost: hermes.host, discordFetch: discord.fetch, stdin: async () => BOT_TOKEN };
    const code = await cmdInit(parseArgs(['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-channel', CHANNEL, '--approver', 'persona', '--discord-token-stdin']), ctx);
    expect(code).toBe(2);
    expect(await fs.readdir(fresh)).toEqual(['package.json']);
    expect(sink.out.join('\n')).not.toContain('ai-hub-integration:');
    expect(hermes.calls).toEqual([]);
    await fs.rm(fresh, { recursive: true, force: true });
  });

  it('base failure prints no status line', async () => {
    await fs.mkdir(path.join(h.root, 'backlog', 'seed.md'), { recursive: true });
    const ideaPath = path.join(h.root, '..', `idea-base-${path.basename(h.root)}.md`);
    await fs.writeFile(ideaPath, 'una idea\n');
    const result = await flagsInit([...CONNECT_FLAGS, '--idea-file', ideaPath]);
    expect(result.code).not.toBe(0);
    expect(result.text).not.toContain('ai-hub-integration:');
    expect(hermes.calls).toEqual([]);
    await fs.rm(ideaPath, { force: true });
  });

  it('without Hermes equals with Hermes skipped (CO-M3)', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-nohermes-'));
    const runs: Array<{ code: number; tree: string; calls: number }> = [];
    for (const [name, host] of [['sin', noHermesHost(base)], ['con', hermes.host]] as const) {
      const dir = path.join(base, name, 'consumer');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
      const before = hermes.calls.length;
      const sink = { out: [] as string[], err: [] as string[] };
      const code = await cmdInit(parseArgs(['--preset-only', '--no-speckit', '--yes']), { ...stepContext(h, sink), cwd: dir, root: dir, controlHost: host });
      const names = (await fs.readdir(dir, { recursive: true })).map((entry) => String(entry).replace(/\\/g, '/')).filter((entry) => !entry.startsWith('.backups')).sort();
      runs.push({ code, tree: names.join('|'), calls: hermes.calls.length - before });
    }
    expect(runs[0].code).toBe(runs[1].code);
    expect(runs[0].tree).toBe(runs[1].tree);
    expect(runs.map((run) => run.calls)).toEqual([0, 0]);
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 60_000);
});

describe('init-fiabilidad 8.5 — identidad antes de escribir la conexión', () => {
  it('a profile created by init gets the managed block and its backup before the profile .env', async () => {
    const stages: string[] = [];
    const result = await flagsInit(CONNECT_FLAGS, {
      onConnectStage: (stage: string) => {
        stages.push(stage);
      },
    });
    expect(result.code, result.text).toBe(0);
    expect(result.out.at(-2)).toBe('ai-hub-integration: name=control state=completada stage=- action=-');
    expect(await fs.readFile(path.join(hermes.home, 'profiles', 'hermes-control', 'SOUL.md'), 'utf8')).toContain('<!-- ai-hub:soul:begin');
    expect(await fs.readFile(path.join(hermes.home, 'profiles', 'hermes-control', 'SOUL.md.pre-ai-hub'), 'utf8')).toBe(DEFAULT_SOUL);
    const identity = stages.indexOf('identity-block');
    expect(stages.indexOf('profile')).toBeLessThan(identity);
    expect(identity).toBeLessThan(stages.indexOf('env'));
    expect(stages.indexOf('env')).toBeLessThan(stages.indexOf('manifest'));
    expect((await loadManifestContext(h.root)).manifest.control).toBeDefined();
  }, 60_000);

  it('an existing unmarked SOUL.md without a terminal stays pending and writes neither .env nor manifest.control', async () => {
    const dir = path.join(hermes.home, 'profiles', 'hermes-control');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SOUL.md'), DEFAULT_SOUL);
    await fs.writeFile(path.join(dir, '.env'), DEFAULT_PROFILE_ENV);
    const result = await flagsInit(CONNECT_FLAGS);
    expect(result.code, result.text).toBe(0);
    expect(result.out.at(-2)).toContain('name=control state=pendiente stage=identity action=aparta');
    expect(result.out.at(-2)).toContain('--discord-token-stdin');
    expect(await fs.readFile(path.join(dir, 'SOUL.md'), 'utf8')).toBe(DEFAULT_SOUL);
    expect(await fs.readFile(path.join(dir, '.env'), 'utf8')).toBe(DEFAULT_PROFILE_ENV);
    expect((await loadManifestContext(h.root)).manifest.control).toBeUndefined();
  }, 60_000);
});

describe('init-fiabilidad 8.9 — resumen solo tras el check', () => {
  it('gateway not running leaves the step pending and prints no success summary', async () => {
    hermes.gatewayRunning = false;
    // webhook-operativo D-A: con el gateway parado se intenta un reinicio; aquí falla y queda pendiente.
    hermes.failOn.set('gateway restart', { stderr: 'unit failed to start' });
    const result = await flagsInit(CONNECT_FLAGS);
    expect(result.code, result.text).toBe(0);
    expect(result.out.at(-2)).toBe('ai-hub-integration: name=control state=pendiente stage=gateway action=hermes gateway restart');
    expect(result.text).toContain('[FAIL] gateway');
    expect(result.out.join('\n')).not.toContain('control: perfil hermes-control');
    expect(result.text).not.toContain('state=completada');
  }, 60_000);

  it('completeness passing still prints the five-line summary and completada', async () => {
    const result = await flagsInit(CONNECT_FLAGS);
    expect(result.code, result.text).toBe(0);
    expect(result.out.slice(-5, -3)).toEqual(['control: comprueba con ai-hub control enroll --check', 'pendiente: advisor (ai-hub advisor enroll)']);
    expect(result.out.at(-2)).toBe('ai-hub-integration: name=control state=completada stage=- action=-');
  }, 60_000);

  it('a completed control step declares manifest.control and leaves sync --check-lock at 0, and a second run changes no byte', async () => {
    const result = await flagsInit(CONNECT_FLAGS);
    expect(result.code, result.text).toBe(0);
    expect(result.out.at(-2)).toBe('ai-hub-integration: name=control state=completada stage=- action=-');
    expect((await loadManifestContext(h.root)).manifest.control).toMatchObject({ approvers: [APPROVER], channelId: CHANNEL });
    const lock = await h.cli(['sync', '--check-lock']);
    expect(lock.code, `${lock.out}\n${lock.err}`).toBe(0);
    const doctor = await h.cli(['doctor']);
    expect(doctor.out).toMatch(/\[OK\]\s+lock:/);
    const before = [await fs.readFile(path.join(h.root, 'manifest.yaml')), await fs.readFile(path.join(h.root, 'sync.lock.json'))];
    const mark = hermes.calls.length;
    const again = await flagsInit(CONNECT_FLAGS);
    expect(again.code, again.text).toBe(0);
    expect(await fs.readFile(path.join(h.root, 'manifest.yaml'))).toEqual(before[0]);
    expect(await fs.readFile(path.join(h.root, 'sync.lock.json'))).toEqual(before[1]);
    expect((await h.cli(['sync', '--check-lock'])).code).toBe(0);
    // fabrica-verificable 5.1 (D9): la segunda ejecución no re-enrola ni reinicia; ningún comando que cambie estado.
    const second = hermes.calls.slice(mark);
    expect(again.out.at(-2)).toBe('ai-hub-integration: name=control state=completada stage=- action=-');
    expect(creating(second)).toEqual([]);
    for (const word of ['subscribe', 'restart']) {
      expect(second.some((args) => args.includes(word))).toBe(false);
    }
    expect(second.some((args) => args.includes('create'))).toBe(false);
  }, 180_000);

  it('a second run with a different token and confirmed reconfiguration changes the profile .env and restarts exactly once', async () => {
    expect((await flagsInit(CONNECT_FLAGS)).code).toBe(0);
    const envBefore = await fs.readFile(profileEnv(), 'utf8');
    const mark = hermes.calls.length;
    const again = await flagsInit([...CONNECT_FLAGS, '--reconfigure-hermes'], { stdin: async () => `${OTHER_TOKEN}\n` });
    expect(again.code, again.text).toBe(0);
    expect(await fs.readFile(profileEnv(), 'utf8')).not.toBe(envBefore);
    expect(hermes.calls.slice(mark).filter((args) => args.includes('restart'))).toHaveLength(1);
    expect(again.text).not.toContain(OTHER_TOKEN);
  }, 180_000);

  it('if the lock cannot be re-sealed the step fails closed at manifest, says so, keeps the written block and runs no enrolment', async () => {
    const result = await flagsInit(CONNECT_FLAGS, {
      onConnectStage: async (done: string) => {
        if (done === 'env') {
          // Una fuente del lock desaparece justo antes de escribir manifest.control: el re-sellado no puede completarse.
          await fs.rm(path.join(h.root, '.ai-hub', 'agents'), { recursive: true, force: true });
        }
      },
    });
    expect(result.code, result.text).toBe(0);
    expect(STATUS.exec(result.out.at(-2) ?? '')?.slice(1)).toEqual(['control', 'fallida', 'manifest', 'ai-hub sync']);
    expect(result.text).toContain('sync.lock.json');
    expect(result.text).toContain('manifest.control quedó escrito');
    expect(result.text).not.toContain('Error inesperado');
    expect(result.text).not.toContain(BOT_TOKEN);
    expect((await loadManifestContext(h.root)).manifest.control).toMatchObject({ channelId: CHANNEL });
    expect(hermes.calls.some((args) => args.includes('subscribe') || args.includes('cron'))).toBe(false);
  }, 120_000);
});

describe('init-fiabilidad 1.3 / 8.5–8.6 — interrupción en cada etapa', () => {
  it.each(['profile', 'identity-before-backup', 'identity-backup', 'identity-block', 'env', 'manifest'])(
    'an interruption after %s leaves the tree as persisted and reports a state',
    async (stage) => {
      const result = await flagsInit(CONNECT_FLAGS, {
        onConnectStage: (done: string) => {
          if (done === stage) {
            throw new SimulatedCrash(done);
          }
        },
      });
      expect(result.code, result.text).toBe(0);
      expect(result.text).not.toContain('Error inesperado');
      expect(STATUS.exec(result.out.at(-2) ?? '')).not.toBeNull();
      const dir = path.join(hermes.home, 'profiles', 'hermes-control');
      const soul = await fs.readFile(path.join(dir, 'SOUL.md'), 'utf8');
      const env = await fs.readFile(path.join(dir, '.env'), 'utf8').catch(() => '');
      const manifest = (await loadManifestContext(h.root)).manifest;
      if (stage === 'profile' || stage === 'identity-before-backup') {
        expect(soul).toBe(DEFAULT_SOUL);
        await expect(fs.access(path.join(dir, 'SOUL.md.pre-ai-hub'))).rejects.toThrow();
      }
      if (stage === 'identity-backup') {
        expect(soul).toBe(DEFAULT_SOUL);
        expect(await fs.readFile(path.join(dir, 'SOUL.md.pre-ai-hub'), 'utf8')).toBe(DEFAULT_SOUL);
      }
      if (stage === 'identity-block') {
        expect(soul).toContain('<!-- ai-hub:soul:begin');
        expect(await fs.readFile(path.join(dir, 'SOUL.md.pre-ai-hub'), 'utf8')).toBe(DEFAULT_SOUL);
      }
      if (stage === 'profile' || stage === 'identity-before-backup' || stage === 'identity-backup' || stage === 'identity-block') {
        expect(env).not.toContain('DISCORD_BOT_TOKEN');
        expect(manifest.control).toBeUndefined();
      }
      if (stage === 'env') {
        expect(env).toContain(`DISCORD_BOT_TOKEN=${BOT_TOKEN}`);
        expect(manifest.control).toBeUndefined();
      }
      if (stage === 'manifest') {
        expect(env).toContain(`DISCORD_BOT_TOKEN=${BOT_TOKEN}`);
        expect(manifest.control).toBeDefined();
      }
    },
    60_000,
  );
});

describe('init-fiabilidad 8.7 — adopción interactiva', () => {
  async function existingUnmarked(): Promise<string> {
    const dir = path.join(hermes.home, 'profiles', 'hermes-control');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SOUL.md'), DEFAULT_SOUL);
    await fs.writeFile(path.join(dir, '.env'), DEFAULT_PROFILE_ENV);
    return dir;
  }

  it('adoption accepted names the file and backs it up', async () => {
    const dir = await existingUnmarked();
    const result = await step([...ACCEPT, true]);
    expect(result.code, result.text).toBe(0);
    expect(result.asked.some((call) => call.startsWith('confirm:') && call.includes(path.join(dir, 'SOUL.md')) && call.includes('SOUL.md.pre-ai-hub'))).toBe(true);
    expect(await fs.readFile(path.join(dir, 'SOUL.md'), 'utf8')).toContain('<!-- ai-hub:soul:begin');
    expect(await fs.readFile(path.join(dir, 'SOUL.md.pre-ai-hub'), 'utf8')).toBe(DEFAULT_SOUL);
  }, 60_000);

  it('adoption declined leaves SOUL.md byte-identical and the identity pending', async () => {
    const dir = await existingUnmarked();
    const result = await step([...ACCEPT, false]);
    expect(result.code).toBe(1);
    expect(await fs.readFile(path.join(dir, 'SOUL.md'), 'utf8')).toBe(DEFAULT_SOUL);
    await expect(fs.access(path.join(dir, 'SOUL.md.pre-ai-hub'))).rejects.toThrow();
    expect((await loadManifestContext(h.root)).manifest.control).toBeUndefined();
    expect(result.err.join('\n')).toContain('identidad quedó pendiente');
  }, 60_000);

  it('enroll never prompts and reports an unmarked existing identity as pending', async () => {
    const dir = await existingUnmarked();
    await fs.writeFile(path.join(dir, '.env'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
    await fs.appendFile(
      path.join(h.root, 'manifest.yaml'),
      `control:\n  approvers:\n    - "${APPROVER}"\n  ttlHours: 24\n  expire: block\n`,
    );
    const outcome = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect(outcome.code, outcome.lines.join('\n')).toBe(1);
    expect(outcome.pending, outcome.lines.join('\n')).toBe(true);
    expect(outcome.stage).toBe('identity');
    expect(outcome.action).toContain('aparta');
    expect(outcome.action).toContain('ai-hub control enroll --yes');
    expect(await fs.readFile(path.join(dir, 'SOUL.md'), 'utf8')).toBe(DEFAULT_SOUL);
  }, 60_000);
});

describe('init-fiabilidad 4.5 — flags de conexión validados antes del apply (CO-07)', () => {
  it('invalid approver exits 2 before applying, the tree byte-identical', async () => {
    const before = await treeHash(h.root);
    const result = await flagsInit(['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-channel', CHANNEL, '--approver', 'persona', '--discord-token-stdin']);
    expect(result.code).toBe(2);
    expect(result.err.join('\n')).toContain('Uso: ai-hub init --yes --connect-hermes');
    expect(await treeHash(h.root)).toBe(before);
    expect(hermes.calls).toEqual([]);
  });

  it('missing --discord-token-stdin, bad TTL and unknown expiry exit 2 before applying', async () => {
    const before = await treeHash(h.root);
    for (const argv of [
      ['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-channel', CHANNEL, '--approver', APPROVER],
      ['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-channel', CHANNEL, '--approver', APPROVER, '--discord-token-stdin', '--ttl-hours', '0'],
      ['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-channel', CHANNEL, '--approver', APPROVER, '--discord-token-stdin', '--expire', 'never'],
    ]) {
      expect((await flagsInit(argv)).code).toBe(2);
    }
    expect(await treeHash(h.root)).toBe(before);
  });

  it('token flag before applying (existing guard, still byte-identical)', async () => {
    const before = await treeHash(h.root);
    const result = await flagsInit(['--preset-only', '--yes', '--connect-hermes', '--advisor-pending', '--discord-token', 'abc']);
    expect(result.code).toBe(2);
    expect(result.text).toContain('--discord-token-stdin');
    expect(await treeHash(h.root)).toBe(before);
  });
});

describe('init-fiabilidad 4.7 — sin secretos en el resumen (IO-03)', () => {
  it('no sentinel in status output: tracker and control tokens never reach the summary, warnings or status lines', async () => {
    const TRACKER_SENTINEL = 'AIHUB_TRACKER_SENTINEL_4c7d';
    await fs.rm(path.join(h.root, '.ai-hub', '.env'), { force: true });
    hermes.failOn.set('webhook subscribe', { stderr: `Error: route refused for ${BOT_TOKEN}` });
    // tracker-project-path 5.2: tras el token llega la pregunta del proyecto (y la oferta de verificación).
    const result = await assistantInit(['s', 'https://gitlab.example.invalid', TRACKER_SENTINEL, 'grp/demo', ''], ACCEPT);
    expect(result.code, result.text).toBe(0);
    expect(result.out.slice(-3)).toEqual([
      'ai-hub-integration: name=tracker state=completada stage=- action=-',
      'ai-hub-integration: name=control state=fallida stage=webhook-route action=ai-hub control enroll --yes',
      'ai-hub-integration: name=advisor state=pendiente stage=advisor-token action=ai-hub advisor enroll',
    ]);
    expect(result.text).not.toContain(TRACKER_SENTINEL);
    expect(result.text).not.toContain(BOT_TOKEN);
  }, 60_000);
});

describe('init-fiabilidad 4.8 — acción según lo persistido (HC-12, HC-13)', () => {
  const enroll = (mode: 'yes' | 'check') => runEnroll(h.root, { mode, host: hermes.host });

  it('failure before manifest.control announces the retake (R4: interrupted after the profile .env)', async () => {
    // 1. Estado exacto de R4: la conexión se interrumpe tras escribir el .env del perfil (nada se completa a mano).
    const crashed = await flagsInit(CONNECT_FLAGS, {
      onConnectStage: (done: string) => {
        if (done === 'env') {
          throw new SimulatedCrash('env');
        }
      },
    });
    expect(crashed.code).toBe(0);
    expect(STATUS.exec(crashed.out.at(-2) ?? '')?.slice(1)).toEqual(['control', 'fallida', 'manifest', RETAKE_ACTION]);
    expect(crashed.err.join('\n')).toContain('aporta de nuevo: token');
    const env = await fs.readFile(profileEnv(), 'utf8');
    expect(parseDotenv(env).DISCORD_BOT_TOKEN).toBe(BOT_TOKEN);
    expect((await loadManifestContext(h.root)).manifest.control).toBeUndefined();
    // 2. enroll --yes no puede retomarla: sale 1, anuncia la misma acción y no escribe nada.
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    const refused = await enroll('yes');
    expect(refused.code).toBe(1);
    expect(refused.lines.join('\n')).toContain('falta manifest.control');
    expect(refused.lines.join('\n')).toContain(RETAKE_ACTION);
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
    // 3. La acción anunciada, con el mismo token por stdin: la línea del token no cambia y manifest.control se escribe.
    const tokenLine = env.split('\n').find((line) => line.startsWith('DISCORD_BOT_TOKEN='));
    const retaken = await flagsInit(CONNECT_FLAGS);
    expect(retaken.code, retaken.text).toBe(0);
    expect(retaken.out.at(-2)).toBe('ai-hub-integration: name=control state=completada stage=- action=-');
    expect((await fs.readFile(profileEnv(), 'utf8')).split('\n').find((line) => line.startsWith('DISCORD_BOT_TOKEN='))).toBe(tokenLine);
    expect((await loadManifestContext(h.root)).manifest.control).toBeDefined();
  }, 120_000);

  it('enroll without manifest.control exits 1 with the action (yes and check), never as an unexpected error', async () => {
    for (const mode of ['yes', 'check'] as const) {
      hermes.calls.length = 0;
      const outcome = await enroll(mode);
      expect(outcome.code).toBe(1);
      expect(outcome.lines.join('\n')).toContain('la conexión del plano de control no está guardada');
      expect(outcome.lines.join('\n')).toContain(RETAKE_ACTION);
      expect(creating(hermes.calls)).toEqual([]);
    }
  });

  it('route failure announces enroll --yes (R5): the cron already exists, so after removing the fault only the route is created', async () => {
    hermes.failOn.set('webhook subscribe', { stderr: 'Error: route refused' });
    const failed = await flagsInit(CONNECT_FLAGS);
    expect(failed.code).toBe(0);
    expect(STATUS.exec(failed.out.at(-2) ?? '')?.slice(1)).toEqual(['control', 'fallida', 'webhook-route', 'ai-hub control enroll --yes']);
    hermes.failOn.delete('webhook subscribe');
    hermes.calls.length = 0;
    const resumed = await enroll('yes');
    expect(resumed.code, resumed.lines.join('\n')).toBe(0);
    expect(creating(hermes.calls).map((args) => (args[0] === '-p' ? args.slice(2, 4) : args.slice(0, 2)).join(' '))).toEqual(['webhook subscribe', 'gateway restart']);
    hermes.calls.length = 0;
    expect((await enroll('yes')).code).toBe(0);
    expect(creating(hermes.calls)).toEqual([]);
  }, 120_000);
});

/** El bloque platforms.webhook ya presente en el config.yaml del dueño `default` (aplicado por la persona, D-65). */
async function seedOwnerBlock(): Promise<void> {
  const owner = path.join(hermes.home, 'config.yaml');
  const current = await fs.readFile(owner, 'utf8').catch(() => '');
  await fs.mkdir(path.dirname(owner), { recursive: true });
  await fs.writeFile(owner, `${current}platforms:\n  webhook:\n    enabled: true\n    extra:\n      port: 8644\n`);
}

describe('D-65 (R-119, 4.89) — dueño compartido sin bloque aplicado', () => {
  it('init --yes --connect-hermes sale 1 (degradada), deja el config.yaml del dueño intacto y prepara la propuesta', async () => {
    hermes.topology = 'multiplex';
    const owner = path.join(hermes.home, 'config.yaml');
    const before = await fs.readFile(owner, 'utf8').catch(() => null);
    const result = await flagsInit(CONNECT_FLAGS);
    expect(result.code, result.text).toBe(1);
    expect(STATUS.exec(result.out.find((line) => line.startsWith('ai-hub-integration: name=control')) ?? '')?.slice(1, 4)).toEqual(['control', 'pendiente', 'webhook-platform']);
    expect(result.text).toContain('instalación degradada');
    expect(await fs.readFile(owner, 'utf8').catch(() => null)).toBe(before);
    expect((await listProposals(h.root)).map((item) => item.capability)).toContain('hermes-webhook');
    expect(result.text).not.toContain(BOT_TOKEN);
  }, 120_000);
});

describe('fabrica-verificable 2.2 — un arranque lento no es un fallo y el resumen dice lo verificado', () => {
  it('a listener that refuses through the cap ends pendiente, with no [FAIL] and nothing existing listed as missing', async () => {
    hermes.topology = 'multiplex';
    const real = hermes.host.probeWebhook!;
    let slow = true;
    hermes.host.probeWebhook = async (port) => (slow ? 'refused' : real(port));
    // D-65: el bloque del dueño compartido ya lo aplicó la persona (la prueba mide el arranque lento, no la escritura).
    await seedOwnerBlock();
    const result = await flagsInit([...CONNECT_FLAGS, '--webhook-owner', 'default']);
    expect(result.code, result.text).toBe(0);
    expect(STATUS.exec(result.out.at(-2) ?? '')?.slice(1)).toEqual(['control', 'pendiente', 'webhook-platform', 'ai-hub control enroll --check --wait']);
    expect(result.text).toContain('[PENDIENTE] webhook: el gateway sigue arrancando');
    expect(result.text).toContain('AI_HUB_WEBHOOK_WAIT_SECONDS');
    expect(result.text).not.toContain('[FAIL]');
    const note = result.err.find((line) => line.startsWith('aviso: control:')) ?? '';
    expect(note).toContain('sin verificar: webhook escuchando');
    expect(note).toMatch(/listo: .*plataforma webhook \(declarada\).*ruta/);
    expect(note).not.toMatch(/falta: .*(plataforma webhook|ruta)/);
    expect(result.text).not.toContain(BOT_TOKEN);
    // El mismo árbol, cuando el listener ya responde: el check con espera sale 0 sin escribir nada.
    slow = false;
    hermes.calls.length = 0;
    const check = await runEnroll(h.root, { mode: 'check', host: hermes.host, wait: true });
    expect(check.code, check.lines.join('\n')).toBe(0);
    expect(creating(hermes.calls)).toEqual([]);
  }, 120_000);

  it('if the listener answers when the step re-verifies, the step goes on to its completeness check and completes', async () => {
    hermes.topology = 'multiplex';
    const real = hermes.host.probeWebhook!;
    let probes = 0;
    // Rechaza durante la espera del enrolamiento (antes y después del reinicio) y responde en la re-verificación.
    hermes.host.probeWebhook = async (port) => {
      probes += 1;
      return probes <= 2 ? 'refused' : real(port);
    };
    // D-65: el bloque del dueño compartido ya lo aplicó la persona (la prueba mide el arranque lento, no la escritura).
    await seedOwnerBlock();
    const result = await flagsInit([...CONNECT_FLAGS, '--webhook-owner', 'default']);
    expect(result.code, result.text).toBe(0);
    expect(result.out.at(-2)).toBe('ai-hub-integration: name=control state=completada stage=- action=-');
  }, 120_000);

  it('a route that really is absent is listed as missing', async () => {
    hermes.failOn.set('webhook subscribe', { stderr: 'Error: route refused' });
    const result = await flagsInit(CONNECT_FLAGS);
    const note = result.err.find((line) => line.startsWith('aviso: control:')) ?? '';
    expect(STATUS.exec(result.out.at(-2) ?? '')?.slice(1, 4)).toEqual(['control', 'fallida', 'webhook-route']);
    expect(note).toMatch(/falta: .*ruta/);
    expect(note).toContain('ai-hub control enroll --yes');
  }, 120_000);
});

describe('fabrica-verificable 3.5 — una muerte a mitad de la escritura no corrompe el manifiesto', () => {
  it('a simulated death while the control block is written leaves manifest.yaml byte-identical and loadable', async () => {
    const file = path.join(h.root, 'manifest.yaml');
    const before = await fs.readFile(file);
    // El fallo se arma al escribir el .env del perfil: la siguiente escritura del manifiesto es la del bloque control.
    let armed = false;
    const original = fs.writeFile.bind(fs);
    const spy = vi.spyOn(fs, 'writeFile').mockImplementation(async (target, data, options) => {
      if (armed && typeof target === 'string' && path.basename(target).startsWith('manifest.yaml')) {
        await original(target, String(data).slice(0, Math.floor(String(data).length / 2)), options as never);
        throw new Error('simulated kill mid-write');
      }
      return original(target as never, data as never, options as never);
    });
    const result = await flagsInit(CONNECT_FLAGS, {
      onConnectStage: (done: string) => {
        armed = armed || done === 'env';
      },
    });
    spy.mockRestore();
    expect(result.code, result.text).toBe(0);
    expect(STATUS.exec(result.out.at(-2) ?? '')?.slice(1, 4)).toEqual(['control', 'fallida', 'manifest']);
    expect(await fs.readFile(file)).toEqual(before);
    expect((await loadManifestContext(h.root)).manifest.control).toBeUndefined();
    expect((await fs.readdir(h.root)).filter((name) => name.startsWith('manifest.yaml'))).toEqual(['manifest.yaml']);
    expect(result.text).not.toContain(BOT_TOKEN);
    expect(hermes.calls.some((args) => args.includes('subscribe') || args.includes('cron'))).toBe(false);
  }, 120_000);
});

describe('fabrica-verificable 4.2 — el paso de control no pisa ediciones locales', () => {
  it('a target edited by hand before the control step is byte-identical after it, and the lock is sealed', async () => {
    // Instalación con el lock al día (el consumidor del arnés añade `tracker` a mano después de `init`).
    await runSync(h.root, { check: false });
    const lock = JSON.parse(await fs.readFile(path.join(h.root, 'sync.lock.json'), 'utf8')) as { files: Record<string, { region?: string }> };
    const rel = Object.keys(lock.files).find((name) => lock.files[name].region === undefined && name.endsWith('.md'));
    expect(rel).toBeDefined();
    const target = path.join(h.root, rel!);
    const edited = `${await fs.readFile(target, 'utf8')}\nEDICION-LOCAL-DEL-OPERADOR\n`;
    await fs.writeFile(target, edited);
    // El paso de control a solas (sin el apply de `init`, que re-renderiza por contrato como `ai-hub sync`).
    const result = await step(ACCEPT);
    expect(result.code, result.text).toBe(0);
    expect((await loadManifestContext(h.root)).manifest.control).toBeDefined();
    expect((await h.cli(['sync', '--check-lock'])).code).toBe(0);
    expect(await fs.readFile(target, 'utf8')).toBe(edited);
  }, 180_000);
});

describe('named-hermes-profiles 7.1/7.2 — dos proyectos en un perfil', () => {
  const CHANNEL_B = '111122223333444455';
  const APPROVER_B = '555566667777888899';

  /** Lo que un proyecto deja en el perfil: su script, el de la ruta y su skill, con sus bytes. */
  async function footprint(root: string): Promise<Record<string, string | null>> {
    const manifest = (await loadManifestContext(root)).manifest;
    const profile = profiles(manifest).control;
    const names = projectHostNames(profile, manifest.project.id, manifest.control?.pollJob);
    const dir = path.join(hermes.home, 'profiles', profile);
    const read = (file: string) => fs.readFile(file, 'utf8').catch(() => null);
    return {
      job: hermes.crons.has(names.job) ? names.job : null,
      route: hermes.routes.has(names.route) ? names.route : null,
      script: await read(path.join(dir, 'scripts', names.script)),
      routeScript: await read(path.join(dir, 'scripts', names.routeScript)),
      skill: await read(path.join(dir, 'skills', names.skill, 'SKILL.md')),
    };
  }

  it('B reutiliza gato y su bot, añade solo lo suyo y deja A idéntico; retirar A deja B idéntico', async () => {
    hermes.standaloneOwner = 'gato';
    const a = await step(['s', 'gato', 'pepito', BOT_TOKEN, '', CHANNEL, APPROVER, '', '']);
    expect(a.code, a.text).toBe(0);
    const footA = await footprint(h.root);
    expect(Object.values(footA).every((value) => value !== null)).toBe(true);

    // Proyecto B: otra raíz con otro id, sobre el mismo host de Hermes.
    const b = await harness({ dirName: 'beta' });
    try {
      await fs.cp(template.root, b.root, { recursive: true });
      const file = path.join(b.root, 'manifest.yaml');
      const manifestText = await fs.readFile(file, 'utf8');
      const renamed = manifestText.replace(/^(\s+id:\s*)ai-control-consumer\s*$/m, '$1beta');
      expect(renamed).not.toBe(manifestText);
      await fs.writeFile(file, renamed);
      discord.channels[CHANNEL_B] = 'control-beta';
      hermes.calls = [];
      const sink = { out: [] as string[], err: [] as string[] };
      const script = scripted(['s', 'gato', 'pepito', BOT_TOKEN, '', CHANNEL_B, APPROVER_B, '', '']);
      const codeB = await offerControlStep(script.prompts, stepContext(b, sink, { controlHost: hermes.host, discordFetch: discord.fetch }), null);
      expect(codeB, [...sink.out, ...sink.err, ...script.notes].join('\n')).toBe(0);
      // El paso cierra con su resumen completo y el advisor pendiente (la línea de integración la añade init).
      expect(sink.out.at(-3)).toBe('control: comprueba con ai-hub control enroll --check');

      // Ni un segundo perfil ni otro token: el .env de gato une canales y aprobadores y conserva el canal principal.
      expect(creating(hermes.calls).map((args) => args.join(' ')).filter((call) => call.startsWith('profile create'))).toEqual([]);
      const env = parseDotenv(await fs.readFile(path.join(hermes.home, 'profiles', 'gato', '.env'), 'utf8'));
      expect(env.DISCORD_BOT_TOKEN).toBe(BOT_TOKEN);
      expect(env.DISCORD_HOME_CHANNEL).toBe(CHANNEL);
      expect(env.DISCORD_ALLOWED_CHANNELS?.split(',')).toEqual([CHANNEL, CHANNEL_B]);
      expect(env.DISCORD_ALLOWED_USERS?.split(',')).toEqual([APPROVER, APPROVER_B]);

      const footB = await footprint(b.root);
      expect(Object.values(footB).every((value) => value !== null)).toBe(true);
      expect(await footprint(h.root)).toEqual(footA);
      for (const key of Object.keys(footA)) {
        expect(footB[key]).not.toBe(footA[key]);
      }
      expect(footB.skill).toContain(CHANNEL_B);
      expect(footA.skill).toContain(CHANNEL);

      // Una segunda corrida idéntica de B no crea nada.
      hermes.calls = [];
      const again = await runEnroll(b.root, { mode: 'yes', host: hermes.host });
      expect(again.code, again.lines.join('\n')).toBe(0);
      expect(creating(hermes.calls)).toEqual([]);
      expect(await footprint(b.root)).toEqual(footB);
      for (const root of [h.root, b.root]) {
        const check = await runEnroll(root, { mode: 'check', host: hermes.host });
        expect(check.code, check.lines.join('\n')).toBe(0);
      }

      // 7.2: retirar A sobre el perfil compartido deja B byte a byte.
      const retired = await runUnenroll(h.root, { mode: 'yes', host: hermes.host });
      expect(retired.code, retired.lines.join('\n')).toBe(0);
      expect(await footprint(h.root)).toEqual({ job: null, route: null, script: null, routeScript: null, skill: null });
      expect(await footprint(b.root)).toEqual(footB);
      expect(retired.lines.join('\n')).not.toContain(BOT_TOKEN);
    } finally {
      await b.dispose();
    }
  }, 180_000);
});

describe('named-hermes-profiles 8.2 — el advisor como integración propia', () => {
  const BAD_TOKEN = 'AIHUB_ADVISOR_REJECTED_SENTINEL_9c1e';
  const advisorDir = (name: string) => path.join(hermes.home, 'profiles', name);

  async function full(replies: Array<string | boolean | null | string[]>) {
    const sink = { out: [] as string[], err: [] as string[] };
    const script = scripted(replies);
    const result = await runControlStep(script.prompts, stepContext(h, sink, { controlHost: hermes.host, discordFetch: discord.fetch }), null);
    return { ...result, out: sink.out, err: sink.err, notes: script.notes, asked: script.asked, text: [...sink.out, ...sink.err, ...script.notes].join('\n') };
  }

  it('éxito conjunto: pepito con identidad, skill y .env propios; manifest.advisor.profile; gato sin nada del advisor', async () => {
    hermes.standaloneOwner = 'gato';
    const result = await full(['s', 'gato', 'pepito', BOT_TOKEN, OTHER_TOKEN, [], CHANNEL, APPROVER, '', '']);
    expect(result.code, result.text).toBe(0);
    expect(result.report?.state).toBe('completada');
    expect(result.advisor).toEqual({ name: 'advisor', state: 'completada', stage: null, action: null });
    expect(creating(hermes.calls).map((args) => args.join(' '))).toContain('profile create pepito --no-skills');
    expect(await fs.readFile(path.join(advisorDir('pepito'), 'SOUL.md'), 'utf8')).toContain('perfil advisor de AI-Hub');
    await expect(fs.access(path.join(advisorDir('pepito'), 'skills', 'ai-hub-advisor', 'SKILL.md'))).resolves.toBeUndefined();
    const env = parseDotenv(await fs.readFile(path.join(advisorDir('pepito'), '.env'), 'utf8'));
    expect(env).toMatchObject({ DISCORD_BOT_TOKEN: OTHER_TOKEN, DISCORD_ALLOWED_USERS: APPROVER, DISCORD_ALLOWED_CHANNELS: CHANNEL });
    expect((await loadManifestContext(h.root)).manifest.advisor).toEqual({ profile: 'pepito', channelId: CHANNEL });
    expect(await filesContaining(advisorDir('gato'), OTHER_TOKEN)).toEqual([]);
    expect(result.out).toContain('advisor: pepito (inscrito, inerte hasta verificar el aislamiento)');
    expect(result.text).not.toContain(OTHER_TOKEN);
    expect(result.text).not.toContain(BOT_TOKEN);
  });

  it('token saltado: pendiente sin perfil ni archivo del advisor, y el control completo', async () => {
    const result = await full(ACCEPT);
    expect(result.report?.state).toBe('completada');
    expect(result.advisor).toEqual({ name: 'advisor', state: 'pendiente', stage: 'advisor-token', action: 'ai-hub advisor enroll' });
    await expect(fs.access(advisorDir('hermes-advisor'))).rejects.toThrow();
    expect(creating(hermes.calls).map((args) => args.join(' ')).filter((call) => call.includes('hermes-advisor'))).toEqual([]);
    expect((await loadManifestContext(h.root)).manifest.advisor).toBeUndefined();
  });

  it('un 401 se niega, nunca se guarda ni se imprime, y vacío deja el advisor pendiente', async () => {
    const result = await full(['s', '', '', BOT_TOKEN, BAD_TOKEN, '', CHANNEL, APPROVER, '', '']);
    expect(result.advisor?.state).toBe('pendiente');
    expect(result.asked.filter((call) => call.includes(advisorTokenQuestion('hermes-advisor')))).toHaveLength(2);
    await expect(fs.access(advisorDir('hermes-advisor'))).rejects.toThrow();
    expect(result.text).not.toContain(BAD_TOKEN);
    expect(await filesContaining(hermes.home, BAD_TOKEN)).toEqual([]);
    expect(await filesContaining(h.root, BAD_TOKEN)).toEqual([]);
  });

  it('el token del control se niega nombrando el perfil de control y se vuelve a preguntar', async () => {
    const result = await full(['s', '', '', BOT_TOKEN, BOT_TOKEN, '', CHANNEL, APPROVER, '', '']);
    expect(result.notes.join('\n')).toContain('Ese token es el bot del perfil de control "hermes-control"');
    expect(result.asked.filter((call) => call.includes(advisorTokenQuestion('hermes-advisor')))).toHaveLength(2);
    expect(result.advisor?.state).toBe('pendiente');
    await expect(fs.access(advisorDir('hermes-advisor'))).rejects.toThrow();
  });

  it('un fallo al crear el perfil del advisor: control completada, advisor fallida, control intacto', async () => {
    hermes.failCreate.add('hermes-advisor');
    const result = await assistantInit([''], ['s', '', '', BOT_TOKEN, OTHER_TOKEN, [], CHANNEL, APPROVER, '', '']);
    expect(result.code, result.text).toBe(0);
    expect(result.out).toContain('ai-hub-integration: name=control state=completada stage=- action=-');
    expect(result.out.at(-1)).toBe('ai-hub-integration: name=advisor state=fallida stage=advisor-profile action=ai-hub advisor enroll');
    await expect(fs.access(advisorDir('hermes-advisor'))).rejects.toThrow();
    expect(await filesContaining(hermes.home, OTHER_TOKEN)).toEqual([]);
    const check = await runEnroll(h.root, { mode: 'check', host: hermes.host });
    expect(check.code, check.lines.join('\n')).toBe(0);
  }, 60_000);
});

describe('named-hermes-profiles 8.3 — flags de perfiles y --advisor-pending', () => {
  const BASE = ['--preset-only', '--yes', '--connect-hermes', '--discord-channel', CHANNEL, '--approver', APPROVER, '--discord-token-stdin'];

  it('un valor inválido sale 2 nombrando la palabra reservada y no cambia nada', async () => {
    const before = [await treeHash(h.root), await treeHash(hermes.home).catch(() => 'sin hogar')];
    const result = await flagsInit([...BASE, '--advisor-pending', '--control-profile', 'default']);
    expect(result.code).toBe(2);
    expect(result.err.join('\n')).toContain('"default" está reservado');
    expect([await treeHash(h.root), await treeHash(hermes.home).catch(() => 'sin hogar')]).toEqual(before);
    expect(hermes.calls.filter((args) => args[0] !== '--version')).toEqual([]);
  });

  it('sin --advisor-pending sale 2 con las dos opciones y no escribe nada', async () => {
    const before = await treeHash(h.root);
    const result = await flagsInit(BASE);
    expect(result.code).toBe(2);
    expect(result.err.join('\n')).toContain(ADVISOR_DECISION);
    expect(ADVISOR_DECISION).toContain('--advisor-pending');
    expect(ADVISOR_DECISION).toContain('ai-hub init en una terminal');
    expect(await treeHash(h.root)).toBe(before);
    expect(creating(hermes.calls)).toEqual([]);
  });

  it('solo --control-profile gato: control gato, advisor pendiente con su nombre de siempre y la línea de estado', async () => {
    hermes.standaloneOwner = 'gato';
    const result = await flagsInit([...BASE, '--advisor-pending', '--control-profile', 'gato']);
    expect(result.code, result.text).toBe(0);
    expect(result.out.slice(-2)).toEqual([
      'ai-hub-integration: name=control state=completada stage=- action=-',
      'ai-hub-integration: name=advisor state=pendiente stage=advisor-token action=ai-hub advisor enroll',
    ]);
    expect(result.out).toContain('pendiente: advisor (ai-hub advisor enroll)');
    const manifest = (await loadManifestContext(h.root)).manifest;
    expect(manifest.control?.profile).toBe('gato');
    expect(manifest.advisor).toBeUndefined();
    expect(creating(hermes.calls).map((args) => args.join(' '))).toContain('profile create gato --no-skills');
    await expect(fs.access(path.join(hermes.home, 'profiles', 'hermes-advisor'))).rejects.toThrow();
  }, 60_000);

  it('los mismos flags dos veces: la segunda no crea perfil, job ni script y repite los estados', async () => {
    hermes.standaloneOwner = 'gato';
    const argv = [...BASE, '--advisor-pending', '--control-profile', 'gato', '--advisor-profile', 'pepito'];
    const first = await flagsInit(argv);
    expect(first.code, first.text).toBe(0);
    expect((await loadManifestContext(h.root)).manifest.advisor).toEqual({ profile: 'pepito' });
    hermes.calls = [];
    const second = await flagsInit(argv);
    expect(second.code, second.text).toBe(0);
    expect(creating(hermes.calls).filter((args) => args.join(' ').includes('profile create') || args.includes('cron'))).toEqual([]);
    expect(second.out.filter((line) => line.startsWith('ai-hub-integration: name=control') || line.startsWith('ai-hub-integration: name=advisor'))).toEqual(
      first.out.filter((line) => line.startsWith('ai-hub-integration: name=control') || line.startsWith('ai-hub-integration: name=advisor')),
    );
    expect(second.text).not.toContain(BOT_TOKEN);
  }, 120_000);
});

describe('named-hermes-profiles 6.3 — resumen e idempotencia', () => {
  it('el resumen de gato/pepito/demo nombra perfiles, rutas, job, script, advisor inerte y pendiente: ninguno; una segunda corrida no crea nada', async () => {
    const demo = await harness({ dirName: 'demo' });
    try {
      await fs.cp(template.root, demo.root, { recursive: true });
      const file = path.join(demo.root, 'manifest.yaml');
      const text = await fs.readFile(file, 'utf8');
      const renamed = text.replace(/^(\s+id:\s*)ai-control-consumer\s*$/m, '$1demo');
      expect(renamed).not.toBe(text);
      await fs.writeFile(file, renamed);
      hermes.standaloneOwner = 'gato';
      const replies = ['s', 'gato', 'pepito', BOT_TOKEN, OTHER_TOKEN, [], CHANNEL, APPROVER, '', ''];
      const run = async () => {
        const sink = { out: [] as string[], err: [] as string[] };
        const script = scripted(replies);
        const result = await runControlStep(script.prompts, stepContext(demo, sink, { controlHost: hermes.host, discordFetch: discord.fetch }), null);
        return { ...result, out: sink.out, text: [...sink.out, ...sink.err, ...script.notes].join('\n') };
      };
      const first = await run();
      expect(first.code, first.text).toBe(0);
      const profilesDir = path.join(hermes.home, 'profiles');
      expect(first.out.at(-1)).toBe(
        `instalación: control gato (${path.join(profilesDir, 'gato')}) · advisor pepito (${path.join(profilesDir, 'pepito')}; inerte hasta verificar el aislamiento) · job gato-poll-demo · script control-poll-demo.sh · pendiente: ninguno`,
      );
      const snapshot = async () => [await treeHash(path.join(profilesDir, 'gato')), await treeHash(path.join(profilesDir, 'pepito')), await fs.readFile(file, 'utf8')];
      const before = await snapshot();
      hermes.calls = [];
      const second = await run();
      expect(second.code, second.text).toBe(0);
      const created = creating(hermes.calls).map((args) => args.join(' '));
      expect(created.filter((call) => call.includes('profile create') || call.includes('cron create'))).toEqual([]);
      expect(await snapshot()).toEqual(before);
      expect(second.out.at(-1)).toBe(first.out.at(-1));
      for (const output of [first.text, second.text]) {
        expect(output).not.toContain(BOT_TOKEN);
        expect(output).not.toContain(OTHER_TOKEN);
      }
      expect(await filesContaining(demo.root, BOT_TOKEN)).toEqual([]);
      expect(await filesContaining(demo.root, OTHER_TOKEN)).toEqual([]);
    } finally {
      await demo.dispose();
    }
  }, 180_000);
});

describe('named-hermes-profiles 9.1 — extremo a extremo sobre un Hermes falso', () => {
  const CHANNEL_B = '111122223333444455';
  const APPROVER_B = '555566667777888899';
  const NAMED = ['s', 'gato', 'pepito', BOT_TOKEN, OTHER_TOKEN, [], CHANNEL, APPROVER, '', ''];

  async function initIn(target: Harness, control: unknown[]) {
    const sink = { out: [] as string[], err: [] as string[] };
    const ctx = {
      ...stepContext(target, sink),
      interactive: true,
      assistantPrompts: assistantPrompts([...ASSISTANT, '', ...control]),
      controlHost: hermes.host,
      discordFetch: discord.fetch,
    };
    const code = await cmdInit(parseArgs([]), ctx);
    return { code, out: sink.out, text: [...sink.out, ...sink.err].join('\n') };
  }

  async function doctorIn(target: Harness) {
    const sink = { out: [] as string[], err: [] as string[] };
    return (await diagnose({ ...stepContext(target, sink), controlHost: hermes.host })).checks;
  }

  async function hostFiles(root: string) {
    const manifest = (await loadManifestContext(root)).manifest;
    const names = projectHostNames(profiles(manifest).control, manifest.project.id, manifest.control?.pollJob);
    const scripts = path.join(hermes.home, 'profiles', 'gato', 'scripts');
    return {
      job: hermes.crons.has(names.job) ? names.job : null,
      script: await fs.readFile(path.join(scripts, names.script), 'utf8').catch(() => null),
      skill: await fs.readFile(path.join(hermes.home, 'profiles', 'gato', 'skills', names.skill, 'SKILL.md'), 'utf8').catch(() => null),
    };
  }

  it('init dos veces en A con gato/pepito, B sobre gato, doctor, unenroll en A y doctor otra vez', async () => {
    hermes.standaloneOwner = 'gato';
    const first = await initIn(h, NAMED);
    expect(first.code, first.text).toBe(0);
    expect(first.out).toContain('ai-hub-integration: name=control state=completada stage=- action=-');
    expect(first.out).toContain('ai-hub-integration: name=advisor state=completada stage=- action=-');

    // Segunda corrida idéntica en A: ningún perfil, job, ruta ni script nuevo.
    const profilesDir = path.join(hermes.home, 'profiles');
    const before = [await treeHash(path.join(profilesDir, 'gato')), await treeHash(path.join(profilesDir, 'pepito'))];
    const mark = hermes.calls.length;
    const second = await initIn(h, NAMED);
    expect(second.code, second.text).toBe(0);
    expect(creating(hermes.calls.slice(mark))).toEqual([]);
    expect([await treeHash(path.join(profilesDir, 'gato')), await treeHash(path.join(profilesDir, 'pepito'))]).toEqual(before);

    const b = await harness({ dirName: 'beta' });
    try {
      await fs.cp(template.root, b.root, { recursive: true });
      const file = path.join(b.root, 'manifest.yaml');
      const text = await fs.readFile(file, 'utf8');
      const renamed = text.replace(/^(\s+id:\s*)ai-control-consumer\s*$/m, '$1beta');
      expect(renamed).not.toBe(text);
      await fs.writeFile(file, renamed);
      discord.channels[CHANNEL_B] = 'control-beta';
      const initB = await initIn(b, ['s', 'gato', 'pepito', BOT_TOKEN, OTHER_TOKEN, [], CHANNEL_B, APPROVER_B, '', '']);
      expect(initB.code, initB.text).toBe(0);
      const filesB = await hostFiles(b.root);
      expect(Object.values(filesB).every((value) => value !== null)).toBe(true);

      for (const target of [h, b]) {
        const checks = await doctorIn(target);
        const scripts = checks.find((check) => check.id === 'control:scripts');
        expect(scripts, JSON.stringify(checks.map((check) => check.id))).toMatchObject({ ok: true });
        expect(scripts?.detail ?? '').not.toContain('huérfano');
      }

      const retired = await runUnenroll(h.root, { mode: 'yes', host: hermes.host });
      expect(retired.code, retired.lines.join('\n')).toBe(0);
      expect(await hostFiles(h.root)).toEqual({ job: null, script: null, skill: null });
      expect(await hostFiles(b.root)).toEqual(filesB);

      for (const target of [h, b]) {
        const checks = await doctorIn(target);
        expect(checks.find((check) => check.id === 'control:scripts')?.detail ?? '').not.toContain('huérfano');
      }

      // Ningún comando grabado nombra los perfiles por defecto: todo usó gato y pepito.
      const recorded = hermes.calls.map((args) => args.join(' '));
      expect(recorded.filter((call) => call.includes('hermes-control') || call.includes('hermes-advisor'))).toEqual([]);
      for (const output of [first.text, second.text, initB.text, retired.lines.join('\n')]) {
        expect(output).not.toContain(BOT_TOKEN);
        expect(output).not.toContain(OTHER_TOKEN);
      }
    } finally {
      await b.dispose();
    }
  }, 300_000);
});
