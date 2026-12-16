import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDotenv } from '../env/dotenv.js';
import type { ProjectManifest } from '../manifest/manifest.js';
import { tokenOwner } from '../control/onboard.js';
import { envList } from '../control/profile-env.js';
import { shellRow, type ShellHost } from '../control/shell.js';
import { advisorWritesSupported, resolveProject, trackerDescriptor, type TrackerFetch } from '../control/tracker.js';
import { LOCAL_CHECK_IDS, type CredentialSource, type LocalCheckId } from './capabilities.js';
import { advisorCredential, credentialKeys, readAdvisorEnv } from './credential.js';
import { ADVISOR_SKILL } from './profile.js';

/**
 * Checks locales del advisor (installation-context-and-advisor-write D8; hermes-advisor › Local checks run before any
 * advisor write capability). Comparan valores en memoria y nunca los imprimen: cada fila nombra su check y, si falla,
 * la acción. No prueban que el agente del advisor no pueda leer otros archivos del mismo usuario: ese es el riesgo que
 * el propietario acepta en el nivel local, y lo que mide 2.3/2.8.
 */

export interface LocalCheckInput {
  manifest: ProjectManifest;
  home: string;
  advisorProfile: string;
  controlProfile: string;
  /** Canal del advisor de este proyecto. */
  channelId: string;
  /** Archivo de la skill de este proyecto y su contenido esperado para la raíz canónica actual. */
  skillFile: string;
  expectedSkill: string;
  /** `.ai-hub/.env` ya leído por quien llama (enroll), o `null` si no existe o no se puede leer. */
  harnessEnv: Record<string, string> | null;
  shellHost: ShellHost;
}

export interface LocalCheckResult {
  checks: Record<LocalCheckId, boolean>;
  details: Record<LocalCheckId, string>;
  /** `project` si la credencial es igual al token del tracker de `.ai-hub/.env` (D3); `own` en otro caso. */
  source: CredentialSource;
}

/** Prefijo de las claves de credencial del advisor: compartir el token entre proyectos del mismo advisor está permitido. */
const TRACKER_TOKEN_PREFIX = 'AI_HUB_TRACKER_TOKEN_';

