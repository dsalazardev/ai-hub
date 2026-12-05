import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
