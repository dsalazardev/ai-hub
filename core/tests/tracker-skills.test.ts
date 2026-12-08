import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { harnessChildEnv } from '../src/env/exec.js';
import { gitBashCandidates } from '../src/speckit/commands.js';

/**
 * tracker-project-path 8.2 (tracker-integration › Published tracker skills obtain the project through the harness
 * environment): el escaneo del catálogo y la ejecución de las recetas publicadas de `gitlab-workflow`.
 */

const CORE = fileURLToPath(new URL('..', import.meta.url));
const SHARED = path.join(CORE, 'skills', 'shared');
const SET_PROJECT = 'ai-hub tracker set-project <ruta>';

/** Una expansión de shell de una variable del tracker: lo que una receta leería de la shell del agente. */
const TRACKER_VAR = /\$(?:\{|env:)?(GITLAB_URL|GITLAB_TOKEN|GITLAB_PROJECT_PATH)\b/;
const PROJECT_VAR = /\$(?:\{|env:)?GITLAB_PROJECT_PATH\b/;
const BASH_WRAPPER = "ai-hub env exec -- bash -c '";
const PS_WRAPPER = /ai-hub env exec -- (?:powershell|pwsh) -NoProfile -Command '/;
const BASH_GUARD = `: "\${GITLAB_PROJECT_PATH:?falta la ruta del proyecto; ejecuta ${SET_PROJECT}}";`;
const PS_GUARD = `if (-not $env:GITLAB_PROJECT_PATH) { throw "falta la ruta del proyecto; ejecuta ${SET_PROJECT}" };`;

/** Líneas de los bloques de código de un markdown. */
function codeLines(text: string): string[] {
  const lines: string[] = [];
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inside = !inside;
    } else if (inside) {
      lines.push(line);
    }
  }
  return lines;
}

/** Hallazgos del escaneo: cada comando con variables del tracker fuera de un wrapper aceptado, o sin la guarda. */
export function scanRecipes(text: string): string[] {
  const findings: string[] = [];
  for (const line of codeLines(text)) {
    if (!TRACKER_VAR.test(line)) {
      continue;
    }
    const bash = line.includes(BASH_WRAPPER);
    const ps = PS_WRAPPER.test(line);
    if (!bash && !ps) {
      findings.push(`fuera de env exec: ${line.trim()}`);
      continue;
    }
    if (PROJECT_VAR.test(line)) {
      const inner = line.slice(line.indexOf("'") + 1);
      if (!inner.startsWith(bash ? BASH_GUARD : PS_GUARD)) {
        findings.push(`sin la guarda del proyecto: ${line.trim()}`);
      }
    }
  }
  return findings;
}

async function markdownFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await markdownFiles(full)));
    } else if (entry.name.endsWith('.md')) {
      files.push(full);
    }
  }
  return files;
}

describe('8.2 — escaneo del catálogo publicado', () => {
  it('ninguna receta usa variables del tracker fuera de env exec, y las del proyecto llevan la guarda', async () => {
    const findings: string[] = [];
    let recipes = 0;
    for (const file of await markdownFiles(SHARED)) {
      const text = await fs.readFile(file, 'utf8');
      recipes += codeLines(text).filter((line) => TRACKER_VAR.test(line)).length;
      findings.push(...scanRecipes(text).map((finding) => `${path.relative(CORE, file)}: ${finding}`));
    }
    expect(findings).toEqual([]);
    expect(recipes).toBeGreaterThanOrEqual(13);
  });

  it('el escaneo falla con una receta sin wrapper, con una sin guarda y con una guarda que no va primero', () => {
    const block = (line: string): string => `\`\`\`\n${line}\n\`\`\``;
    expect(scanRecipes(block('curl -s -H "PRIVATE-TOKEN: $GITLAB_TOKEN" "$GITLAB_URL/api/v4/user"'))).toHaveLength(1);
    expect(scanRecipes(block(`npx ai-hub env exec -- bash -c 'curl -s "$GITLAB_URL/api/v4/projects/$GITLAB_PROJECT_PATH/issues"'`))).toHaveLength(1);
    expect(
      scanRecipes(block(`npx ai-hub env exec -- pwsh -NoProfile -Command 'Invoke-RestMethod -Uri "$env:GITLAB_URL/api/v4/projects/$env:GITLAB_PROJECT_PATH"; ${PS_GUARD}'`)),
    ).toHaveLength(1);
    expect(scanRecipes(block(`npx ai-hub env exec -- bash -c '${BASH_GUARD} curl -s "$GITLAB_URL/api/v4/projects/$GITLAB_PROJECT_PATH/issues"'`))).toEqual([]);
  });
});

// --- Ejecución de las recetas publicadas ----------------------------------------------------------------------------

function findBash(): string | null {
  const candidates = process.platform === 'win32' ? gitBashCandidates() : ['/bin/bash', 'bash'];
  for (const candidate of candidates) {
    if ((path.isAbsolute(candidate) && !existsSync(candidate)) || spawnSync(candidate, ['-c', 'echo ok'], { encoding: 'utf8' }).stdout?.trim() !== 'ok') {
      continue;
    }
    return candidate;
  }
  return null;
}