async function profileEnvs(home: string, own: string): Promise<Array<[string, Record<string, string>]>> {
  const envs: Array<[string, Record<string, string>]> = [['default', await fs.readFile(path.join(home, '.env'), 'utf8').then(parseDotenv, () => ({}))]];
  for (const entry of await fs.readdir(path.join(home, 'profiles'), { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory() && entry.name !== own) {
      envs.push([entry.name, await readAdvisorEnv(home, entry.name)]);
    }
  }
  return envs;
}

/** Rutas a un `.env` de control o del arnés que ningún archivo gestionado del advisor puede nombrar. */
function forbiddenPaths(home: string, controlProfile: string): string[] {
  const variants = (file: string) => [file, file.replace(/\\/g, '/'), file.replace(/\//g, '\\')];
  return [...variants(path.join(home, 'profiles', controlProfile, '.env')), ...variants(path.join(home, '.env')), '.ai-hub/.env', '.ai-hub\\.env'].map((value) => value.toLowerCase());
}

export async function runLocalChecks(input: LocalCheckInput): Promise<LocalCheckResult> {
  const { manifest, home, advisorProfile, controlProfile, channelId } = input;
  const checks = {} as Record<LocalCheckId, boolean>;
  const details = {} as Record<LocalCheckId, string>;
  const set = (id: LocalCheckId, ok: boolean, detail: string): void => {
    checks[id] = ok;
    details[id] = detail;
  };
  const env = await readAdvisorEnv(home, advisorProfile);
  const projectId = manifest.project.id;
  const keys = credentialKeys(projectId);

  const bot = env.DISCORD_BOT_TOKEN?.trim();
  const botOwner = bot ? await tokenOwner(home, bot, advisorProfile) : null;
  set(
    'profile_separate',
    advisorProfile !== controlProfile && Boolean(bot) && botOwner === null,
    advisorProfile === controlProfile
      ? `el advisor y el control usan el mismo perfil ${advisorProfile}`
      : !bot
        ? `el perfil ${advisorProfile} no tiene su bot (DISCORD_BOT_TOKEN) · ai-hub advisor enroll --discord-token-stdin`
        : botOwner !== null
          ? `el bot del advisor es el mismo que el del perfil ${botOwner}; cada perfil necesita su propio bot`
          : `perfil ${advisorProfile} separado de ${controlProfile}, con su propio bot`,
  );

  const credential = advisorCredential(env, projectId);
  set('credential_present', credential !== null, credential !== null ? `${keys.url} y ${keys.token} presentes` : `falta ${keys.url} o ${keys.token} en el .env del advisor · ai-hub advisor enroll --tracker-token-stdin`);

  // D2 (advisor-shared-token-and-codex-init): igual al token del proyecto o a otra credencial de tracker del mismo
  // advisor pasa; igual a otra clave del advisor o a cualquier valor de otro perfil (incluido `default`) falla.
  let reuse: string | null = null;
  const harnessToken = manifest.tracker ? input.harnessEnv?.[manifest.tracker.tokenEnv]?.trim() : undefined;
  const source: CredentialSource = credential !== null && Boolean(harnessToken) && harnessToken === credential.token ? 'project' : 'own';
  if (credential !== null) {
    for (const [name, values] of await profileEnvs(home, advisorProfile)) {
      if (Object.values(values).some((value) => value.trim() === credential.token)) {
        reuse = `es un valor del .env del perfil ${name}`;
        break;
      }
    }
    if (reuse === null && Object.entries(env).some(([key, value]) => key !== keys.token && !key.startsWith(TRACKER_TOKEN_PREFIX) && value.trim() === credential.token)) {
      reuse = 'se repite en otra clave del .env del advisor';
    }
  }
  set(
    'credential_reuse',
    reuse === null,
    reuse === null
      ? source === 'project'
        ? 'credencial del advisor: copia del token del tracker del proyecto (.ai-hub/.env)'
        : 'credencial propia del advisor, que no repite otro perfil ni otra clave del advisor'
      : `la credencial del advisor ${reuse}; usa el token del proyecto (ai-hub advisor enroll --use-project-token) o un token que no sea de otro perfil (--tracker-token-stdin)`,
  );

  const managed = [
    path.join(home, 'profiles', advisorProfile, 'SOUL.md'),
    path.join(home, 'profiles', advisorProfile, 'skills', ADVISOR_SKILL, 'SKILL.md'),
    input.skillFile,
  ];
  const forbidden = forbiddenPaths(home, controlProfile);
  const leaking: string[] = [];
  for (const file of managed) {
    const text = (await fs.readFile(file, 'utf8').catch(() => '')).toLowerCase();
    if (forbidden.some((needle) => text.includes(needle))) {
      leaking.push(path.basename(path.dirname(file)) === advisorProfile ? path.basename(file) : path.relative(path.join(home, 'profiles', advisorProfile), file).replace(/\\/g, '/'));
    }
  }
  set('no_control_path', leaking.length === 0, leaking.length === 0 ? 'ningún archivo gestionado del advisor nombra un .env de control o del arnés' : `${leaking.join(', ')} nombra un .env de control o del arnés`);

  const users = envList(env.DISCORD_ALLOWED_USERS);
  const channels = envList(env.DISCORD_ALLOWED_CHANNELS);
  const allowlistOk = users.length > 0 && channels.includes(channelId);
  set('allowlist', allowlistOk, allowlistOk ? `usuarios y canal ${channelId} en la allowlist del advisor` : users.length === 0 ? 'DISCORD_ALLOWED_USERS vacío en el .env del advisor' : `el canal ${channelId} no está en DISCORD_ALLOWED_CHANNELS del advisor`);

  const skill = await fs.readFile(input.skillFile, 'utf8').catch(() => null);
  set('skill_current', skill === input.expectedSkill, skill === null ? `falta la skill ${input.skillFile}` : skill === input.expectedSkill ? 'skill del proyecto al día para la raíz actual' : `la skill ${input.skillFile} no es la de la raíz actual · ai-hub advisor enroll`);

  const shell = await shellRow(input.shellHost);
  set('shell', shell.ok, shell.line);

  const kind = manifest.tracker?.kind;
  set('tracker_supported', advisorWritesSupported(kind), advisorWritesSupported(kind) ? `tracker ${kind}` : kind === undefined ? 'sin manifest.tracker' : `tracker ${kind} sin cliente del advisor`);

  const resolution = manifest.tracker ? resolveProject(manifest, {}, trackerDescriptor(manifest.tracker.kind)) : null;
  set(
    'project_resolves',
    resolution?.state === 'resolved',
    resolution?.state === 'resolved' ? `proyecto ${resolution.raw} desde manifest.tracker.project` : 'manifest.tracker.project ausente o inválido · ai-hub tracker set-project <ruta>',
  );

  for (const id of LOCAL_CHECK_IDS) {
    if (checks[id] === undefined) {
      set(id, false, 'sin comprobar');
    }
  }
  return { checks, details, source };
}

/** `credential_online` (solo con `--online`): `GET /projects/<segmento>` con la credencial del advisor responde 200. */
export async function credentialOnline(manifest: ProjectManifest, env: Record<string, string>, fetch: TrackerFetch): Promise<{ ok: boolean; detail: string }> {
  const credential = advisorCredential(env, manifest.project.id);
  if (credential === null || !advisorWritesSupported(manifest.tracker?.kind)) {
    return { ok: false, detail: 'credential_online: sin credencial del advisor o tracker no soportado' };
  }
  const resolution = resolveProject(manifest, {}, trackerDescriptor(manifest.tracker?.kind));
  if (resolution.state !== 'resolved') {
    return { ok: false, detail: 'credential_online: proyecto sin resolver · ai-hub tracker set-project <ruta>' };
  }
  try {
    const response = await fetch(`${credential.url}/api/v4/projects/${resolution.segment}`, { method: 'GET', headers: { 'PRIVATE-TOKEN': credential.token } });
    return response.status === 200
      ? { ok: true, detail: `credential_online: el tracker acepta la credencial del advisor para ${resolution.raw}` }
      : { ok: false, detail: `credential_online: el tracker respondió ${response.status} para ${resolution.raw}` };
  } catch (error) {
    return { ok: false, detail: `credential_online: sin respuesta del tracker (${(error as Error).message.split('\n')[0]})` };
  }
}
