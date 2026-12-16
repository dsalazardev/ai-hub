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
import { advisorProjectSkillFile, renderAdvisorProjectSkill } from './profile.js';
import { scriptState } from '../control/scripts.js';
import { mergeBehaviourKey, noThreadNote, NO_THREAD_KEY } from './threads.js';

/**
 * Filas de `doctor` para el advisor (named-hermes-profiles 8.5; installation-context-and-advisor-write 4.4):
 * - inscrito: raíz registrada en la skill del proyecto, bash, credencial del tracker por presencia (con su origen), nivel (activo con la
 *   etiqueta del nivel local, o inerte con la primera condición que falta) y cada capacidad con su motivo; las claves
 *   del `.env` solo por presencia;
 * - declarado en `manifest.advisor` sin perfil: falla nombrando `ai-hub advisor enroll`;
 * - ni declarado ni inscrito: nada.
 * Nunca imprime un valor del `.env`, solo si la clave tiene valor.
 *
 * advisor-activation-and-threads: `advisor:skill` compara en vivo la skill del proyecto con el render (D4: aviso si
 * está editada o sin marca; FAIL solo si falta o no se puede renderizar; nunca escribe) y `advisor:threads` informa la
 * clave sin hilos (D2/D3) y el reinicio del gateway, que hace la persona.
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
  // La credencial es opcional (el advisor inerte es una instalación válida): se informa sin fallar. Solo presencia: el
  // origen sale del registro local y `doctor` nunca lee `.ai-hub/.env` (advisor-shared-token-and-codex-init D4). Limitación
  // aceptada: no sabe si la copia del token del proyecto está desactualizada; eso lo detecta `advisor enroll --check`.
  const present = advisorCredential(env, manifest.project.id) !== null;
  rows.push({
    id: 'advisor:credential',
    ok: true,
    detail: !present
      ? `credencial del tracker del advisor: falta (advisor inerte) · ${ADVISOR_ACTION}`
      : capabilities.source === 'project'
        ? `credencial del tracker del advisor: ${keys.url} y ${keys.token} presentes; es una copia del token del proyecto (misma identidad en GitLab). doctor no detecta si el token del proyecto rotó: ${ADVISOR_ACTION} --check lo compara y ${ADVISOR_ACTION} --use-project-token renueva la copia`
        : `credencial del tracker del advisor: ${keys.url} y ${keys.token} presentes${capabilities.source === 'own' ? '; token propio' : ''}`,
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
  rows.push(await skillRow(skillFile, canonical.ok ? canonical.root : null, manifest));
  rows.push(threadsRow(env, profile, manifest));
  if (shellHost !== undefined) {
    const shell = await shellRow(shellHost);
    rows.push({ id: 'advisor:shell', ok: shell.ok, detail: shell.line });
  }
  return rows;
}

/** Canal del advisor, como en `advisor enroll`: el declarado o, en su defecto, el del control. */
function advisorChannel(manifest: ProjectManifest): string | undefined {
  return manifest.advisor?.channelId ?? manifest.control?.channelId;
}

/** D4: solo lee. Aviso = `ok: true` con `aviso:` (como `env/doctor.ts`), sin cambiar el código de salida. */
async function skillRow(skillFile: string, root: string | null, manifest: ProjectManifest): Promise<AdvisorDoctorRow> {
  const channel = advisorChannel(manifest);
  if (root === null || channel === undefined) {
    return { id: 'advisor:skill', ok: false, detail: `skill del proyecto: no se puede renderizar (${root === null ? 'la raíz de la instalación no se resuelve' : 'falta el canal en manifest.advisor y manifest.control'}) · ${ADVISOR_ACTION}` };
  }
  const { state } = await scriptState(skillFile, await renderAdvisorProjectSkill(root, manifest.project.id, channel), root);
  switch (state) {
    case 'current':
      return { id: 'advisor:skill', ok: true, detail: `skill del proyecto al día para la raíz ${root}` };
    case 'outdated':
      return { id: 'advisor:skill', ok: true, detail: `aviso: ${skillFile} difiere de la plantilla de AI-Hub (editada fuera de AI-Hub o de otra versión); ${ADVISOR_ACTION} la reemplazará con copia previa` };
    case 'unmanaged':
      return { id: 'advisor:skill', ok: true, detail: `aviso: ${skillFile} no lleva la marca de AI-Hub: AI-Hub no la toca y el advisor queda inerte` };
    default:
      return { id: 'advisor:skill', ok: false, detail: `falta la skill del proyecto ${skillFile} · ${ADVISOR_ACTION}` };
  }
}

/** D2/D3: la clave sin hilos del canal del advisor; nunca imprime su valor. */
function threadsRow(env: Record<string, string>, profile: string, manifest: ProjectManifest): AdvisorDoctorRow {
  const channel = advisorChannel(manifest);
  const merge = mergeBehaviourKey(NO_THREAD_KEY, env[NO_THREAD_KEY], [], profile);
  if (!merge.ok) {
    return { id: 'advisor:threads', ok: false, detail: merge.reason.replace(/; no se escribió nada$/, '') };
  }
  if (channel !== undefined && merge.value.split(',').includes(channel)) {
    return { id: 'advisor:threads', ok: true, detail: noThreadNote(profile) };
  }
  return { id: 'advisor:threads', ok: true, detail: `aviso: ${NO_THREAD_KEY} no incluye el canal del advisor: cada @mención abre un hilo nuevo · ${ADVISOR_ACTION} (después, reinicia tú el gateway del perfil)` };
}