/** PowerShell de la plataforma: `powershell` en Windows, `pwsh` donde exista. */
function findPowerShell(): string | null {
  for (const candidate of process.platform === 'win32' ? ['powershell', 'pwsh'] : ['pwsh']) {
    if (spawnSync(candidate, ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' }).status === 0) {
      return candidate;
    }
  }
  return null;
}

const bash = findBash();
const powershell = findPowerShell();
/** Puerta nombrada de D6: la única omisión que añade este cambio (un host sin powershell ni pwsh). */
const hasPowerShell = powershell !== null;

/** El cuerpo entre comillas simples de la receta publicada que sigue a `heading` dentro de la sección `section`. */
async function publishedRecipe(section: string, heading: string, wrapper: RegExp): Promise<string> {
  const text = await fs.readFile(path.join(SHARED, 'gitlab-workflow', 'SKILL.md'), 'utf8');
  const from = text.indexOf(heading, text.indexOf(section));
  const line = codeLines(text.slice(from)).find((candidate) => wrapper.test(candidate));
  if (from < 0 || !line) {
    throw new Error(`receta no encontrada: ${section} › ${heading}`);
  }
  const start = line.search(wrapper) + (wrapper.exec(line)?.[0].length ?? 0);
  return line.slice(start, line.lastIndexOf("'"));
}

const BASH_RECIPE = /ai-hub env exec -- bash -c '/;
const PS_RECIPE = /ai-hub env exec -- powershell -NoProfile -Command '/;

let root: string;
let server: http.Server;
/** Peticiones que recibe el tracker local: ninguna receta toca la red real. */
let requests: string[];

const TRACKER = 'tracker:\n  kind: gitlab\n  urlEnv: GITLAB_URL\n  tokenEnv: GITLAB_TOKEN\n';

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-recipes-'));
  requests = [];
  server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await fs.mkdir(path.join(root, '.ai-hub'), { recursive: true });
  await fs.writeFile(path.join(root, '.ai-hub', '.env'), `GITLAB_URL=http://127.0.0.1:${port}\nGITLAB_TOKEN=glpat-recipe-sentinel\n`, 'utf8');
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function manifest(project?: string): Promise<void> {
  await fs.writeFile(path.join(root, 'manifest.yaml'), `version: 2\n${TRACKER}${project ? `  project: ${project}\n` : ''}`, 'utf8');
}

/** Ejecuta la receta con el entorno que construye `ai-hub env exec` (mismo `harnessChildEnv`) sobre `parent`. */
async function runRecipe(command: string, args: string[], parent: NodeJS.ProcessEnv = process.env): Promise<{ status: number | null; output: string }> {
  const prepared = await harnessChildEnv(root, { ...parent });
  if ('error' in prepared) {
    throw new Error(prepared.error);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env: prepared.env, shell: false });
    let output = '';
    child.stdout.on('data', (chunk) => (output += String(chunk)));
    child.stderr.on('data', (chunk) => (output += String(chunk)));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, output }));
  });
}

describe('8.2 — las recetas publicadas sin proyecto paran antes de cualquier petición', () => {
  it.skipIf(bash === null)('bash: sin proyecto sale distinto de 0 nombrando set-project y no llama a curl', async () => {
    await manifest();
    const inner = await publishedRecipe('## Recetas', 'Issues abiertas del proyecto:', BASH_RECIPE);
    const result = await runRecipe(bash ?? 'bash', ['-c', inner]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(SET_PROJECT);
    expect(requests).toEqual([]);
  });

  it.skipIf(bash === null)('bash: un GITLAB_PROJECT_PATH exportado por la shell del agente no llega a la receta', async () => {
    await manifest();
    const inner = await publishedRecipe('## Recetas', 'Issues abiertas del proyecto:', BASH_RECIPE);
    const result = await runRecipe(bash ?? 'bash', ['-c', inner], { ...process.env, GITLAB_PROJECT_PATH: 'grp/demo' });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(SET_PROJECT);
    expect(requests).toEqual([]);
  });

  it.skipIf(bash === null)('bash: con el proyecto solo en el manifiesto, la petición va a grp%2Fdemo', async () => {
    await manifest('grp/demo');
    const inner = await publishedRecipe('## Recetas', 'Issues abiertas del proyecto:', BASH_RECIPE);
    const result = await runRecipe(bash ?? 'bash', ['-c', inner]);
    expect(result.status, result.output).toBe(0);
    expect(requests).toEqual(['/api/v4/projects/grp%2Fdemo/issues?state=opened&per_page=100']);
  });

  it.skipIf(!hasPowerShell)('PowerShell: sin proyecto lanza el error con set-project antes de la petición', async () => {
    await manifest();
    const inner = await publishedRecipe('## Variante PowerShell', 'Issues abiertas del proyecto:', PS_RECIPE);
    const result = await runRecipe(powershell ?? 'powershell', ['-NoProfile', '-Command', inner]);
    expect(result.status).not.toBe(0);
    // PowerShell parte las líneas largas del error en consola: se compara con los espacios normalizados.
    expect(result.output.replace(/\s+/g, ' ')).toContain(SET_PROJECT);
    expect(requests).toEqual([]);
  });
});
