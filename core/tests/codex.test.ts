import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkAgentCapabilities } from '../src/agents/doctor.js';
import { runCli } from '../src/cli/run.js';
import type { CliIO } from '../src/cli/types.js';
import { writeInventory } from '../src/manifest/manifest.js';
import { loadSyncConfig } from '../src/sync/config.js';
import { renderAll, renderCodexHooks } from '../src/sync/render.js';
import { runSync } from '../src/sync/sync.js';
import { ALL_TOOL_IDS, SELECTABLE_TOOL_IDS, TOOL_IDS } from '../src/sync/targets.js';
import { listProposals } from '../src/writes/proposals.js';
import { seedFixture } from './fixtures.js';
import { fakeRunner } from './speckit-fake.js';

/** Destino Codex (4.78–4.81, R-089, R-090): proyección, TOML, regresión de los cinco destinos y hooks verificados. */

/** Huella de lo que generan los cinco destinos con el código anterior a Codex (medida antes del cambio). */
const FIVE_TARGET_BASELINE = { files: 64, sha256: '6a5a5a8069031ea0b12edeaa19ffa7aa44d8bb0cbc96237374287e57b9094dd5' };

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-codex-'));
  await seedFixture(root);
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function withCodex(skill = true): Promise<void> {
  const file = path.join(root, 'manifest.yaml');
  const manifest = parse(await fs.readFile(file, 'utf8')) as { targets: string[]; skills: { source: string; publish: string[] } };
  manifest.targets = [...manifest.targets, 'codex'];
  // Una skill de proyecto, para comprobar que llega a `.agents/skills`.
  if (skill) {
  const skillDir = path.join(root, ...manifest.skills.source.split('/'), 'demo-codex');
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: demo-codex\ndescription: Skill de prueba para el destino Codex.\n---\n\n# Demo\n\nCuerpo.\n');
  manifest.skills.publish = [...manifest.skills.publish, 'demo-codex'];
  }
  await fs.writeFile(file, stringify(manifest));
  await writeInventory(root);
}

async function cli(argv: string[]): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const io: CliIO = { out: (line) => out.push(line), err: (line) => out.push(line) };
  const code = await runCli(argv, { cwd: root, io, exec: fakeRunner().run });
  return { code, out: out.join('\n') };
}

describe('regresión de los cinco destinos existentes (4.80)', () => {
  it('declarar codex no cambia ni un byte de lo que generan los cinco destinos', async () => {
    // La huella fijada antes de Codex (FIVE_TARGET_BASELINE) dejó de servir cuando el texto de la regla generada
    // cambió por la corrección de los umbrales de delegación; la invariante que exige R-089 es esta: los archivos
    // de los cinco destinos son idénticos con y sin el destino codex declarado.
    await writeInventory(root);
    const five = await renderAll(root, await loadSyncConfig(root));
    await withCodex(false);
    const six = await renderAll(root, await loadSyncConfig(root));
    expect([...five.keys()].length).toBe(FIVE_TARGET_BASELINE.files);
    for (const [rel, file] of five) {
      expect(six.get(rel)?.content, rel).toBe(file.content);
    }
    expect([...six.keys()].filter((rel) => !five.has(rel)).every((rel) => rel.startsWith('.agents/') || rel.startsWith('.codex/') || rel === 'AGENTS.md')).toBe(true);
  });

  it('codex es opt-in: init y el asistente siguen eligiendo los cinco destinos por defecto', () => {
    expect([...TOOL_IDS]).toEqual(['claude', 'opencode', 'pi', 'cursor', 'copilot']);
    expect(ALL_TOOL_IDS).toContain('codex');
    // advisor-shared-token-and-codex-init 6.2: el menú ofrece codex (desmarcado; ver assistant.test.ts).
    expect([...SELECTABLE_TOOL_IDS]).toEqual([...TOOL_IDS, 'codex']);
  });
});

