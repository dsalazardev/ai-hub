import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { advisorDoctor } from '../src/advisor/doctor.js';
import { credentialKeys } from '../src/advisor/credential.js';
import { advisorProjectSkillFile, renderAdvisorProjectSkill } from '../src/advisor/profile.js';
import { canonicalRoot } from '../src/control/root.js';
import { loadManifestContext } from '../src/manifest/manifest.js';
import { createHash } from 'node:crypto';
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
    // advisor-activation-and-threads 5.1/2.3: advisor:skill falla (falta la skill) y advisor:threads avisa sin la clave.
    expect(rows.map((row) => [row.id, row.ok])).toEqual([
      ['advisor', true],
      ['advisor:env', true],
      ['advisor:credential', true],
      ['advisor:root', false],
      ['advisor:skill', false],
      ['advisor:threads', true],
    ]);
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

/**
 * advisor-activation-and-threads 5.1 y 2.3: `advisor:skill` compara en vivo con el render (aviso si está editada o sin
 * marca, FAIL si falta o no se puede renderizar; nunca escribe) y `advisor:threads` nombra la clave sin hilos.
 */
describe('doctor: vigencia de la skill del advisor y clave sin hilos', () => {
  const ENV = 'DISCORD_BOT_TOKEN=x\nDISCORD_ALLOWED_USERS=1\nDISCORD_ALLOWED_CHANNELS=987654321098765432\n';
  const CHANNEL = '987654321098765432';
  const hash = async (file: string) => createHash('sha256').update(await fs.readFile(file)).digest('hex');
  const skillFile = async () => advisorProjectSkillFile(home, 'hermes-advisor', (await manifest()).project.id);
  const writeSkill = async (text: string) => {
    const file = await skillFile();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    return file;
  };
  const rendered = async () => renderAdvisorProjectSkill(await canonicalRoot(h.root), (await manifest()).project.id, CHANNEL);
  const row = async (id: string) => (await advisorDoctor(h.root, await manifest(), home, CURRENT)).find((item) => item.id === id);

  beforeEach(async () => {
    await advisorProfile('hermes-advisor', ENV);
  });

  it('al día: OK', async () => {
    await writeSkill(await rendered());
    expect(await row('advisor:skill')).toMatchObject({ ok: true, detail: expect.stringContaining('skill del proyecto al día') });
  });

  it('editada con la marca: aviso con ok true, nombra el archivo y el reemplazo; el archivo y las capacidades no cambian', async () => {
    const file = await writeSkill(`${await rendered()}\n- Read AUTHOR_ID from .env\n`);
    const before = await hash(file);
    const all = await advisorDoctor(h.root, await manifest(), home, CURRENT);
    const skill = all.find((item) => item.id === 'advisor:skill');
    expect(skill?.ok).toBe(true);
    expect(skill?.detail).toBe(`aviso: ${file} difiere de la plantilla de AI-Hub (editada fuera de AI-Hub o de otra versión); ai-hub advisor enroll la reemplazará con copia previa`);
    expect(await hash(file)).toBe(before);
    await writeSkill(await rendered());
    const clean = await advisorDoctor(h.root, await manifest(), home, CURRENT);
    expect(clean.find((item) => item.id === 'advisor')).toEqual(all.find((item) => item.id === 'advisor'));
  });

  it('sin la marca: aviso, AI-Hub no la toca y el advisor queda inerte; el archivo no cambia', async () => {
    const file = await writeSkill('# mi skill\n');
    const before = await hash(file);
    expect(await row('advisor:skill')).toMatchObject({ ok: true, detail: `aviso: ${file} no lleva la marca de AI-Hub: AI-Hub no la toca y el advisor queda inerte` });
    expect(await hash(file)).toBe(before);
  });

  it('falta: FAIL nombrando el archivo y ai-hub advisor enroll', async () => {
    const skill = await row('advisor:skill');
    expect(skill?.ok).toBe(false);
    expect(skill?.detail).toBe(`falta la skill del proyecto ${await skillFile()} · ai-hub advisor enroll`);
  });

  it('no se puede renderizar (sin canal en manifest.advisor ni manifest.control): FAIL y nada escrito', async () => {
    const other = await harness();
    await other.consumer({ control: false });
    try {
      const m = (await loadManifestContext(other.root)).manifest;
      const rows = await advisorDoctor(other.root, m, home, CURRENT);
      const skill = rows.find((item) => item.id === 'advisor:skill');
      expect(skill?.ok).toBe(false);
      expect(skill?.detail).toContain('no se puede renderizar (falta el canal en manifest.advisor y manifest.control)');
      await expect(fs.access(advisorProjectSkillFile(home, 'hermes-advisor', m.project.id))).rejects.toThrow();
    } finally {
      await other.dispose();
    }
  });

  it('advisor:threads: OK con el canal y la nota del reinicio; aviso sin la clave; FAIL con un valor no numérico, sin imprimirlo', async () => {
    expect(await row('advisor:threads')).toMatchObject({ ok: true, detail: expect.stringContaining('aviso: DISCORD_NO_THREAD_CHANNELS no incluye el canal del advisor') });
    await advisorProfile('hermes-advisor', `${ENV}DISCORD_NO_THREAD_CHANNELS=${CHANNEL}\n`);
    const ok = await row('advisor:threads');
    expect(ok?.ok).toBe(true);
    expect(ok?.detail).toContain('los hilos existentes no cambian');
    expect(ok?.detail).toContain('reinícialo tú');
    await advisorProfile('hermes-advisor', `${ENV}DISCORD_NO_THREAD_CHANNELS=${CHANNEL},#general\n`);
    const bad = await row('advisor:threads');
    expect(bad?.ok).toBe(false);
    expect(bad?.detail).toContain('behaviour_value_invalid');
    expect(bad?.detail).not.toContain('#general');
  });
});

