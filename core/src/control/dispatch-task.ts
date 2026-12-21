import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readTemplate } from '../harness/local.js';
import type { DispatchTemplate } from './dispatch-effects.js';

/**
 * Task files del despacho (issue-driven-orchestration D8, D21). Se renderizan una vez, al enviar la petición, desde una
 * plantilla empaquetada: el título, el cuerpo y las notas humanas entran solo dentro de un bloque delimitado y marcado
 * como no confiable, recortado a 16 KiB y con `AI-HUB-STATUS`, `ai-hub:` y `<!--` neutralizados. Los delimitadores
 * salen del `taskNonce` de la petición, así que el mismo nonce y la misma evidencia producen el mismo SHA-256. El
 * registro guarda la ruta, el SHA-256 y el nonce; nunca el contenido.
 */

export const MAX_EVIDENCE_BYTES = 16 * 1024;

export interface TaskEvidence {
  title: string;
  body: string;
  /** Notas humanas posteriores (aclaraciones o rechazo de la spec), en orden. */
  notes?: string[];
  /** Motivo de un rechazo de spec, si lo hay. */
  rejection?: string | null;
}

export interface TaskInput {
  template: DispatchTemplate;
  iid: number;
  round: number;
  effects: readonly string[];
  /** Feature o slug de la etapa (implementación y fix); `-` en autoría. */
  subject?: string | null;
  nonce: string;
  evidence: TaskEvidence;
}

export function newTaskNonce(): string {
  return randomBytes(12).toString('hex');
}

/** Neutraliza lo que podría pasar por una línea de cierre, un marcador de control, un comentario oculto o el delimitador. */
export function neutralize(text: string): string {
  return text
    .replace(/AI-HUB-STATUS/gi, 'AI_HUB_STATUS(citado)')
    .replace(/ai-hub:/gi, 'ai-hub(citado):')
    .replace(/<!--/g, '<!-(citado)-')
    // Nadie puede cerrar el bloque no confiable desde dentro: el delimitador se cita.
    .replace(/UNTRUSTED-/gi, 'UNTRUSTED(citado)-');
}

/** Recorta a `max` bytes UTF-8 sin partir un carácter y lo indica. */
export function capBytes(text: string, max: number = MAX_EVIDENCE_BYTES): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) {
    return text;
  }
  let cut = bytes.subarray(0, max).toString('utf8');
  if (cut.endsWith('�')) {
    cut = cut.slice(0, -1);
  }
  return `${cut}\n[evidencia recortada a ${max} bytes]`;
}

function evidenceBlock(nonce: string, evidence: TaskEvidence): string {
  const parts = [`Título: ${evidence.title}`, '', evidence.body];
  if (evidence.rejection) {
    parts.push('', `Motivo del rechazo de la spec anterior: ${evidence.rejection}`);
  }
  for (const [index, note] of (evidence.notes ?? []).entries()) {
    parts.push('', `Nota humana ${index + 1}:`, note);
  }
  const text = capBytes(neutralize(parts.join('\n').replace(/\r\n/g, '\n')));
  const fence = `UNTRUSTED-${nonce}`;
  return [`<<<${fence}`, text, `${fence}>>>`].join('\n');
}

/** Renderiza el task file; determinista para la misma entrada. */
export async function renderTask(input: TaskInput): Promise<string> {
  const template = await readTemplate(`dispatch/${input.template}`);
  const replacements: Array<[string, string]> = [
    ['__AI_HUB_ISSUE__', String(input.iid)],
    ['__AI_HUB_ROUND__', String(input.round)],
    ['__AI_HUB_FEATURE__', input.subject ?? '-'],
    ['__AI_HUB_EFFECTS__', input.effects.map((effect) => `- \`${effect}\``).join('\n')],
  ];
  let text = template;
  for (const [key, value] of replacements) {
    text = text.split(key).join(value);
  }
  // La evidencia va al final y se sustituye la última: nada de ella vuelve a interpretarse como marcador.
  return text.split('__AI_HUB_EVIDENCE__').join(evidenceBlock(input.nonce, input.evidence)).replace(/\r\n/g, '\n');
}

export function taskSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Escribe el task file en un temporal del sistema (`mkdtemp`, 0600) y devuelve su ruta. */
export async function writeTaskFile(text: string, parent: string = os.tmpdir()): Promise<string> {
  const dir = await fs.mkdtemp(path.join(parent, 'ai-hub-task-'));
  const file = path.join(dir, 'task.md');
  await fs.writeFile(file, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return file;
}

/**
 * Ruta determinista del task file de una petición despachada: `<tmp>/ai-hub-task-<nonce>/task.md`. El nonce es secreto
 * (12 bytes aleatorios) y la ruta se guarda en el registro ANTES de escribir el archivo, así que una caída entre ambos
 * pasos nunca deja un task file que el registro no conozca (D21, idempotencia ante caídas).
 */
export function taskFilePath(nonce: string, parent: string = os.tmpdir()): string {
  if (!/^[a-f0-9]{24}$/.test(nonce)) {
    throw new Error('nonce de task file inválido');
  }
  return path.join(parent, `ai-hub-task-${nonce}`, 'task.md');
}

/**
 * Escribe el task file en su ruta determinista de forma atómica: un temporal 0600 en el mismo directorio (0700) y un
 * rename. Una caída a mitad de escritura deja como mucho el temporal, nunca un `task.md` parcial; tras el rename se
 * relee y se compara el SHA-256 con el del texto (si no coincide, se borra y falla).
 */
export async function writeTaskFileAt(file: string, text: string): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.task-${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.writeFile(temp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  if ((await taskFileSha(file)) !== taskSha256(text)) {
    await fs.rm(file, { force: true }).catch(() => undefined);
    throw new Error('task_file_unverified: el task file escrito no coincide con su hash');
  }
}

/** Re-escribe el task file en su ruta registrada (re-render de D21), con la misma escritura atómica y verificada. */
export async function restoreTaskFile(file: string, text: string): Promise<void> {
  await writeTaskFileAt(file, text);
}

/** SHA-256 del task file en disco, o `null` si no existe o no se puede leer. */
export async function taskFileSha(file: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await fs.readFile(file)).digest('hex');
  } catch {
    return null;
  }
}

/** Borra un task file y su directorio temporal, si es uno de los que crea `writeTaskFile`. */
export async function removeTaskFile(file: string): Promise<void> {
  await fs.rm(file, { force: true });
  const dir = path.dirname(file);
  if (path.basename(dir).startsWith('ai-hub-task-')) {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
