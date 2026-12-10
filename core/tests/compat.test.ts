import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { Ajv } from 'ajv';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/run.js';
import type { CliIO } from '../src/cli/types.js';
import { writeInventory } from '../src/manifest/manifest.js';
import { checkCompatibility, compatWarning } from '../src/harness/compat.js';
import { updateState } from '../src/harness/state-store.js';
import { seedFixture } from './fixtures.js';
import { fakeRunner } from './speckit-fake.js';

/** 3.26 (R-114, R-106): fuente única de la VMC, aviso antes de escribir y `doctor` sin afirmar recuperación. */

const CORE = path.resolve(__dirname, '..');
const REPO = path.resolve(CORE, '..');
const MINIMUM = (parse(readFileSync(path.join(CORE, 'engine', 'engine.yaml'), 'utf8')) as { compatibility: { minimum: string } }).compatibility.minimum;

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-compat-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Huella sincrónica del árbol (ruta, tamaño, mtime): permite comprobar qué había escrito al emitir el aviso. */
function treeFingerprint(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.git') {
          walk(full);
        }
      } else {
        const stat = statSync(full);
        out.push(`${path.relative(dir, full)}:${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return out.sort();
}

async function cliWatchingWarning(argv: string[]): Promise<{ code: number; out: string; atWarning: string[] | null }> {
  const lines: string[] = [];
  let atWarning: string[] | null = null;
  const io: CliIO = {
    out: (line) => {
      if (atWarning === null && line.startsWith('aviso: versión mínima compatible')) {
        atWarning = treeFingerprint(root);
      }
      lines.push(line);
    },
    err: (line) => lines.push(line),
  };
  const code = await runCli(argv, { cwd: root, io, exec: fakeRunner().run });
  return { code, out: lines.join('\n'), atWarning };
}

describe('versión mínima compatible (3.26)', () => {
  it('upgrade avisa antes de escribir: el árbol está intacto cuando sale el aviso', async () => {
    await seedFixture(root);
    await writeInventory(root);
    const before = treeFingerprint(root);
    const result = await cliWatchingWarning(['upgrade', '--preset-only']);
    expect(result.out).toContain(compatWarning(MINIMUM));
    // installation-context-and-advisor-write 7.1: el aviso nombra el mínimo 0.21.0, advisor.capabilities y la vuelta
    // atrás manual; conserva la regla de tracker.project (0.20.0).
    expect(result.out).toContain('versión mínima compatible 0.21.0');
    expect(result.out).toContain('advisor.capabilities no se lee por debajo de 0.21.0');
    expect(result.out).toContain('tracker.project no se lee por debajo de 0.20.0');
    expect(result.atWarning).toEqual(before);
    expect(treeFingerprint(root)).not.toEqual(before);
  });

  it('install avisa antes de escribir; --dry-run no avisa porque no escribe', async () => {
    await seedFixture(root);
    await writeInventory(root);
    const dry = await cliWatchingWarning(['install', '--no-speckit', '--dry-run']);
    expect(dry.atWarning).toBeNull();
    expect(dry.out).not.toContain('versión mínima compatible');
    const before = treeFingerprint(root);
    const result = await cliWatchingWarning(['install', '--no-speckit']);
    expect(result.atWarning).toEqual(before);
    expect(result.out).toContain(`versión mínima compatible ${MINIMUM}`);
    expect(result.out).toContain(compatWarning(MINIMUM));
    expect(result.out).toContain('tracker.project no se lee por debajo de 0.20.0');
  });

  it('doctor muestra la VMC de engine.yaml y el estado más nuevo encontrado', async () => {
    await seedFixture(root);
    await updateState(root, 'grants', (records) => ({ ...records, g1: { issue: 7 } }));
    const check = await checkCompatibility(root);
    expect(check.detail).toContain(`versión mínima compatible ${MINIMUM}`);
    expect(check.detail).toContain('grants v1');
  });

  it('runs colgantes: doctor los informa sin afirmar que se recuperan', async () => {
    await seedFixture(root);
    await updateState(root, 'execution-index', (records) => ({ ...records, e1: { run: '20260101-000000Z-podado' } }));
    const check = await checkCompatibility(root);
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('1 entrada(s) del índice sin su run (20260101-000000Z-podado)');
    expect(check.detail).toContain('no se recupera');
    expect(check.detail).not.toMatch(/se recuperar[áa]|recuperad[oa]s?\b|restaurad/);
  });

  it('notas de versión, documentación y doctor nombran el mismo mínimo que engine.yaml', () => {
    const docs = ['CHANGELOG.md', 'README.md', 'AGENTS.md', 'core/README.md', 'core/SECURITY.md'];
    const named: Array<{ doc: string; version: string }> = [];
    for (const doc of docs) {
      const full = readFileSync(path.join(REPO, doc), 'utf8');
      // Las notas de versiones anteriores conservan la VMC que tenían al publicarse; manda la entrada actual.
      const text = doc === 'CHANGELOG.md' ? full.slice(0, full.indexOf('\n## ', full.indexOf('\n## ') + 1)) : full;
      for (const match of text.matchAll(/(?:versión mínima compatible|VMC)[^0-9\n]{0,40}(\d+\.\d+\.\d+)/gi)) {
        named.push({ doc, version: match[1] });
      }
    }
    // Las notas de versión deben nombrarla al menos una vez, y nadie puede nombrar otra.
    expect(named.some((item) => item.doc === 'CHANGELOG.md')).toBe(true);
    expect(named.filter((item) => item.version !== MINIMUM)).toEqual([]);
    expect(compatWarning(MINIMUM)).toContain(MINIMUM);
  });
});

describe('mínimo 0.21.0 por advisor.capabilities (installation-context-and-advisor-write 7.1); 0.20.0 por tracker.project', () => {
  const FIXTURE = path.join(__dirname, 'fixtures', 'manifest-schema-0.19.0.json');
  const FIXTURE_020 = path.join(__dirname, 'fixtures', 'manifest-schema-0.20.0.json');

  it('el mínimo es la versión del paquete que introduce advisor.capabilities', () => {
    const pkg = JSON.parse(readFileSync(path.join(CORE, 'package.json'), 'utf8')) as { version: string };
    const lock = JSON.parse(readFileSync(path.join(CORE, 'package-lock.json'), 'utf8')) as { version: string; packages: Record<string, { version?: string }> };
    expect(MINIMUM).toBe('0.21.0');
    expect(pkg.version).toBe(MINIMUM);
    expect(lock.version).toBe(MINIMUM);
    expect(lock.packages[''].version).toBe(MINIMUM);
  });

  it('el schema publicado en 0.19.0 rechaza tracker.project nombrando la propiedad', () => {
    // Fixture: schema/manifest.schema.json de `npm pack @dsalazardev/ai-hub-cli@0.19.0`, idéntico byte a byte a
    // `git show aca0bd9:core/schema/manifest.schema.json` (comparado al crearlo; el repositorio no tiene tags).
    const bytes = readFileSync(FIXTURE);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('1ab27a450a70d2016923be9d294b17771a1c40789a63df93ad27cdb53bd55e81');
    const schema = JSON.parse(bytes.toString('utf8')) as { properties: { tracker: unknown } };
    const ajv = new Ajv({ allErrors: true, strict: false });
    const validate = ajv.compile(schema.properties.tracker as object);
    expect(validate({ kind: 'gitlab', urlEnv: 'GITLAB_URL', tokenEnv: 'GITLAB_TOKEN' })).toBe(true);
    expect(validate({ kind: 'gitlab', urlEnv: 'GITLAB_URL', tokenEnv: 'GITLAB_TOKEN', project: 'grp/demo' })).toBe(false);
    expect(validate.errors?.map((error) => (error.params as { additionalProperty?: string }).additionalProperty)).toContain('project');
  });

  it('el schema publicado en 0.20.0 rechaza advisor.capabilities nombrando la propiedad y acepta el advisor sin ella', () => {
    // Fixture: schema/manifest.schema.json de `npm pack @dsalazardev/ai-hub-cli@0.20.0`, idéntico byte a byte a
    // `git show a3e50e2:core/schema/manifest.schema.json` (comparado al crearlo).
    const bytes = readFileSync(FIXTURE_020);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('234a5f0e1994c41ab76973e20964e53132260e84f5589fe9711cfa540e1bc02f');
    const schema = JSON.parse(bytes.toString('utf8')) as { properties: { advisor: unknown } };
    const ajv = new Ajv({ allErrors: true, strict: false });
    const validate = ajv.compile(schema.properties.advisor as object);
    expect(validate({ profile: 'pepito', channelId: '987654321098765432' })).toBe(true);
    expect(validate({ profile: 'pepito', channelId: '987654321098765432', capabilities: ['issue_create'] })).toBe(false);
    expect(validate.errors?.map((error) => (error.params as { additionalProperty?: string }).additionalProperty)).toContain('capabilities');
  });

  it('doctor nombra el mínimo nuevo con un manifiesto que declara tracker.project', async () => {
    await seedFixture(root);
    const manifest = path.join(root, 'manifest.yaml');
    await fs.appendFile(manifest, 'tracker:\n  kind: gitlab\n  urlEnv: GITLAB_URL\n  tokenEnv: GITLAB_TOKEN\n  project: grp/demo\n');
    const check = await checkCompatibility(root);
    expect(check.detail).toContain('versión mínima compatible 0.21.0');
  });
});