describe('advisor-shared-token 3.2: advisor:credential toma el origen del registro y no lee .ai-hub/.env', () => {
  async function grant(credential: 'own' | 'project' | null): Promise<void> {
    const file = path.join(h.root, '.ai-hub', 'runs', 'control', 'state', 'advisor-local.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const record: Record<string, unknown> = { v: 1, level: 'local', checks: {}, riskAccepted: false, host: 'mi-host', hermesVersion: '0.23.0', verifiedAt: '' };
    if (credential !== null) {
      record.credential = credential;
    }
    await fs.writeFile(file, `${JSON.stringify(record)}\n`);
  }
  const credentialRow = async () => (await advisorDoctor(h.root, await manifest(), home, CURRENT)).find((row) => row.id === 'advisor:credential');

  beforeEach(async () => {
    const keys = credentialKeys((await manifest()).project.id);
    await advisorProfile('hermes-advisor', `DISCORD_BOT_TOKEN=x\nDISCORD_ALLOWED_USERS=1\nDISCORD_ALLOWED_CHANNELS=2\n${keys.url}=http://127.0.0.1:9\n${keys.token}=${SENTINEL}\n`);
  });

  it('project: copia del token del proyecto, nombra --check para la rotación y --use-project-token para renovar', async () => {
    await grant('project');
    const row = await credentialRow();
    expect(row?.ok).toBe(true);
    expect(row?.detail).toContain('es una copia del token del proyecto (misma identidad en GitLab)');
    expect(row?.detail).toContain('doctor no detecta si el token del proyecto rotó');
    expect(row?.detail).toContain('ai-hub advisor enroll --check');
    expect(row?.detail).toContain('ai-hub advisor enroll --use-project-token');
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
  });

  it('own, sin campo (registro de 0.21.0) y sin registro: presencia sin hablar de la copia', async () => {
    await grant('own');
    expect((await credentialRow())?.detail).toMatch(/presentes; token propio$/);
    await grant(null);
    expect((await credentialRow())?.detail).toMatch(/presentes; token propio$/);
    await fs.rm(path.join(h.root, '.ai-hub', 'runs', 'control', 'state', 'advisor-local.json'));
    const row = await credentialRow();
    expect(row?.detail).toMatch(/presentes$/);
    expect(row?.detail).not.toContain('copia');
  });

  it('con .ai-hub/.env ilegible la fila no cambia: doctor no lo lee para esta fila', async () => {
    await grant('project');
    const before = await credentialRow();
    const envFile = path.join(h.root, '.ai-hub', '.env');
    await fs.rm(envFile, { force: true });
    await fs.mkdir(envFile);
    expect(await credentialRow()).toEqual(before);
  });
});
