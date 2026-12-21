import { describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { HARNESS_DECLARATIONS, selectHarness, type DiscoveryDeps, type HarnessDeclaration } from '../src/runner/discovery.js';

/**
 * issue-driven-orchestration 1.5: la invocación con escritura se declara solo donde se midió (Claude Code 2.1.351 y
 * 2.1.353, findings 2.6 bis y 2.6 quater). Una etapa que escribe descarta con `write_unverified` a todo harness sin ella; la invocación de
 * solo lectura no cambia. Dobles de descubrimiento: ningún harness real.
 */

function host(versions: Record<string, string>): DiscoveryDeps {
  return {
    resolveBinary: async (binary) => (versions[binary] === undefined ? null : `/fake/${binary}`),
    emptyDir: async () => path.join(os.tmpdir(), 'ai-hub-probe-vacio'),
    run: async (command, args) => {
      const id = path.basename(command);
      if (args[0] === '--version') {
        return { exitCode: 0, stdout: versions[id], started: true };
      }
      return { exitCode: 0, stdout: id === 'claude' ? '{"loggedIn": true}' : 'Logged in', started: true };
    },
  };
}

const readOnly = (id: string): HarnessDeclaration => ({
  id,
  binary: id,
  version: { args: ['--version'], evidence: 'doble', parse: (out) => /(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null, range: { min: '1.0.0', max: '9.9.9' } },
  status: { args: ['status'], evidence: 'doble', operable: ({ exitCode }) => exitCode === 0 },
  probe: null,
  headless: { args: ['-p', '<tarea>'], evidence: 'doble', build: (task) => ['-p', task], output: (stdout) => ({ text: stdout, sessionId: null }) },
  session: null,
});

describe('1.5 — invocación con escritura solo donde se midió', () => {
  it('Only read-only invocation measured: write_unverified antes de arrancar y, sin otro, ninguno elegible', async () => {
    const selection = await selectHarness([readOnly('solo-lectura')], host({ 'solo-lectura': '2.0.0' }), ['solo-lectura'], 'write');
    expect(selection.selected).toBeNull();
    expect(selection.skipped).toEqual([{ id: 'solo-lectura', reason: expect.stringContaining('write_unverified') }]);
    // La misma declaración sigue elegible para una etapa de solo lectura.
    expect((await selectHarness([readOnly('solo-lectura')], host({ 'solo-lectura': '2.0.0' }), ['solo-lectura'])).selected?.id).toBe('solo-lectura');
  });

  it('Claude Code 2.1.351 tiene escritura declarada; Codex y OpenCode no', async () => {
    const versions = { claude: '2.1.351 (Claude Code)', codex: 'codex-cli 0.172.0', opencode: 'opencode v2.3.2' };
    const selection = await selectHarness(HARNESS_DECLARATIONS, host(versions), undefined, 'write');
    expect(selection.selected?.id).toBe('claude');
    expect(selection.skipped.map((item) => [item.id, item.reason.split(':')[0]])).toEqual([
      ['codex', 'write_unverified'],
      ['opencode', 'write_unverified'],
    ]);
  });

  it('Claude Code 2.1.353 (extremo medido en 2.6 quater) es elegible para escribir', async () => {
    const selection = await selectHarness(HARNESS_DECLARATIONS, host({ claude: '2.1.353 (Claude Code)' }), ['claude'], 'write');
    expect(selection.selected?.id).toBe('claude');
    expect(selection.selected?.version).toBe('2.1.353');
    expect(selection.skipped).toEqual([]);
  });

  it('la escritura se juzga con su rango medido: 2.1.330 y 2.1.354 no escriben', async () => {
    for (const version of ['2.1.330', '2.1.354']) {
      const selection = await selectHarness(HARNESS_DECLARATIONS, host({ claude: `${version} (Claude Code)` }), ['claude'], 'write');
      expect(selection.selected).toBeNull();
      expect(selection.skipped[0].reason).toContain('fuera del rango 2.1.351–2.1.353');
    }
  });

  it('argumentos de escritura medidos: acceptEdits, Bash solo para Spec Kit y git add/commit/status, nunca push; la lectura no cambia', () => {
    const claude = HARNESS_DECLARATIONS.find((item) => item.id === 'claude')!;
    const write = claude.write!.build('TAREA');
    expect(write.slice(0, 4)).toEqual(['-p', 'TAREA', '--permission-mode', 'acceptEdits']);
    expect(write).toContain('Bash(git commit:*)');
    // 2.6 ter/quater: en Windows, 2.1.353 elige PowerShell si está disponible; se deshabilita para forzar Bash.
    const disallowed = write.indexOf('--disallowedTools');
    expect(disallowed).toBeGreaterThan(write.indexOf('--allowedTools'));
    expect(write.slice(disallowed, disallowed + 2)).toEqual(['--disallowedTools', 'PowerShell']);
    expect(write.slice(-2)).toEqual(['--output-format', 'json']);
    expect(write.filter((arg) => /PowerShell\(/.test(arg))).toEqual([]);
    expect(claude.write!.args).toEqual(claude.write!.build('<tarea>'));
    expect(write.join(' ')).not.toMatch(/push|bypassPermissions|dangerously|ai-hub/);
    expect(claude.write!.range).toEqual({ min: '2.1.351', max: '2.1.353' });
    expect(claude.write!.evidence).toContain('2.6 bis');
    expect(claude.write!.evidence).toContain('2.6 quater');
    expect(claude.headless!.build('TAREA')).toEqual(['-p', 'TAREA', '--output-format', 'json']);
    expect(claude.version.range).toEqual({ min: '2.1.330', max: '2.1.330' });
    for (const id of ['codex', 'opencode']) {
      expect(HARNESS_DECLARATIONS.find((item) => item.id === id)?.write ?? null).toBeNull();
    }
  });
});
