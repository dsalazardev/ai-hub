import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 3.21 (R-031, R-032, R-039, R-045, R-105, R-106, R-113, R-114, R-117, R-118): la documentación fija propiedad,
 * sensibilidad, custodia, transacción, límites frente a escritores externos, la matriz de versiones con la reversión no
 * soportada, la recuperación (purge borra el estado duradero) y las verificaciones que siguen pendientes.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const read = (relative: string) => fs.readFile(path.join(ROOT, relative), 'utf8');

describe('documentación de escrituras, custodia y recuperación (3.21)', () => {
  it('SECURITY.md tiene la sección con sus subsecciones y hechos', async () => {
    const text = await read('core/SECURITY.md');
    const start = text.indexOf('## Writes, custody and recovery');
    expect(start).toBeGreaterThan(-1);
    const section = text.slice(start, text.indexOf('\n## ', start + 1));
    for (const heading of ['### Limits against external writers', '### Versions and recovery', '### Pending verification']) {
      expect(section).toContain(heading);
    }
    for (const fact of [
      'core/src/writes/targets.ts',
      'external_write_detected',
      'external_guard_reduced',
      'capture_quota_full',
      'ai-hub captures release',
      'never reported as protected',
      '0.21.0',
      'is not supported',
      '`ai-hub purge` deletes the whole `.ai-hub/`',
      'durable control state',
      'ai-hub locks release',
      'does not demonstrate POSIX permissions',
    ]) {
      expect(section, fact).toContain(fact);
    }
  });

  it('AGENTS.md §9 resume la política y remite a SECURITY.md; el CHANGELOG lleva la matriz de versiones', async () => {
    const agents = await read('AGENTS.md');
    const nine = agents.slice(agents.indexOf('## 9.'), agents.indexOf('## 10.'));
    for (const fact of ['core/src/writes/targets.ts', 'D-65', 'external_write_detected', '0.21.0', '`ai-hub purge`', 'Writes, custody and recovery']) {
      expect(nine, fact).toContain(fact);
    }
    const changelog = await read('CHANGELOG.md');
    const unreleased = changelog.slice(0, changelog.indexOf('\n## 0.17.0'));
    expect(unreleased).toContain('Versión mínima compatible (VMC): 0.18.0');
    expect(unreleased).toContain('no está soportado');
  });
});

describe('C-324-2 — actualizar de 0.17.0 a 0.18.0 deja doctor en 1 hasta aplicar la propuesta D-65', () => {
  const facts = ['`ai-hub doctor` en 1', '`hooks` y `pending`', 'propuesta D-65 de `.claude/settings.json`', '`.ai-hub/runs/control/state/proposals/`', '`ai-hub sync`'];

  it('CHANGELOG › 0.18.0 › Compatibility lo dice con el comando y el archivo', async () => {
    const changelog = await read('CHANGELOG.md');
    const release = changelog.slice(changelog.indexOf('\n## 0.18.0'), changelog.indexOf('\n## 0.17.0'));
    const compatibility = release.slice(release.indexOf('### Compatibility'), release.indexOf('\n### ', release.indexOf('### Compatibility') + 1));
    expect(compatibility).toContain('de 0.17.0 a 0.18.0');
    for (const fact of facts) {
      expect(compatibility, fact).toContain(fact);
    }
  });

  it('core/README.md › Actualización repite la nota', async () => {
    const readme = await read('core/README.md');
    const start = readme.indexOf('## Actualización');
    expect(start).toBeGreaterThan(-1);
    const section = readme.slice(start, readme.indexOf('\n## ', start + 1));
    expect(section).toContain('De 0.17.0 a 0.18.0');
    for (const fact of facts) {
      expect(section, fact).toContain(fact);
    }
  });
});

describe('tracker-project-path 9.1 — README: el proyecto vive en el manifiesto', () => {
  it('fija las filas del .env, el proyecto en manifest.tracker.project, la fuente heredada, set-project y el mínimo', async () => {
    const readme = await read('core/README.md');
    expect(readme).toContain('`.ai-hub/.env` (nunca versionado) lleva `GITLAB_URL` y `GITLAB_TOKEN`.');
    expect(readme).toContain('| `GITLAB_URL`, `GITLAB_TOKEN` | `.ai-hub/.env` (ignorado) | la persona |');
    expect(readme).toContain('| `manifest.tracker.project` | `manifest.yaml` del proyecto (versionado; no es secreto) |');
    expect(readme).toContain('| `tracker` | `tracker set-project <ruta> [--verify]`');
    expect(readme).not.toContain('| `GITLAB_URL`, `GITLAB_TOKEN`, `GITLAB_PROJECT_PATH` |');
    expect(readme).toMatch(/`GITLAB_PROJECT_PATH` en `\.ai-hub\/\.env` se sigue leyendo/);
    const update = readme.slice(readme.indexOf('## Actualización'), readme.indexOf('\n## ', readme.indexOf('## Actualización') + 1));
    expect(update).toContain('**A 0.20.0:** el suelo de compatibilidad sube a 0.20.0.');
    const example = await read('core/engine/templates/env.example');
    expect(example).toContain('manifest.tracker.project');
  });
});

