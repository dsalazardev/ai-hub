import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { render, pollVars } from '../src/control/enroll.js';
import { scanPollScripts } from '../src/control/orphans.js';
import { checkControlScripts } from '../src/control/doctor.js';
import { loadManifestContext } from '../src/manifest/manifest.js';
import { harness, type Harness } from './control-harness.js';
import { treeHash } from './control-onboarding-fake.js';

/** named-hermes-profiles 4.1 (host-profiles › Orphaned and foreign project scripts are reported, never changed). */

let h: Harness;
let home: string;
let project: string;
const previousHome = process.env.HERMES_HOME;

async function manifest() {
  return (await loadManifestContext(h.root)).manifest;
}

async function script(name: string, repo: string, managed = true): Promise<string> {
  const dir = path.join(home, 'profiles', 'hermes-control', 'scripts');
  await fs.mkdir(dir, { recursive: true });
  const text = managed ? await render('hermes/control-poll.sh', repo, pollVars(path.dirname(dir), 'hermes-control', 'job')) : `#!/bin/sh\nREPO='${repo}'\n`;
  const file = path.join(dir, name);
  await fs.writeFile(file, text);
  return file;
}

beforeEach(async () => {
  h = await harness();
  await h.consumer();
  project = (parse(await fs.readFile(path.join(h.root, 'manifest.yaml'), 'utf8')) as { project: { id: string } }).project.id;
  home = path.join(h.root, '.hermes-home');
  process.env.HERMES_HOME = home;
});

afterEach(async () => {
  process.env.HERMES_HOME = previousHome;
  await h.dispose();
});

describe('detección de scripts huérfanos y desactualizados (4.1)', () => {
  it('clasifica huérfano, desactualizado, propio y ajeno vivo, e ignora un script sin marca', async () => {
    const elsewhere = path.join(h.root, 'otro-proyecto');
    await fs.mkdir(elsewhere, { recursive: true });
    await fs.writeFile(path.join(elsewhere, 'README.md'), 'vivo\n');
    await script('control-poll-borrado.sh', path.join(h.root, 'no-existe'));
    await script('control-poll-vacio.sh', path.join(h.root, 'vacio'));
    await fs.mkdir(path.join(h.root, 'vacio'));
    await script(`control-poll-${project}.sh`, elsewhere);
    await script('control-poll-vecino.sh', elsewhere);
    await script('control-poll-mano.sh', path.join(h.root, 'no-existe'), false);
    await script('control-poll-propio.sh', h.root);
    const findings = await scanPollScripts(home, ['hermes-control'], h.root, project);
    const kinds = Object.fromEntries(findings.map((finding) => [finding.script, finding.kind]));
    expect(kinds).toEqual({
      'control-poll-borrado.sh': 'orphan',
      'control-poll-vacio.sh': 'orphan',
      [`control-poll-${project}.sh`]: 'stale',
      'control-poll-vecino.sh': 'foreign',
      'control-poll-propio.sh': 'own',
    });
  });

  it('el check informa el huérfano con su limpieza manual sin fallar y no cambia el hogar de Hermes', async () => {
    await script('control-poll-borrado.sh', path.join(h.root, 'no-existe'));
    const before = await treeHash(home);
    const check = await checkControlScripts({ home, root: h.root, manifest: await manifest() });
    expect(await treeHash(home)).toBe(before);
    expect(check).toMatchObject({ id: 'control:scripts', ok: true });
    expect(check?.detail).toContain('huérfano');
    expect(check?.detail).toContain('hermes -p hermes-control cron pause hermes-control-poll-borrado');
  });

  it('un script de este proyecto con otra raíz hace fallar el check y nombra enroll --yes', async () => {
    const elsewhere = path.join(h.root, 'raiz-vieja');
    await fs.mkdir(elsewhere, { recursive: true });
    await fs.writeFile(path.join(elsewhere, 'x'), 'x');
    await script(`control-poll-${project}.sh`, elsewhere);
    const check = await checkControlScripts({ home, root: h.root, manifest: await manifest() });
    expect(check).toMatchObject({ id: 'control:scripts', ok: false });
    expect(check?.detail).toContain('ai-hub control enroll --yes');
  });

  it('sin scripts gestionados no hay check', async () => {
    expect(await checkControlScripts({ home, root: h.root, manifest: await manifest() })).toBeNull();
  });

  // Doctor completo: trabajo de integración (todas las comprobaciones del proyecto); medido 11,5 s en el host el
  // 2026-12-03, por encima del límite unit de 10 s.
  it('doctor muestra el check control:scripts del huérfano', async () => {
    await script('control-poll-borrado.sh', path.join(h.root, 'no-existe'));
    const result = await h.cli(['doctor']);
    const line = result.out.split('\n').find((text) => text.includes('control:scripts')) ?? '';
    expect(line).toContain('[OK]');
    expect(line).toContain('huérfano');
  }, 60_000);
});
