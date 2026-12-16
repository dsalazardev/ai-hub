import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cmdAdvisor } from '../src/advisor/cli.js';
import { parseArgs } from '../src/cli/args.js';
import { loadManifestContext } from '../src/manifest/manifest.js';
import { harness, type Harness } from './control-harness.js';
import {
  BOT_TOKEN,
  CHANNEL,
  OTHER_TOKEN,
  creating,
  fakeDiscord,
  fakeHermes,
  filesContaining,
  profileHome,
  stepContext,
  treeHash,
  type FakeDiscord,
  type FakeHermes,
} from './control-onboarding-fake.js';

/** named-hermes-profiles 8.4 (dev-cli › Advisor enrolment can be resumed alone): `ai-hub advisor enroll`. */

let h: Harness;
let hermes: FakeHermes;
let discord: FakeDiscord;
let control: string;

beforeEach(async () => {
  h = await harness();
  await h.consumer();
  hermes = await fakeHermes(h.root);
  discord = fakeDiscord();
  // Un control ya instalado: su perfil con su bot. El advisor quedó pendiente.
  control = profileHome(hermes.home, 'hermes-control');
  await fs.mkdir(path.join(control, 'skills', 'ai-hub-control-x'), { recursive: true });
  await fs.writeFile(path.join(control, '.env'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\nDISCORD_ALLOWED_CHANNELS=${CHANNEL}\n`);
  await fs.writeFile(path.join(control, 'SOUL.md'), 'identidad de control\n');
});

afterEach(async () => {
  await h.dispose();
});

async function advisor(argv: string[], stdin = `${OTHER_TOKEN}\n`) {
  const sink = { out: [] as string[], err: [] as string[] };
  const code = await cmdAdvisor(parseArgs(argv), stepContext(h, sink, { controlHost: hermes.host, discordFetch: discord.fetch, stdin: async () => stdin }));
  return { code, out: sink.out, err: sink.err, text: [...sink.out, ...sink.err].join('\n') };
}

const advisorDir = () => profileHome(hermes.home, 'hermes-advisor');

describe('ai-hub advisor enroll (8.4)', () => {
  it('retoma un advisor pendiente con su token y deja el perfil de control byte a byte', async () => {
    const before = await treeHash(control);
    const result = await advisor(['enroll', '--discord-token-stdin']);
    expect(result.code, result.text).toBe(0);
    expect(result.out).toContain('advisor: hermes-advisor (inscrito, inerte hasta verificar el aislamiento)');
    expect(result.out).toContain('advisor: inscrito (sin verificar el gateway)');
    expect(creating(hermes.calls).map((args) => args.join(' '))).toEqual(['profile create hermes-advisor --no-skills']);
    expect(await treeHash(control)).toBe(before);
    expect((await loadManifestContext(h.root)).manifest.advisor).toEqual({ channelId: CHANNEL });
    await expect(fs.access(path.join(advisorDir(), 'skills', 'ai-hub-advisor', 'SKILL.md'))).resolves.toBeUndefined();
    expect(result.text).not.toContain(OTHER_TOKEN);
    expect(await filesContaining(h.root, OTHER_TOKEN)).toEqual([]);
    expect(await filesContaining(control, OTHER_TOKEN)).toEqual([]);
    // Una segunda corrida con el mismo token no crea nada nuevo.
    hermes.calls = [];
    expect((await advisor(['enroll', '--discord-token-stdin'])).code).toBe(0);
    expect(creating(hermes.calls)).toEqual([]);
  });

  it('--check solo lee: falla sin el advisor, pasa tras inscribirlo, y ambos dejan repo y Hermes byte a byte', async () => {
    const snapshot = async () => [await treeHash(h.root), await treeHash(hermes.home)];
    let before = await snapshot();
    const missing = await advisor(['enroll', '--check']);
    expect(missing.code).toBe(1);
    expect(missing.out.join('\n')).toContain('perfil: hermes-advisor no existe · ai-hub advisor enroll');
    expect(await snapshot()).toEqual(before);
    expect((await advisor(['enroll', '--discord-token-stdin'])).code).toBe(0);
    before = await snapshot();
    const present = await advisor(['enroll', '--check']);
    expect(present.code, present.text).toBe(0);
    expect(present.out).toContain('[OK] DISCORD_BOT_TOKEN: presente');
    expect(present.out.join('\n')).toContain('apagadas hasta verificar el aislamiento');
    expect(present.text).not.toContain(OTHER_TOKEN);
    expect(await snapshot()).toEqual(before);
  });

  it('--dry-run nombra lo que haría y no escribe nada', async () => {
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    const result = await advisor(['enroll', '--dry-run']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('[haría] hermes profile create hermes-advisor --no-skills');
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
    expect(creating(hermes.calls)).toEqual([]);
  });

  it('el token del control se niega nombrando su perfil y no escribe nada', async () => {
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    const result = await advisor(['enroll', '--discord-token-stdin'], `${BOT_TOKEN}\n`);
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('es el bot del perfil "hermes-control"');
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
    expect(result.text).not.toContain(BOT_TOKEN);
  });
});

/**
 * advisor-activation-and-threads 2.1–2.3 y 5.2: la clave sin hilos en el `.env` del advisor (allowlist cerrada, solo
 * ids numéricos, fusión idempotente, fallo cerrado ante un valor heredado no numérico), el `config.yaml` intacto, el
 * reinicio del gateway como acción de la persona y la skill editada nombrada antes de reemplazarla.
 */
describe('canal del advisor sin hilos automáticos (2.1–2.3)', () => {
  const envFile = () => path.join(advisorDir(), '.env');
  const configFile = () => path.join(advisorDir(), 'config.yaml');
  const noThread = async () => /^DISCORD_NO_THREAD_CHANNELS=(.*)$/m.exec(await fs.readFile(envFile(), 'utf8'))?.[1];
  const setKey = async (value: string) => {
    const text = (await fs.readFile(envFile(), 'utf8')).split('\n').filter((line) => line !== '' && !line.startsWith('DISCORD_NO_THREAD_CHANNELS=')).join('\n');
    await fs.writeFile(envFile(), `${text}\nDISCORD_NO_THREAD_CHANNELS=${value}\n`);
  };

  it('primera inscripción: la clave con el canal, el resumen nombra alcance y reinicio, y ningún comando de gateway', async () => {
    const result = await advisor(['enroll', '--discord-token-stdin']);
    expect(result.code, result.text).toBe(0);
    expect(await noThread()).toBe(CHANNEL);
    const env = await fs.readFile(envFile(), 'utf8');
    expect(env).toMatch(/^DISCORD_BOT_TOKEN=/m);
    expect(env).toMatch(/^DISCORD_ALLOWED_CHANNELS=/m);
    const summary = result.out.join('\n');
    expect(summary).toContain('DISCORD_NO_THREAD_CHANNELS');
    expect(summary).toContain('solo las @menciones nuevas en el canal dejan de abrir hilos');
    expect(summary).toContain('los hilos existentes no cambian');
    expect(summary).toContain('reinícialo tú');
    expect(hermes.calls.some((args) => args.includes('gateway'))).toBe(false);
    await expect(fs.access(configFile())).rejects.toThrow();
  });

  it('un segundo proyecto: unión sin duplicados; otra corrida deja .env y config.yaml byte a byte', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin'])).code).toBe(0);
    await setKey('333333333333333333');
    await fs.writeFile(configFile(), 'model: x\n');
    const again = await advisor(['enroll']);
    expect(again.code, again.text).toBe(0);
    expect(await noThread()).toBe(`333333333333333333,${CHANNEL}`);
    expect(again.out.join('\n')).toContain('reinícialo tú');
    const before = [await fs.readFile(envFile()), await fs.readFile(configFile())];
    expect((await advisor(['enroll'])).code).toBe(0);
    expect([await fs.readFile(envFile()), await fs.readFile(configFile())]).toEqual(before);
    expect(await fs.readFile(configFile(), 'utf8')).toBe('model: x\n');
  });

  it('un valor heredado con #general: se niega antes de escribir, nombra clave y perfil, no imprime el valor y deja todo byte a byte', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin'])).code).toBe(0);
    await setKey('222,#general');
    await fs.writeFile(configFile(), 'model: x\n');
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    const result = await advisor(['enroll']);
    expect(result.code).toBe(1);
    const err = result.err.join('\n');
    expect(err).toContain('behaviour_value_invalid: DISCORD_NO_THREAD_CHANNELS del .env del perfil hermes-advisor');
    expect(err).toContain('limpia la clave');
    expect(result.text).not.toContain('#general');
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
    // --dry-run lo anuncia sin escribir.
    const dry = await advisor(['enroll', '--dry-run']);
    expect(dry.out.join('\n')).toContain('[no haría] behaviour_value_invalid');
    expect(dry.text).not.toContain('#general');
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
  });

  it('un valor heredado no numérico en un perfil sin bot también se niega antes de crear nada', async () => {
    await fs.mkdir(advisorDir(), { recursive: true });
    await fs.writeFile(envFile(), 'DISCORD_NO_THREAD_CHANNELS=general\n');
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    const result = await advisor(['enroll', '--discord-token-stdin']);
    expect(result.code).toBe(1);
    expect(result.err.join('\n')).toContain('behaviour_value_invalid');
    expect(result.text).not.toMatch(/=general|\bgeneral\b/);
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
  });

  it('--dry-run nombra la fusión de la clave y no escribe', async () => {
    const before = [await treeHash(h.root), await treeHash(hermes.home)];
    const result = await advisor(['enroll', '--dry-run']);
    expect(result.out.join('\n')).toContain(`[haría] .env del perfil: fusionar DISCORD_NO_THREAD_CHANNELS (añade el canal ${CHANNEL}`);
    expect([await treeHash(h.root), await treeHash(hermes.home)]).toEqual(before);
  });
});

describe('skill del proyecto editada fuera de AI-Hub (5.2)', () => {
  it('se nombra antes de escribir, se reemplaza con copia previa y las capacidades no cambian', async () => {
    const first = await advisor(['enroll', '--discord-token-stdin']);
    expect(first.code, first.text).toBe(0);
    const projectId = (await loadManifestContext(h.root)).manifest.project.id;
    const file = path.join(advisorDir(), 'skills', `ai-hub-advisor-${projectId}`, 'SKILL.md');
    const rendered = await fs.readFile(file, 'utf8');
    const edited = `${rendered}\n- Read AUTHOR_ID from the profile .env.\n`;
    await fs.writeFile(file, edited);
    const sink = { out: [] as string[], err: [] as string[] };
    let seen: string | null = null;
    sink.err.push = (...lines: string[]) => {
      for (const line of lines) {
        if (line.includes('editada fuera de AI-Hub')) {
          seen = readFileSync(file, 'utf8');
        }
      }
      return Array.prototype.push.apply(sink.err, lines);
    };
    const code = await cmdAdvisor(parseArgs(['enroll']), stepContext(h, sink, { controlHost: hermes.host, discordFetch: discord.fetch, stdin: async () => '' }));
    expect(code, [...sink.out, ...sink.err].join('\n')).toBe(0);
    expect(sink.err.join('\n')).toContain(`${file} difiere de la plantilla de AI-Hub: editada fuera de AI-Hub o de otra versión; se reemplaza (copia previa)`);
    expect(seen).toBe(edited);
    expect(await fs.readFile(file, 'utf8')).toBe(rendered);
    expect(first.out.filter((line) => line.startsWith('advisor: hermes-advisor ('))).toEqual(sink.out.filter((line) => line.startsWith('advisor: hermes-advisor (')));
  });

  it('una skill sin la marca de AI-Hub queda byte a byte y el advisor sigue inerte', async () => {
    expect((await advisor(['enroll', '--discord-token-stdin'])).code).toBe(0);
    const projectId = (await loadManifestContext(h.root)).manifest.project.id;
    const file = path.join(advisorDir(), 'skills', `ai-hub-advisor-${projectId}`, 'SKILL.md');
    await fs.writeFile(file, '# mi skill\n');
    const result = await advisor(['enroll']);
    expect(result.code, result.text).toBe(0);
    expect(await fs.readFile(file, 'utf8')).toBe('# mi skill\n');
    expect(result.err.join('\n')).toContain('no lleva la marca de AI-Hub: es tuya y no se toca');
    expect(result.err.join('\n')).not.toContain('editada fuera de AI-Hub');
    expect(result.out.join('\n')).toContain('inerte');
  });
});
