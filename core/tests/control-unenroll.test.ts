import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runUnenroll } from '../src/control/unenroll.js';
import { setControlDeps } from '../src/control/cli.js';
import { harness, type Harness } from './control-harness.js';
import { fakeHermes, profileHome, treeHash, BOT_TOKEN, type FakeHermes } from './control-onboarding-fake.js';

/** named-hermes-profiles 1.2: `ai-hub control unenroll` retira de Hermes solo lo de esta raíz. */

const TEMPLATES = path.resolve(__dirname, '..', 'engine', 'templates', 'hermes');
let h: Harness;
let hermes: FakeHermes;
let control: string;

async function legacyScripts(repo: string): Promise<void> {
  const scripts = path.join(control, 'scripts');
  await fs.mkdir(scripts, { recursive: true });
  for (const name of ['control-poll.sh', 'gitlab-route.sh']) {
    const template = await fs.readFile(path.join(TEMPLATES, name), 'utf8');
    await fs.writeFile(path.join(scripts, name), template.split('__AI_HUB_REPO__').join(repo.replace(/\\/g, '/')));
  }
  // La skill única de 0.17–0.18 (named-hermes-profiles D3): `cd` a la raíz que la instaló.
  const skill = path.join(control, 'skills', 'ai-hub-control');
  await fs.mkdir(skill, { recursive: true });
  const skillTemplate = await fs.readFile(path.join(TEMPLATES, 'SKILL.md'), 'utf8');
  await fs.writeFile(path.join(skill, 'SKILL.md'), skillTemplate.split('__AI_HUB_REPO__').join(repo.replace(/\\/g, '/')));
  await fs.writeFile(path.join(control, 'config.yaml'), 'platforms:\n  webhook:\n    enabled: true\n');
  await fs.writeFile(path.join(control, '.env'), `DISCORD_BOT_TOKEN=${BOT_TOKEN}\n`);
  hermes.crons.add('ai-hub-control-poll');
  hermes.routes.add('ai-hub-gitlab');
}

beforeEach(async () => {
  h = await harness();
  await h.consumer();
  hermes = await fakeHermes(h.root, '0.23.4');
  control = profileHome(hermes.home, 'hermes-control');
});

afterEach(async () => {
  setControlDeps({});
  await h.dispose();
});

describe('control unenroll (named-hermes-profiles 1.2)', () => {
  it('retira el job, la ruta y los scripts heredados cuando su REPO es esta raíz, sin imprimir secretos', async () => {
    await legacyScripts(h.root);
    const outcome = await runUnenroll(h.root, { mode: 'yes', legacy: true, host: hermes.host });
    expect(outcome.code).toBe(0);
    expect(hermes.crons.has('ai-hub-control-poll')).toBe(false);
    expect(hermes.routes.has('ai-hub-gitlab')).toBe(false);
    await expect(fs.access(path.join(control, 'scripts', 'control-poll.sh'))).rejects.toThrow();
    await expect(fs.access(path.join(control, 'scripts', 'gitlab-route.sh'))).rejects.toThrow();
    await expect(fs.access(path.join(control, 'skills', 'ai-hub-control'))).rejects.toThrow();
    await expect(fs.access(path.join(control, '.env'))).resolves.toBeUndefined();
    expect(hermes.calls.map((args) => args.slice(0, 4).join(' '))).toEqual(
      expect.arrayContaining(['-p hermes-control cron pause', '-p hermes-control cron remove', '-p hermes-control webhook remove']),
    );
    expect(outcome.lines.join('\n')).not.toContain(BOT_TOKEN);
  });

  it('un script de otra raíz se nombra y no se modifica', async () => {
    const other = path.join(path.dirname(h.root), 'otra-raiz-borrada');
    await legacyScripts(other);
    const before = await treeHash(control);
    const outcome = await runUnenroll(h.root, { mode: 'yes', legacy: true, host: hermes.host });
    expect(outcome.code).toBe(0);
    expect(await treeHash(control)).toBe(before);
    expect(hermes.crons.has('ai-hub-control-poll')).toBe(true);
    const text = outcome.lines.join('\n');
    expect(text).toContain(other.replace(/\\/g, '/'));
    expect(text).toContain('hermes -p hermes-control cron pause ai-hub-control-poll');
    expect(hermes.calls.some((args) => args.includes('pause') || args.includes('remove'))).toBe(false);
  });

  it('--dry-run lista los comandos y no cambia nada', async () => {
    await legacyScripts(h.root);
    const before = await treeHash(control);
    const outcome = await runUnenroll(h.root, { mode: 'dry-run', legacy: true, host: hermes.host });
    expect(outcome.code).toBe(0);
    expect(await treeHash(control)).toBe(before);
    expect(hermes.crons.has('ai-hub-control-poll')).toBe(true);
    expect(outcome.lines.join('\n')).toContain('[haría] hermes -p hermes-control cron remove ai-hub-control-poll');
  });

  it('un perfil se borra solo con su confirmación, y cada perfil por separado', async () => {
    await legacyScripts(h.root);
    const advisor = profileHome(hermes.home, 'hermes-advisor');
    await fs.mkdir(advisor, { recursive: true });
    await fs.writeFile(path.join(advisor, 'SOUL.md'), 'advisor\n');
    const declined = await runUnenroll(h.root, { mode: 'yes', deleteProfiles: ['advisor'], confirm: async () => false, host: hermes.host });
    expect(declined.lines.join('\n')).toContain('[sin confirmar] perfil hermes-advisor');
    await expect(fs.access(advisor)).resolves.toBeUndefined();
    const asked: string[] = [];
    const confirmed = await runUnenroll(h.root, { mode: 'yes', deleteProfiles: ['advisor'], confirm: async (profile) => (asked.push(profile), true), host: hermes.host });
    expect(confirmed.code).toBe(0);
    expect(asked).toEqual(['hermes-advisor']);
    await expect(fs.access(advisor)).rejects.toThrow();
    await expect(fs.access(control)).resolves.toBeUndefined();
  });

  it('el CLI valida --delete-profile y sin terminal no borra ningún perfil', async () => {
    setControlDeps({ hermesHost: hermes.host });
    expect((await h.cli(['control', 'unenroll', '--yes', '--delete-profile', 'todo'])).code).toBe(2);
    const noTty = await h.cli(['control', 'unenroll', '--yes', '--delete-profile', 'control']);
    expect(noTty.code).toBe(2);
    expect(noTty.err).toContain('necesita una terminal');
    expect((await h.cli(['control', 'unenroll', '--dry-run', '--yes'])).code).toBe(2);
  });
});
