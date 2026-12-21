import { describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { HARNESS_DECLARATIONS, selectHarness, type DiscoveryDeps, type HarnessDeclaration } from '../src/runner/discovery.js';

/**
 * issue-driven-orchestration 1.5: la invocación con escritura se declara solo donde se midió (Claude Code 2.1.351,
 * findings 2.6 bis). Una etapa que escribe descarta con `write_unverified` a todo harness sin ella; la invocación de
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

  it('la escritura se juzga con su rango medido: 2.1.330 no escribe', async () => {
    const selection = await selectHarness(HARNESS_DECLARATIONS, host({ claude: '2.1.330 (Claude Code)' }), ['claude'], 'write');
    expect(selection.selected).toBeNull();
    expect(selection.skipped[0].reason).toContain('fuera del rango 2.1.351–2.1.351');
  });

  it('argumentos de escritura medidos: acceptEdits, Bash solo para Spec Kit y git add/commit/status, nunca push; la lectura no cambia', () => {
    const claude = HARNESS_DECLARATIONS.find((item) => item.id === 'claude')!;
    const write = claude.write!.build('TAREA');
    expect(write.slice(0, 4)).toEqual(['-p', 'TAREA', '--permission-mode', 'acceptEdits']);
    expect(write).toContain('Bash(git commit:*)');
    expect(write.join(' ')).not.toMatch(/push|bypassPermissions|dangerously/);
    expect(claude.write!.evidence).toContain('2.6 bis');
    expect(claude.headless!.build('TAREA')).toEqual(['-p', 'TAREA', '--output-format', 'json']);
    expect(claude.version.range).toEqual({ min: '2.1.330', max: '2.1.330' });
    for (const id of ['codex', 'opencode']) {
      expect(HARNESS_DECLARATIONS.find((item) => item.id === id)?.write ?? null).toBeNull();
    }
  });
});
