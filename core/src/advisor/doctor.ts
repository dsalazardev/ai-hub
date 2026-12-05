import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDotenv } from '../env/dotenv.js';
import type { ProjectManifest } from '../manifest/manifest.js';
import { profiles } from '../control/profiles.js';
import { advisorCapabilities } from './capabilities.js';
import { ADVISOR_KEYS } from './cli.js';
import { ADVISOR_ACTION } from './enroll.js';

/**
 * Filas de `doctor` para el advisor (named-hermes-profiles 8.5; hermes-advisor › The advisor declaration holds only its
 * name and channel; host-profiles › The installation is verifiable):
 * - inscrito: inerte, con cada capacidad apagada y la prueba que falta, y las claves del `.env` solo por presencia;
 * - declarado en `manifest.advisor` sin perfil: falla nombrando `ai-hub advisor enroll`;
 * - ni declarado ni inscrito: nada (el advisor no se pidió o quedó pendiente con el nombre de siempre).
 * Nunca lee ni imprime un valor del `.env`, solo si la clave tiene valor.
 */
export interface AdvisorDoctorRow {
  id: string;
  ok: boolean;
  detail: string;
}

export async function advisorDoctor(
  root: string,
  manifest: ProjectManifest,
  home: string,
  current: { host: string; hermesVersion: string | null },
): Promise<AdvisorDoctorRow[]> {
  const profile = profiles(manifest).advisor;
  const dir = path.join(home, 'profiles', profile);
  if (!(await fs.access(dir).then(() => true, () => false))) {
    return manifest.advisor === undefined
      ? []
      : [{ id: 'advisor', ok: false, detail: `advisor ${profile} declarado en manifest.advisor y sin perfil en ${dir}: ${ADVISOR_ACTION}` }];
  }
  const capabilities = await advisorCapabilities(root, current);
  const env = parseDotenv(await fs.readFile(path.join(dir, '.env'), 'utf8').catch(() => ''));
  const missing = ADVISOR_KEYS.filter((key) => !env[key]);
  return [
    { id: 'advisor', ok: true, detail: [`advisor ${profile}: inscrito e inerte`, ...capabilities.lines].join('; ') },
    {
      id: 'advisor:env',
      ok: missing.length === 0,
      detail:
        missing.length === 0
          ? `.env del advisor: ${ADVISOR_KEYS.join(', ')} presentes`
          : `.env del advisor (${path.join(dir, '.env')}): falta ${missing.join(', ')} · ${ADVISOR_ACTION}`,
    },
  ];
}
