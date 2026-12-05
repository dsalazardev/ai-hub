import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { runEnroll } from '../src/control/enroll.js';
import { runUnenroll } from '../src/control/unenroll.js';
import { DEFAULT_ADVISOR_PROFILE, DEFAULT_CONTROL_PROFILE, LEGACY_HOST_NAMES, profiles, projectHostNames } from '../src/control/profiles.js';
import { harness, type Harness } from './control-harness.js';
import { fakeHermes, type FakeHermes } from './control-onboarding-fake.js';

/** named-hermes-profiles 6.1 (host-profiles › Profile names are chosen by the installer): una sola fuente de nombres. */

const CORE = path.resolve(__dirname, '..');

async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await files(full)));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe('profiles(manifest) es la única fuente de nombres (6.1)', () => {
  it('devuelve los nombres de siempre sin campos y los configurados con ellos', () => {
    expect(profiles(null)).toEqual({ control: DEFAULT_CONTROL_PROFILE, advisor: DEFAULT_ADVISOR_PROFILE });
    expect(profiles({ control: { profile: 'gato' } as never, advisor: { profile: 'pepito' } })).toEqual({ control: 'gato', advisor: 'pepito' });
  });

  it('ningún literal de nombre de perfil fuera de profiles.ts en core/src ni en las plantillas', async () => {
    // Un literal de nombre es una cadena de código con el nombre, `-p <nombre>` o una ruta `profiles/<nombre>`. Las
    // menciones al componente o a la capability (`hermes-control` en prosa, `hermes-control › …`) no son nombres de perfil.
    const literal = /(['"])hermes-(?:control|advisor)\1|-p hermes-(?:control|advisor)\b|profiles['"]?,\s*['"]hermes-(?:control|advisor)/;
    const hits: string[] = [];
    for (const file of await files(path.join(CORE, 'src'))) {
      if (path.basename(file) === 'profiles.ts') {
        continue;
      }
      (await fs.readFile(file, 'utf8')).split('\n').forEach((line, index) => {
        if (literal.test(line)) {
          hits.push(`${path.relative(CORE, file)}:${index + 1}`);
        }
      });
    }
    for (const file of await files(path.join(CORE, 'engine', 'templates'))) {
      (await fs.readFile(file, 'utf8')).split('\n').forEach((line, index) => {
        if (/hermes-(?:control|advisor)/.test(line)) {
          hits.push(`${path.relative(CORE, file)}:${index + 1}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });
});

describe('control.profile: gato llega a cada comando de Hermes (6.1)', () => {
  let h: Harness;
  let hermes: FakeHermes;

  beforeEach(async () => {
    h = await harness();
    await h.consumer();
    const file = path.join(h.root, 'manifest.yaml');
    const doc = parseDocument(await fs.readFile(file, 'utf8'));
    doc.setIn(['control', 'profile'], 'gato');
    await fs.writeFile(file, doc.toString());
    hermes = await fakeHermes(h.root, '0.23.4');
    hermes.standaloneOwner = 'gato';
  });

  afterEach(async () => {
    await h.dispose();
  });

  it('enroll, check y unenroll graban -p gato y nunca el nombre por defecto', async () => {
    // Sale 1 solo por el webhook pendiente (el gateway falso no arranca); el perfil, los scripts y el cron quedan creados.
    const enrolled = await runEnroll(h.root, { mode: 'yes', host: hermes.host });
    expect(enrolled.lines.join('\n')).toContain('[creado]   perfil: hermes profile create gato --no-skills');
    await runEnroll(h.root, { mode: 'check', host: hermes.host });
    const retired = await runUnenroll(h.root, { mode: 'yes', legacy: true, host: hermes.host });
    expect(retired.code, retired.lines.join('\n')).toBe(0);
    const scoped = hermes.calls.filter((args) => args[0] === '-p');
    expect(scoped.length).toBeGreaterThan(0);
    expect([...new Set(scoped.map((args) => args[1]))]).toEqual(['gato']);
    expect(hermes.calls.some((args) => args[0] === 'profile' && args[1] === 'create' && args[2] === 'gato')).toBe(true);
    expect(hermes.calls.flat().filter((arg) => arg.includes(DEFAULT_CONTROL_PROFILE) || arg.includes(DEFAULT_ADVISOR_PROFILE))).toEqual([]);
    await expect(fs.access(path.join(hermes.home, 'profiles', 'gato'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(hermes.home, 'profiles', DEFAULT_CONTROL_PROFILE))).rejects.toThrow();
  });
});

describe('nombres por proyecto en el perfil (7.1, hermes-control › Each project has its own poll script and poll job)', () => {
  it('cada proyecto tiene su script, job, ruta y skill; pollJob sustituye solo el job', () => {
    expect(projectHostNames('gato', 'demo')).toEqual({
      script: 'control-poll-demo.sh',
      job: 'gato-poll-demo',
      routeScript: 'gitlab-route-demo.sh',
      route: 'ai-hub-gitlab-demo',
      skill: 'ai-hub-control-demo',
    });
    expect(projectHostNames('gato', 'demo', 'mi-job').job).toBe('mi-job');
    const a = projectHostNames('gato', 'alfa');
    const b = projectHostNames('gato', 'beta');
    for (const key of Object.keys(a) as Array<keyof typeof a>) {
      expect(a[key]).not.toBe(b[key]);
      expect(a[key]).not.toBe(LEGACY_HOST_NAMES[key]);
    }
  });

  it('un id largo se acorta a 63 caracteres con 8 hex de su sha256, estable y distinto por proyecto', () => {
    const long = `proyecto-${'x'.repeat(60)}`;
    const names = projectHostNames('perfil-de-control-largo', long);
    for (const name of [names.job, names.route, names.skill]) {
      expect(name.length).toBeLessThanOrEqual(63);
      expect(name).toMatch(/^[a-z0-9][a-z0-9-]*-[0-9a-f]{8}$/);
    }
    expect(projectHostNames('perfil-de-control-largo', long)).toEqual(names);
    expect(projectHostNames('perfil-de-control-largo', `${long}y`).job).not.toBe(names.job);
  });
});
