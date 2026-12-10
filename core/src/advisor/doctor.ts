import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDotenv } from '../env/dotenv.js';
import type { ProjectManifest } from '../manifest/manifest.js';
import { advisorSkillName, profiles } from '../control/profiles.js';
import { installationRoot } from '../control/root.js';
import { shellRow, type ShellHost } from '../control/shell.js';
import { recordedRepo, sameRoot } from '../control/unenroll.js';
import { ACTIVE_LABEL, advisorCapabilities, statusText } from './capabilities.js';
import { ADVISOR_KEYS } from './cli.js';
import { advisorCredential, credentialKeys } from './credential.js';
import { ADVISOR_ACTION } from './enroll.js';
import { advisorProjectSkillFile } from './profile.js';

/**
 * Filas de `doctor` para el advisor (named-hermes-profiles 8.5; installation-context-and-advisor-write 4.4):
 * - inscrito: raíz registrada en la skill del proyecto, bash, credencial propia por presencia, nivel (activo con la
 *   etiqueta del nivel local, o inerte con la primera condición que falta) y cada capacidad con su motivo; las claves
 *   del `.env` solo por presencia;
 * - declarado en `manifest.advisor` sin perfil: falla nombrando `ai-hub advisor enroll`;
 * - ni declarado ni inscrito: nada.
 * Nunca imprime un valor del `.env`, solo si la clave tiene valor.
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
  shellHost?: ShellHost,
): Promise<AdvisorDoctorRow[]> {
  const profile = profiles(manifest).advisor;
  const dir = path.join(home, 'profiles', profile);
  if (!(await fs.access(dir).then(() => true, () => false))) {
    return manifest.advisor === undefined
      ? []
      : [{ id: 'advisor', ok: false, detail: `advisor ${profile} declarado en manifest.advisor y sin perfil en ${dir}: ${ADVISOR_ACTION}` }];
  }
  const capabilities = await advisorCapabilities(root, current, manifest);
  const env = parseDotenv(await fs.readFile(path.join(dir, '.env'), 'utf8').catch(() => ''));
  const missing = ADVISOR_KEYS.filter((key) => !env[key]);
  const level = capabilities.inert === null ? `${ACTIVE_LABEL} (${capabilities.enabled.join(', ')})` : statusText(capabilities);
  const rows: AdvisorDoctorRow[] = [
    { id: 'advisor', ok: true, detail: [`advisor ${profile}: ${capabilities.inert === null ? 'inscrito' : 'inscrito e inerte'} · nivel: ${level}`, ...capabilities.lines].join('; ') },
    {
      id: 'advisor:env',
      ok: missing.length === 0,
      detail:
        missing.length === 0
          ? `.env del advisor: ${ADVISOR_KEYS.join(', ')} presentes`
          : `.env del advisor (${path.join(dir, '.env')}): falta ${missing.join(', ')} · ${ADVISOR_ACTION}`,
    },
  ];
  const keys = credentialKeys(manifest.project.id);
  // La credencial propia es opcional (el advisor inerte es una instalación válida): se informa sin fallar.
  rows.push({
    id: 'advisor:credential',
    ok: true,
    detail: advisorCredential(env, manifest.project.id) ? `credencial del tracker del advisor: ${keys.url} y ${keys.token} presentes` : `credencial del tracker del advisor: falta (advisor inerte) · ${ADVISOR_ACTION}`,
  });
  const skillFile = advisorProjectSkillFile(home, profile, manifest.project.id);
  const recorded = await recordedRepo(skillFile);
  const canonical = await installationRoot(root);
  if (recorded === null) {
    rows.push({ id: 'advisor:root', ok: false, detail: `root: falta la skill del proyecto skills/${advisorSkillName(manifest.project.id)} · ${ADVISOR_ACTION}` });
  } else if (canonical.ok && recorded.repo !== null && sameRoot(recorded.repo, canonical.root)) {
    rows.push({ id: 'advisor:root', ok: true, detail: `root: ${canonical.root}` });
  } else {
    rows.push({ id: 'advisor:root', ok: false, detail: `root: la skill registra ${recorded.repo ?? '(sin raíz)'} y la raíz actual es ${canonical.ok ? canonical.root : root} · ${ADVISOR_ACTION}` });
  }
  if (shellHost !== undefined) {
    const shell = await shellRow(shellHost);
    rows.push({ id: 'advisor:shell', ok: shell.ok, detail: shell.line });
  }
  return rows;
}
