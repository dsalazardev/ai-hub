import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { STATE_DIR } from '../harness/state-store.js';
import { transactWrite } from '../writes/transaction.js';
import { LIMITS } from './client.js';

/**
 * Límite de escrituras del advisor por proyecto entre procesos (installation-context-and-advisor-write D11; hermes-advisor
 * › Advisor writes are rate limited per project across processes): 10 por hora. Solo marcas de tiempo, en
 * `advisor-writes.<proyecto>.json` del estado duradero y bajo su lock. Una escritura reserva su plaza antes de consumir el
 * borrador; si algo la rechaza después, la reserva se libera y el borrador sigue sin usar.
 */

export const WINDOW_MS = 3_600_000;

interface RateDocument {
  v: 1;
  writes: Array<{ id: string; ts: number }>;
}

export function rateFile(root: string, project: string): string {
  return path.join(root, ...STATE_DIR.split('/'), `advisor-writes.${project}.json`);
}

function parse(text: string | null): RateDocument {
  if (text === null) {
    return { v: 1, writes: [] };
  }
  try {
    const data = JSON.parse(text) as Partial<RateDocument>;
    return { v: 1, writes: Array.isArray(data.writes) ? data.writes.filter((item) => typeof item?.ts === 'number' && typeof item?.id === 'string') : [] };
  } catch {
    // Un archivo corrupto no puede abrir el límite: se trata como lleno hasta que la persona lo revise.
    return { v: 1, writes: Array.from({ length: LIMITS.writesPerHour }, (_, index) => ({ id: `corrupt-${index}`, ts: Number.MAX_SAFE_INTEGER })) };
  }
}

async function update(root: string, project: string, change: (doc: RateDocument) => RateDocument): Promise<void> {
  const file = rateFile(root, project);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const result = await transactWrite({ root, file, module: 'advisor/rate.ts', capture: false, transform: (current) => `${JSON.stringify(change(parse(current)))}\n` });
  if (result.status === 'stopped') {
    throw new Error(`${path.basename(file)}: escritura detenida (${result.reason}): ${result.detail}`);
  }
}

/** Reserva atómica de una plaza (o `null` si la ventana está llena). */
export async function reserveWrite(root: string, project: string, now: number): Promise<string | null> {
  const id = randomBytes(6).toString('hex');
  let reserved = false;
  await update(root, project, (doc) => {
    const recent = doc.writes.filter((item) => now - item.ts < WINDOW_MS);
    reserved = recent.length < LIMITS.writesPerHour;
    return { v: 1, writes: reserved ? [...recent, { id, ts: now }] : recent };
  });
  return reserved ? id : null;
}

/** Libera una reserva que no llegó a escribir en el tracker. */
export async function releaseWrite(root: string, project: string, id: string): Promise<void> {
  await update(root, project, (doc) => ({ v: 1, writes: doc.writes.filter((item) => item.id !== id) }));
}