describe('installation-context-and-advisor-write (1.5, 2.5, 7.3)', () => {
  const section = (text: string, heading: string) => {
    const start = text.indexOf(heading);
    expect(start, heading).toBeGreaterThanOrEqual(0);
    return text.slice(start, text.indexOf('\n### ', start + 1));
  };

  it('1.5: la raíz como dato de la instalación, el proyecto movido y bash en Windows', async () => {
    const readme = await read('core/README.md');
    const root = section(readme, '### La raíz es un dato de la instalación');
    for (const fact of ['`--dir` o `AI_HUB_DIR`', 'nunca sale de un\nmensaje de Discord', 'código 2', '`project_mismatch`']) {
      expect(root, fact).toContain(fact);
    }
    expect(root).toContain('**Proyecto movido.**');
    expect(root).toMatch(/fila `root`[\s\S]*`ai-hub control enroll --yes` y\n`ai-hub advisor enroll`/);
    expect(root).toContain('**bash en Windows.**');
    expect(root).toMatch(/Git for Windows/);
    expect(root).toMatch(/nunca pasan por PowerShell/);
  });

  it('2.5: un bot por host, el mismo bot en dos hosts no está soportado y no hay heartbeat (README y CHANGELOG)', async () => {
    const bots = section(await read('core/README.md'), '### Un bot por host');
    expect(bots).toContain('Cada host tiene su propio bot');
    expect(bots).toContain('El mismo bot en dos hosts no está soportado');
    expect(bots).toContain('no hay latido (heartbeat)');
    const changelog = await read('CHANGELOG.md');
    const current = changelog.slice(changelog.indexOf('## 0.21.0'), changelog.indexOf('\n## 0.20.0'));
    expect(current).toContain('Un mismo bot en dos hosts');
    expect(current).toContain('no hay latido (heartbeat)');
  });

  it('7.3: escritura del advisor, la etiqueta local y lo que no significa, el rol de GitLab, la migración y el rollback', async () => {
    const readme = await read('core/README.md');
    const advisor = section(readme, '### Escritura del advisor (0.21.0)');
    for (const fact of [
      // advisor-shared-token-and-codex-init 5.1: «Credencial propia» pasa a «Credencial del tracker» (copia o propio).
      '**Credencial del tracker**',
      '`AI_HUB_TRACKER_TOKEN_<ID>`',
      '`credential_reuse`',
      '`--use-project-token`',
      '`--tracker-token-stdin`',
      'misma identidad',
      'la revocación queda acoplada',
      'no\nes aislamiento',
      '`ai-hub advisor enroll --check`',
      'limitación aceptada',
      '`manifest.advisor.capabilities`',
      '`--accept-shared-user-risk`',
      '**«activo, nivel local, riesgo de usuario compartido\naceptado»**',
      'Esa etiqueta no significa aislamiento',
      '`ai-hub advisor enroll --revoke`',
      '**Rol mínimo en GitLab.**',
      '**Guest**',
      'scope `api`',
      'https://docs.gitlab.com/user/permissions/',
    ]) {
      expect(advisor, fact).toContain(fact);
    }
    expect(advisor).not.toMatch(/nivel local[^.]*\bes aislamiento/);
    expect(advisor).not.toContain('compartirla no está soportado');
    const update = readme.slice(readme.indexOf('## Actualización'), readme.indexOf('\n## ', readme.indexOf('## Actualización') + 1));
    expect(update).toContain('**A 0.21.0:** la versión mínima compatible sube a 0.21.0.');
    expect(update).toMatch(/`ai-hub upgrade`[\s\S]*`ai-hub control enroll --yes`[\s\S]*`ai-hub advisor enroll` no vuelve a pedir el token/);
    expect(update).toContain('Rollback a 0.20.0: quita `advisor.capabilities` del manifiesto, reinstala 0.20.0 y ejecuta\n`ai-hub control enroll --yes`');
  });
});
