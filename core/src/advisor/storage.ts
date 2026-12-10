import path from 'node:path';
import { PRIVATE_DIR_ENV, validatePrivateDir, type PrivateStorageHost } from '../writes/private-storage.js';
import { DraftError } from './drafts.js';

/**
 * Almacén de borradores del advisor (installation-context-and-advisor-write D10, decisión OD-3): por defecto
 * `<hermes>/profiles/<advisor>/ai-hub-private/<proyecto>/`; `AI_HUB_PRIVATE_DIR`, si está, lo sustituye (con una
 * subcarpeta por proyecto). Ambos se validan con las reglas del almacenamiento privado: fuera del repositorio, fuera de
 * una carpeta sincronizada y con modo 700 o una lista de acceso de un solo usuario. Nunca dentro del repositorio.
 */

export const ADVISOR_PRIVATE_DIR = 'ai-hub-private';

export function defaultDraftsDir(home: string, profile: string, project: string): string {
  return path.join(home, 'profiles', profile, ADVISOR_PRIVATE_DIR, project);
}

export async function advisorDraftsDir(root: string, home: string, profile: string, project: string, host: PrivateStorageHost): Promise<string> {
  const configured = host.env[PRIVATE_DIR_ENV]?.trim();
  const base = configured ? configured : defaultDraftsDir(home, profile, project);
  const result = await validatePrivateDir(root, base, host, configured ? PRIVATE_DIR_ENV : 'la carpeta privada del advisor');
  if (!result.ok) {
    throw new DraftError('private_storage', `${result.detail}; no se guarda ningún borrador`);
  }
  return configured ? path.join(result.dir, 'advisor-drafts', project) : result.dir;
}