describe('proyección de Codex (4.78, R-089)', () => {
  it('skills en .agents/skills, agentes TOML en .codex/agents y región de AGENTS.md nuevo, todo en el lock', async () => {
    await withCodex();
    const result = await runSync(root, { check: false });
    expect(result.pending).toEqual([]);
    const lock = JSON.parse(await fs.readFile(path.join(root, 'sync.lock.json'), 'utf8')) as { files: Record<string, { region?: string }> };
    const files = Object.keys(lock.files);
    expect(files).toContain('.agents/skills/demo-codex/SKILL.md');
    expect(files.some((file) => file.startsWith('null/'))).toBe(false);
    expect(files.filter((file) => file.startsWith('.codex/agents/') && file.endsWith('.toml')).length).toBeGreaterThan(0);
    expect(lock.files['AGENTS.md']?.region).toBe('ai-hub');
    const agentsMd = await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('## Contrato de cierre');
    expect(agentsMd).toContain('## Delegación');
  });

  it('un AGENTS.md ajeno existente no se edita: queda una propuesta', async () => {
    await withCodex();
    const foreign = '# Instrucciones del equipo\n';
    await fs.writeFile(path.join(root, 'AGENTS.md'), foreign);
    const result = await runSync(root, { check: false });
    expect(await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8')).toBe(foreign);
    expect(result.pending.join('\n')).toContain('AGENTS.md');
    expect((await listProposals(root)).some((proposal) => proposal.capability === 'managed-region')).toBe(true);
  });
});

describe('agentes TOML con capacidades degradadas declaradas (4.79, R-090)', () => {
  it('un revisor de solo lectura se genera en TOML y doctor declara que solo lectura no se aplica', async () => {
    await withCodex();
    await runSync(root, { check: false });
    const toml = await fs.readFile(path.join(root, '.codex', 'agents', 'reviewer-architecture.toml'), 'utf8');
    const values = Object.fromEntries(
      toml
        .split('\n')
        .filter((line) => /^[a-z_]+ = /.test(line))
        .map((line) => [line.slice(0, line.indexOf(' = ')), JSON.parse(line.slice(line.indexOf(' = ') + 3)) as string]),
    );
    expect(values.name).toBe('reviewer-architecture');
    expect(values.description.length).toBeGreaterThan(0);
    expect(values.developer_instructions.length).toBeGreaterThan(20);
    expect(toml).not.toMatch(/sandbox_mode|readonly/);
    const check = await checkAgentCapabilities({ root: null, source: null, agents: ['reviewer-architecture'], targets: ['codex'] });
    expect(JSON.stringify(check)).toContain('no se aplican por archivo de agente');
  });
});

describe('hooks de Codex solo con formato verificado (4.81, R-089)', () => {
  it('sin formato verificado no se escribe ningún hook y doctor declara que Codex no tiene hooks', async () => {
    await withCodex();
    await runSync(root, { check: false });
    await expect(fs.access(path.join(root, '.codex', 'hooks.json'))).rejects.toThrow();
    const doctor = await cli(['doctor']);
    expect(doctor.out).toContain('codex: sin hooks (formato no verificado');
  });

  it('con un formato verificado declarado, se proyecta lo que esa declaración define', async () => {
    await withCodex();
    const out = new Map();
    renderCodexHooks(await loadSyncConfig(root), out, [
      { range: '>=9.9.9', evidence: 'declaración de prueba', path: '.codex/hooks.json', render: (command) => `${JSON.stringify({ pre: command })}\n` },
    ]);
    expect(out.get('.codex/hooks.json')?.content).toContain('npx --no-install ai-hub hook pre');
  });
});

describe('advisor-shared-token-and-codex-init: Codex en el menú de init y en la instalación (6.2, 6.6)', () => {
  /** Instalación real con `init --yes --preset-only` en un directorio propio (sin la semilla del fixture). */
  async function install(extra: string[], profile: string[] = ['--preset-only']): Promise<{ dir: string; code: number; out: string }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-codex-init-'));
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', devDependencies: { typescript: '^5.0.0' } }));
    await fs.writeFile(path.join(dir, 'tsconfig.json'), '{}');
    const out: string[] = [];
    const io: CliIO = { out: (line) => out.push(line), err: (line) => out.push(line) };
    const code = await runCli(['init', '--yes', ...profile, ...extra], { cwd: dir, io, exec: fakeRunner().run });
    return { dir, code, out: out.join('\n') };
  }
  const lockFiles = async (dir: string) => (JSON.parse(await fs.readFile(path.join(dir, 'sync.lock.json'), 'utf8')) as { files: Record<string, { region?: string }> }).files;
  const exists = (file: string) => fs.access(file).then(() => true, () => false);
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('6.2: TOOL_IDS sigue en cinco, init --yes sin --targets elige cinco y no escribe .agents/ ni .codex/', { timeout: 120_000 }, async () => {
    expect([...TOOL_IDS]).toEqual(['claude', 'opencode', 'pi', 'cursor', 'copilot']);
    const run = await install([]);
    dirs.push(run.dir);
    expect(run.code, run.out.slice(-1500)).toBe(0);
    const rc = JSON.parse(await fs.readFile(path.join(run.dir, '.ai-hubrc.json'), 'utf8')) as { targets: string[] };
    expect(rc.targets).toEqual([...TOOL_IDS]);
    expect((parse(await fs.readFile(path.join(run.dir, 'manifest.yaml'), 'utf8')) as { targets: string[] }).targets).toEqual([...TOOL_IDS]);
    expect(await exists(path.join(run.dir, '.agents'))).toBe(false);
    expect(await exists(path.join(run.dir, '.codex'))).toBe(false);
    expect(Object.keys(await lockFiles(run.dir)).some((file) => file.startsWith('.agents/') || file.startsWith('.codex/'))).toBe(false);
  });

  it('6.6: elegir Codex (instalación full) genera .agents/skills, .codex/agents y la región de AGENTS.md en el lock; codex en manifest.targets y .ai-hubrc.json', { timeout: 240_000 }, async () => {
    const full = await install(['--targets', 'claude,codex'], ['--full', '--script', 'sh']);
    dirs.push(full.dir);
    expect(full.code, full.out.slice(-1500)).toBe(0);
    const lock = await lockFiles(full.dir);
    const files = Object.keys(lock);
    expect(files.some((file) => file.startsWith('.agents/skills/') && file.endsWith('/SKILL.md'))).toBe(true);
    expect(files.some((file) => file.startsWith('.codex/agents/') && file.endsWith('.toml'))).toBe(true);
    expect(lock['AGENTS.md']?.region).toBe('ai-hub');
    expect((parse(await fs.readFile(path.join(full.dir, 'manifest.yaml'), 'utf8')) as { targets: string[] }).targets).toEqual(['claude', 'codex']);
    expect((JSON.parse(await fs.readFile(path.join(full.dir, '.ai-hubrc.json'), 'utf8')) as { targets: string[] }).targets).toEqual(['claude', 'codex']);
  });

  it('6.6: los cinco destinos generan los mismos bytes con y sin codex (FIVE_TARGET_BASELINE)', { timeout: 120_000 }, async () => {
    const five = await install([]);
    const six = await install(['--targets', [...TOOL_IDS, 'codex'].join(',')]);
    dirs.push(five.dir, six.dir);
    expect(six.code, six.out.slice(-1500)).toBe(0);
    const lock = await lockFiles(six.dir);
    expect(Object.keys(lock).some((file) => file.startsWith('.codex/agents/'))).toBe(true);
    const fiveLock = await lockFiles(five.dir);
    for (const rel of Object.keys(fiveLock).filter((file) => !file.startsWith('.agents/') && !file.startsWith('.codex/') && file !== 'AGENTS.md')) {
      expect(lock[rel], rel).toBeDefined();
      expect(await fs.readFile(path.join(six.dir, rel)), rel).toEqual(await fs.readFile(path.join(five.dir, rel)));
    }
  });

  it('6.6: init --yes --targets codex sigue como antes: solo, pide un destino con Spec Kit o --no-speckit; con --no-speckit instala codex', { timeout: 120_000 }, async () => {
    const alone = await install(['--targets', 'codex']);
    dirs.push(alone.dir);
    expect(alone.code).not.toBe(0);
    expect(alone.out).toContain('speckit requiere al menos un destino con Spec Kit (claude, opencode, pi, cursor) o speckit.managed: false');
    const run = await install(['--targets', 'codex', '--no-speckit']);
    dirs.push(run.dir);
    expect(run.code, run.out.slice(-1500)).toBe(0);
    expect((JSON.parse(await fs.readFile(path.join(run.dir, '.ai-hubrc.json'), 'utf8')) as { targets: string[] }).targets).toEqual(['codex']);
    expect(await exists(path.join(run.dir, '.codex', 'agents'))).toBe(true);
  });

  it('6.3: doctor con codex declarado añade una fila informativa con sus límites y no cambia el código de salida', { timeout: 120_000 }, async () => {
    const plain = await install([]);
    const withCodexRun = await install(['--targets', [...TOOL_IDS, 'codex'].join(',')]);
    dirs.push(plain.dir, withCodexRun.dir);
    const doctor = async (dir: string) => {
      const out: string[] = [];
      const io: CliIO = { out: (line) => out.push(line), err: (line) => out.push(line) };
      const code = await runCli(['doctor'], { cwd: dir, io, exec: fakeRunner().run });
      return { code, out: out.join('\n') };
    };
    const a = await doctor(plain.dir);
    const b = await doctor(withCodexRun.dir);
    expect(a.out).toContain('5 destinos por defecto (claude, opencode, pi, cursor, copilot) + codex opt-in');
    expect(a.out).not.toContain('targets:codex');
    expect(b.out).toMatch(/targets:codex.*sin hooks, sin Spec Kit.*capacidades de agente no aplicadas/);
    expect(b.code).toBe(a.code);
  });
});

describe('advisor-shared-token-and-codex-init 6.4: el pre-prompt nombra Codex sin pedirle comandos de Spec Kit', () => {
  it('Codex en la lista de clientes (es/en); la frase de Copilot y Codex en las dos lenguas; ninguna línea pide /speckit a Codex', async () => {
    const { PRE_PROMPT } = await import('../src/cli/preprompt.js');
    expect(PRE_PROMPT).toContain('(Claude Code, OpenCode, Pi, Cursor, Copilot o Codex)');
    expect(PRE_PROMPT).toContain('(Claude Code, OpenCode, Pi, Cursor, Copilot or Codex)');
    expect(PRE_PROMPT).toContain('En Copilot y Codex no hay comandos de Spec Kit: los pasos 4 y 5 se ejecutan en otro cliente o\npor la CLI.');
    expect(PRE_PROMPT).toContain('Copilot and Codex have no Spec Kit commands: run steps 4 and 5 in another client or through the\nCLI.');
    for (const line of PRE_PROMPT.split('\n')) {
      if (line.includes('/speckit')) {
        expect(line, line).not.toMatch(/codex/i);
      }
    }
  });
});
