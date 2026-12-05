import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Guarda de publicación: ningún archivo publicado lleva `\r`. Con `core.autocrlf=true` y sin `.gitattributes`, un
 * checkout en Windows dejó 1097 archivos en CRLF; el hash de la plantilla SOUL.md dejó de estar en SOUL_HISTORY,
 * el shebang de control-poll.sh pasó a `#!/bin/sh\r` y 75 pruebas fallaron. Publicar desde esa copia habría
 * enviado al registro plantillas que cada consumidor ve como editadas. Lee la copia de trabajo (lo que empaqueta
 * `npm pack`), sin red ni tarball.
 */
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Lo que viaja en el paquete (`core/package.json › files`) y los documentos raíz que lo describen. */
const PUBLISHED_TREES = ['core/engine/', 'core/presets/', 'core/skills/', 'core/agents/', 'core/rules/', 'core/schema/'];
const PUBLISHED_FILES = ['core/README.md', 'core/SECURITY.md', 'core/NOTICE.md', 'CHANGELOG.md', 'AGENTS.md', 'manifest.yaml'];
const BINARY = /\.(?:png|jpe?g|gif|ico|webp|woff2?|mp4|pdf)$/i;

function trackedFiles(root: string): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean);
}

function publishedFiles(files: readonly string[]): string[] {
  return files.filter(
    (file) => !BINARY.test(file) && (PUBLISHED_FILES.includes(file) || PUBLISHED_TREES.some((tree) => file.startsWith(tree))),
  );
}

/** Rutas (relativas a `root`) cuyo contenido en disco contiene al menos un `\r`. */
async function filesWithCarriageReturn(root: string, files: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const file of files) {
    const bytes = await fs.readFile(path.join(root, file)).catch(() => null);
    if (bytes !== null && bytes.includes(0x0d)) {
      found.push(file);
    }
  }
  return found;
}

describe('fin de línea LF en lo publicado', () => {
  it('ningún archivo publicado contiene \\r en la copia de trabajo', async () => {
    const files = publishedFiles(trackedFiles(REPO_ROOT));
    // Las plantillas de Hermes, el README del paquete y una skill entran en el recorrido.
    for (const sample of ['core/engine/templates/hermes/SOUL.md', 'core/engine/templates/hermes/control-poll.sh', 'core/README.md']) {
      expect(files).toContain(sample);
    }
    expect(files.some((file) => file.startsWith('core/skills/'))).toBe(true);
    expect(await filesWithCarriageReturn(REPO_ROOT, files)).toEqual([]);
  });

  it('un \\r introducido en una plantilla se detecta nombrando la ruta', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-eol-'));
    try {
      await fs.mkdir(path.join(root, 'core/engine/templates/hermes'), { recursive: true });
      await fs.writeFile(path.join(root, 'core/engine/templates/hermes/control-poll.sh'), '#!/bin/sh\r\nexit 0\r\n');
      await fs.writeFile(path.join(root, 'core/engine/templates/hermes/SOUL.md'), '# limpio\n');
      await fs.writeFile(path.join(root, 'core/engine/templates/logo.png'), Buffer.from([0x0d, 0x0a]));
      const files = publishedFiles([
        'core/engine/templates/hermes/control-poll.sh',
        'core/engine/templates/hermes/SOUL.md',
        'core/engine/templates/logo.png',
      ]);
      expect(files).not.toContain('core/engine/templates/logo.png');
      expect(await filesWithCarriageReturn(root, files)).toEqual(['core/engine/templates/hermes/control-poll.sh']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('.gitattributes fija LF para el repositorio, sin depender de core.autocrlf', async () => {
    const text = await fs.readFile(path.join(REPO_ROOT, '.gitattributes'), 'utf8');
    expect(text.split('\n')).toContain('* text=auto eol=lf');
    for (const pattern of ['*.sh', '*.md', '*.ts']) {
      expect(text.split('\n')).toContain(`${pattern} text eol=lf`);
    }
  });
});
