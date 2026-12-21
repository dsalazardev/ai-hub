import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { CATALOG_INDEX_FILE } from './tests/catalog-index-file.js';

export default defineConfig({
  test: {
    reporters: ['verbose'],
    slowTestThreshold: 3000,
    globalSetup: ['./tests/global-setup.ts'],
    env: {
      AI_HUB_CATALOG_INDEX_FILE: CATALOG_INDEX_FILE,
      // webhook-operativo: `doctor` nunca lee el hogar real de Hermes ni sondea su puerto durante las pruebas.
      HERMES_HOME: path.join(os.tmpdir(), 'ai-hub-test-no-hermes-home'),
      // Locks compartidos (X1) en un directorio de pruebas, nunca en el del usuario real.
      AI_HUB_LOCK_DIR: path.join(os.tmpdir(), 'ai-hub-test-locks'),
    },
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/**/*.test.ts'],
          exclude: [
            'tests/cli.test.ts',
            'tests/pack.test.ts',
            'tests/brand.test.ts',
            'tests/gates.test.ts',
            'tests/install-generic.test.ts',
            'tests/install-angular.test.ts',
            'tests/speckit-preflight.test.ts',
            'tests/speckit-install.test.ts',
            'tests/speckit-real.test.ts',
            'tests/measured-counts.test.ts',
            'tests/speckit-doctor.test.ts',
            'tests/env-contract.test.ts',
            'tests/catalog-integrity.test.ts',
            'tests/gate-hooks.test.ts',
            'tests/consumer-state.test.ts',
            'tests/agent-contract.test.ts',
            'tests/adoption.test.ts',
            // idea-input D9: las sondas de terminal real viven en integration (withPty corta a 45 s; cada it, 90 s).
            'tests/idea-input-pty.test.ts',
            'tests/idea-input-e2e.test.ts',
            // Entrega: cada caso monta un repositorio git real (worktrees, remoto desnudo, push y merge); medido el
            // 2026-12-03, varios casos pasan de 10 s aislados (11,2–17,1 s).
            'tests/delivery.test.ts',
            // issue-driven-orchestration 10.x: cada caso monta un consumidor con repositorio git real, worktrees y el
            // runner en proceso sobre un clon; medido el 2026-12-17, los recorridos pasan de 10 s (7,9–16 s aislados).
            'tests/dispatch-e2e.test.ts',
            'tests/dispatch-engine.test.ts',
            'tests/dispatch-task.test.ts',
            'tests/dispatch-scenarios.test.ts',
            'tests/dispatch-hardening.test.ts',
            // issue-driven-orchestration 12.x: mismos recorridos con git real; medido el 2026-12-18, 6,5–10,1 s aislados.
            'tests/dispatch-regression.test.ts',
          ],
          testTimeout: 10000,
          hookTimeout: 10000,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
      {
        test: {
          name: 'integration',
          include: [
            'tests/cli.test.ts',
            'tests/pack.test.ts',
            'tests/brand.test.ts',
            'tests/gates.test.ts',
            'tests/install-generic.test.ts',
            'tests/install-angular.test.ts',
            'tests/speckit-preflight.test.ts',
            'tests/speckit-install.test.ts',
            'tests/speckit-real.test.ts',
            'tests/measured-counts.test.ts',
            'tests/speckit-doctor.test.ts',
            'tests/env-contract.test.ts',
            'tests/catalog-integrity.test.ts',
            'tests/gate-hooks.test.ts',
            'tests/consumer-state.test.ts',
            'tests/agent-contract.test.ts',
            'tests/adoption.test.ts',
            'tests/idea-input-pty.test.ts',
            'tests/idea-input-e2e.test.ts',
            'tests/delivery.test.ts',
            'tests/dispatch-e2e.test.ts',
            'tests/dispatch-engine.test.ts',
            'tests/dispatch-task.test.ts',
            'tests/dispatch-scenarios.test.ts',
            'tests/dispatch-hardening.test.ts',
            'tests/dispatch-regression.test.ts',
          ],
          testTimeout: 60000,
          hookTimeout: 60000,
          fileParallelism: false,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
});
