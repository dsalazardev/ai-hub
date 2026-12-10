import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { advisorDoctor } from '../src/advisor/doctor.js';
import { loadManifestContext } from '../src/manifest/manifest.js';
import { harness, type Harness } from './control-harness.js';

/** named-hermes-profiles 8.5: doctor informa el advisor inscrito e inerte, el declarado sin perfil y su .env por presencia. */

const SENTINEL = 'AIHUB_ADVISOR_DOCTOR_SENTINEL_5b2f';
const CURRENT = { host: 'mi-host', hermesVersion: null };
let h: Harness;
let home: string;

beforeEach(async () => {
  h = await harness();
  await h.consumer();
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-advisor-home-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await h.dispose();
});

async function advisorProfile(name: string, env: string): Promise<void> {
  const dir = path.join(home, 'profiles', name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '.env'), env);
}

const manifest = async () => (await loadManifestContext(h.root)).manifest;

describe('doctor y el advisor (8.5)', () => {
  it('inscrito: inerte, las cuatro capacidades apagadas con la prueba que falta y el .env por presencia, sin valores', async () => {
    await advisorProfile('hermes-advisor', `DISCORD_BOT_TOKEN=${SENTINEL}\nDISCORD_ALLOWED_USERS=1\nDISCORD_ALLOWED_CHANNELS=2\n`);
    const rows = await advisorDoctor(h.root, await manifest(), home, CURRENT);
    // installation-context-and-advisor-write 4.4: credencial por presencia y raíz registrada en la skill del proyecto
    // (sin la skill de 0.21, la fila root falla nombrando ai-hub advisor enroll).
    expect(rows.map((row) => [row.id, row.ok])).toEqual([['advisor', true], ['advisor:env', true], ['advisor:credential', true], ['advisor:root', false]]);
    expect(rows.find((row) => row.id === 'advisor:root')?.detail).toContain('ai-hub advisor enroll');
    expect(rows[0].detail).toContain('advisor hermes-advisor: inscrito e inerte');
    for (const capability of ['repo_read', 'issue_create', 'issue_note', 'execution_request']) {
      expect(rows[0].detail).toContain(`${capability}: desactivada (falta la verificación de aislamiento`);
    }
    expect(JSON.stringify(rows)).not.toContain(SENTINEL);
  });

  it('una clave ausente se nombra con la acción, sin imprimir ningún valor', async () => {
    await advisorProfile('hermes-advisor', `DISCORD_BOT_TOKEN=${SENTINEL}\n`);
    const rows = await advisorDoctor(h.root, await manifest(), home, CURRENT);
    const env = rows.find((row) => row.id === 'advisor:env');
    expect(env?.ok).toBe(false);
    expect(env?.detail).toContain('falta DISCORD_ALLOWED_USERS, DISCORD_ALLOWED_CHANNELS · ai-hub advisor enroll');
    expect(JSON.stringify(rows)).not.toContain(SENTINEL);
  });

  it('declarado en manifest.advisor sin perfil: falla nombrando ai-hub advisor enroll; sin declarar ni inscrito, nada', async () => {
    expect(await advisorDoctor(h.root, await manifest(), home, CURRENT)).toEqual([]);
    await fs.appendFile(path.join(h.root, 'manifest.yaml'), 'advisor:\n  profile: pepito\n');
    const rows = await advisorDoctor(h.root, await manifest(), home, CURRENT);
    expect(rows).toEqual([
      { id: 'advisor', ok: false, detail: `advisor pepito declarado en manifest.advisor y sin perfil en ${path.join(home, 'profiles', 'pepito')}: ai-hub advisor enroll` },
    ]);
  });

  it('ai-hub doctor imprime las filas del advisor y nunca el token centinela', async () => {
    await advisorProfile('hermes-advisor', `DISCORD_BOT_TOKEN=${SENTINEL}\nDISCORD_ALLOWED_USERS=1\nDISCORD_ALLOWED_CHANNELS=2\n`);
    vi.stubEnv('HERMES_HOME', home);
    const result = await h.cli(['doctor']);
    expect(result.out).toContain('inscrito e inerte');
    expect(result.out).toContain('execution_request: desactivada');
    expect(`${result.out}\n${result.err}`).not.toContain(SENTINEL);
  }, 60_000);
});
