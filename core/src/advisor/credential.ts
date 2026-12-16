import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDotenv } from '../env/dotenv.js';

/**
 * Credencial del tracker del advisor por proyecto (hermes-advisor › Advisor credentials and storage are separate from
 * control; advisor-shared-token-and-codex-init D1). Es una copia automática del token del tracker del proyecto o un
 * token propio entrado por `--tracker-token-stdin`. La fuente de verdad del token del proyecto es `.ai-hub/.env`;
 * `advisor enroll` (y `--check`) lo leen en memoria para copiar o comparar, y los comandos de runtime (`draft`,
 * `confirm`) nunca cargan ese archivo: usan solo esta copia. Vive en el `.env` del perfil del advisor, con las claves
 * `AI_HUB_TRACKER_URL_<ID>` y `AI_HUB_TRACKER_TOKEN_<ID>`; `<ID>` es el id del proyecto en mayúsculas con `-` → `_`.
 * Los ids cumplen `^[a-z][a-z0-9-]*import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDotenv } from '../env/dotenv.js';

, así que la correspondencia es inyectiva. El valor nunca se imprime.
 */

export function credentialKeys(projectId: string): { url: string; token: string } {
  const id = projectId.toUpperCase().replace(/-/g, '_');
  return { url: `AI_HUB_TRACKER_URL_${id}`, token: `AI_HUB_TRACKER_TOKEN_${id}` };
}

export function advisorEnvFile(home: string, profile: string): string {
  return path.join(home, 'profiles', profile, '.env');
}

/** Valores del `.env` del advisor (vacío si no existe o no se puede leer). */
export async function readAdvisorEnv(home: string, profile: string): Promise<Record<string, string>> {
  return fs.readFile(advisorEnvFile(home, profile), 'utf8').then(parseDotenv, () => ({}));
}

export interface AdvisorCredential {
  url: string;
  token: string;
}

/** Credencial de este proyecto en el ámbito del advisor, o `null` si falta alguna de las dos claves. */
export function advisorCredential(env: Record<string, string>, projectId: string): AdvisorCredential | null {
  const keys = credentialKeys(projectId);
  const url = env[keys.url]?.trim();
  const token = env[keys.token]?.trim();
  return url && token ? { url: url.replace(/\/+$/, ''), token } : null;
}
