import fs from 'node:fs/promises';
import path from 'node:path';
import type { IntegrationReport } from '../cli/integrations.js';
import { parseDotenv } from '../env/dotenv.js';
import { loadManifestContext, writeInventory } from '../manifest/manifest.js';
import { updateManifestBlock } from '../manifest/write.js';
import { checkLockIntegrity, sealOrSync } from '../sync/sync.js';
import { readLock } from '../sync/lock.js';
import { hermesHome, resolveHermes, type ResolverHost } from '../control/hermes.js';
import { controlDiscordValues, writeProfileEnv } from '../control/profile-env.js';
import { DEFAULT_ADVISOR_PROFILE } from '../control/profiles.js';
import { redactedCause } from '../control/redact.js';
import { materializeAdvisorProfile } from './profile.js';
import { mergeBehaviourKey, noThreadNote, NO_THREAD_KEY } from './threads.js';

/**
 * Integración `advisor` (named-hermes-profiles 8.2; hermes-advisor › The advisor is a separate profile and bot): crea el
 * perfil del advisor, su identidad, su skill y su `.env`, y declara `manifest.advisor`. Nunca escribe en el perfil de
 * control ni habilita ninguna capacidad: el advisor queda inscrito e inerte hasta verificar el aislamiento. Un fallo
 * se informa como `name=advisor state=fallida`; el informe de control no cambia.
 */

export const ADVISOR_ACTION = 'ai-hub advisor enroll';

/**
 * Líneas de un advisor recién inscrito. El nivel (activo o inerte) no va aquí: lo imprime quien lo recalcula después
 * con `levelLine` (installation-context-and-advisor-write 6.2), para que ninguna línea fija lo contradiga.
 */
export function advisorSummary(profile: string): string[] {
  return [
    // design.md › Risks › ASSUMPTION: shared gateway (8.1, sin home desechable): el gateway queda sin verificar.
    'advisor: inscrito (sin verificar el gateway)',
    // advisor-activation-and-threads D2: la clave sin hilos y el reinicio del gateway, que hace la persona.
    `advisor: ${noThreadNote(profile)}`,
  ];
}

/** Advisor sin token: pendiente sin perfil, con la acción que lo retoma (hermes-advisor › never created without its token). */
export function advisorPending(stage = 'advisor-token'): IntegrationReport {
  return { name: 'advisor', state: 'pendiente', stage, action: ADVISOR_ACTION };
}

export interface AdvisorAnswers {
  profile: string;
  token: string;
  approver: string;
  channelId: string;
}

export interface AdvisorStepOptions {
  host: ResolverHost;
  hermes?: string;
  notify?: (line: string) => void;
}

export interface AdvisorOutcome {
  report: IntegrationReport;
  lines: string[];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** `manifest.advisor`: el canal y, si no es el de siempre (o ya estaba), el nombre del perfil. */
export async function writeManifestAdvisor(root: string, answers: { profile: string; channelId?: string }, notify?: (line: string) => void): Promise<void> {
  const current = record((await loadManifestContext(root).then((context) => context.manifest, () => null))?.advisor);
  const declared = answers.profile !== DEFAULT_ADVISOR_PROFILE || current.profile !== undefined;
  const channelId = answers.channelId ?? (typeof current.channelId === 'string' ? current.channelId : undefined);
  if (!declared && channelId === undefined) {
    // Advisor pendiente con el nombre de siempre: no hay nada que declarar y el manifiesto queda byte a byte.
    return;
  }
  const updated = await updateManifestBlock(root, 'advisor', () => ({
    ...(declared ? { profile: answers.profile } : {}),
    ...(channelId !== undefined ? { channelId } : {}),
  }));
  if (updated.state === 'absent' || updated.state === 'invalid') {
    throw new Error(`manifest.yaml ${updated.state === 'invalid' ? updated.problem : 'no existe'}; no se puede declarar manifest.advisor`);
  }
  if (updated.state === 'unchanged') {
    const lock = await readLock(root).catch(() => null);
    if (lock !== null && (await checkLockIntegrity(root, lock)).length === 0) {
      return;
    }
  }
  await loadManifestContext(root);
  await writeInventory(root);
  await sealOrSync(root, notify);
}

/**
 * Inscribe el advisor con un token ya validado y distinto del de control. Orden: perfil (si falta), identidad y skill
 * en exclusiva, `.env` del perfil y `manifest.advisor`. Cualquier fallo para en su etapa y nunca toca el control.
 */
export async function runAdvisorStep(root: string, answers: AdvisorAnswers, options: AdvisorStepOptions): Promise<AdvisorOutcome> {
  let stage = 'advisor-profile';
  const failed = (cause: string[]): AdvisorOutcome => ({
    report: { name: 'advisor', state: 'fallida', stage, action: ADVISOR_ACTION, cause },
    lines: [`advisor: falló en ${stage} (${cause[0]}); el plano de control no cambia. Siguiente: ${ADVISOR_ACTION}`],
  });
  try {
    const cli = await resolveHermes(options.host, options.hermes);
    const home = hermesHome(options.host);
    const dir = path.join(home, 'profiles', answers.profile);
    const envFile = path.join(dir, '.env');
    // D3: el valor heredado de la clave sin hilos se valida antes de cualquier escritura (falla cerrado).
    const before = await fs.readFile(envFile, 'utf8').then(parseDotenv, () => ({} as Record<string, string>));
    const precheck = mergeBehaviourKey(NO_THREAD_KEY, before[NO_THREAD_KEY], [answers.channelId], answers.profile);
    if (!precheck.ok) {
      return failed([precheck.reason]);
    }
    const fresh = !(await fs.access(dir).then(() => true, () => false));
    if (fresh) {
      const created = await cli.run(['profile', 'create', answers.profile, '--no-skills']);
      if (created.status !== 0) {
        return failed([`hermes profile create ${answers.profile} --no-skills`, ...redactedCause(created, [answers.token])]);
      }
    }
    stage = 'advisor-identity';
    await materializeAdvisorProfile(home, answers.profile, { fresh });
    stage = 'advisor-env';
    const current = await fs.readFile(envFile, 'utf8').then(parseDotenv, () => ({} as Record<string, string>));
    const noThread = mergeBehaviourKey(NO_THREAD_KEY, current[NO_THREAD_KEY], [answers.channelId], answers.profile);
    if (!noThread.ok) {
      return failed([noThread.reason]);
    }
    await writeProfileEnv(envFile, { ...controlDiscordValues(current, answers), [NO_THREAD_KEY]: noThread.value });
    stage = 'advisor-manifest';
    await writeManifestAdvisor(root, answers, options.notify);
  } catch (error) {
    return failed([(error instanceof Error ? error.message : String(error)).split('\n')[0]]);
  }
  return { report: { name: 'advisor', state: 'completada', stage: null, action: null }, lines: advisorSummary(answers.profile) };
}

