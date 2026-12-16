import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gatewayTopology } from './listener.js';
import type { AssistantPrompts } from '../cli/assistant.js';
import type { CliContext } from '../cli/types.js';
import {
  APPROVER_ID,
  channelMessage,
  checkBotToken,
  connectControlPlane,
  defaultDiscordFetch,
  resolveChannel,
  tokenMessage,
  tokenOwner,
  MIN_ID,
  type ConnectAnswers,
  type DiscordFetch,
} from './onboard.js';
import { pollJobName, pollScriptName, profileNameProblem, profiles, projectHostNames, type ProfileNames, type ProfileRole, type ProjectHostNames } from './profiles.js';
import { loadManifestContext } from '../manifest/manifest.js';
import { canExecute, HermesNotFoundError, HermesVersionError, hermesHome, resolveHermes, type ResolverHost } from './hermes.js';
import { DEFAULT_TTL_HOURS } from './ledger.js';
import { RETAKE_ACTION, RETAKE_PROVIDE, type IntegrationReport } from '../cli/integrations.js';
import type { ConnectOutcome } from './onboard.js';
import { ADVISOR_ACTION, advisorPending, runAdvisorStep, writeManifestAdvisor, type AdvisorAnswers } from '../advisor/enroll.js';
import { DECLARABLE_CAPABILITIES, levelLine, summaryText, type DeclarableCapability } from '../advisor/capabilities.js';
import { advisorWriteAccess, RISK_QUESTION } from '../advisor/cli.js';
import { readHarnessEnv } from '../env/dotenv.js';
import { installationRoot } from './root.js';

/** Resultado de un paso de control: su código (API del paso) y el informe de integración para `init`. */
export interface StepResult {
  code: number;
  report: IntegrationReport | null;
  /** Integración `advisor` (named-hermes-profiles 8.2), separada de la de control. */
  advisor?: IntegrationReport | null;
}

const NOT_REQUESTED: IntegrationReport = { name: 'control', state: 'no-solicitada', stage: null, action: null };

function retake(stage: string, cause?: string[]): IntegrationReport {
  return { name: 'control', state: 'fallida', stage, action: RETAKE_ACTION, provide: RETAKE_PROVIDE, ...(cause ? { cause } : {}) };
}

/** Informe de una conexión aplicada: completada, sin validar (no verificable) o fallida en su etapa (HC-12). */
export function connectReport(outcome: ConnectOutcome, unvalidated: boolean): IntegrationReport {
  if (outcome.code === 0) {
    return unvalidated
      ? { name: 'control', state: 'no-verificable', stage: 'discord', action: 'ai-hub control enroll --check' }
      : { name: 'control', state: 'completada', stage: null, action: null };
  }
  const saved = outcome.saved === true;
  return {
    name: 'control',
    state: outcome.pending === true ? 'pendiente' : 'fallida',
    stage: outcome.stage ?? 'control',
    action: outcome.action ?? (saved ? null : RETAKE_ACTION),
    ...(outcome.ready ? { ready: outcome.ready } : {}),
    ...(outcome.unverified && outcome.unverified.length > 0 ? { unverified: outcome.unverified } : {}),
    ...(outcome.missing && outcome.missing.length > 0 ? { missing: outcome.missing } : {}),
    ...(saved ? {} : { provide: RETAKE_PROVIDE }),
    ...(outcome.cause ? { cause: outcome.cause } : {}),
  };
}

/** Host real del resolver de Hermes; los tests inyectan `ctx.controlHost`. */
export function contextHost(ctx: CliContext): ResolverHost {
  return (
    ctx.controlHost ?? {
      platform: process.platform,
      env: process.env,
      home: os.homedir(),
      cwd: ctx.root,
      exec: ctx.exec,
      exists: (file) => fs.access(file).then(() => true, () => false),
      executable: (file) => canExecute(file),
    }
  );
}

export const LATER_LINE = 'control: Hermes no detectado; cuando lo instales, conecta el plano de control con ai-hub control enroll';
const SKIPPED = 'control: paso saltado; no se escribió nada';
const CANCELLED = 'control: cancelado; no se escribió nada';
/** named-hermes-profiles (host-profiles › The installation is cancelable): una cancelación tras aceptar el paso no deja
 * ninguna línea de integración de control ni de advisor; saltar en la entrada sigue siendo `no-solicitada`. */
const CANCELLED_RESULT = { code: 0, report: null } as const;

export interface EntryContext {
  /** Dueño del listener cuando es otro perfil (multiplexor): la pregunta lo nombra y aceptarla es el consentimiento. */
  sharedOwner?: string | null;
  /** El `.env` del perfil tiene `WEBHOOK_ENABLED` o `WEBHOOK_PORT` heredados. */
  legacyKeys?: boolean;
}

/** Pregunta de aceptación (CO-01): nombra cada cambio que el paso puede hacer fuera del repositorio. */
export function entryQuestion(version: string, context: EntryContext = {}): string {
  const owner = context.sharedOwner
    ? ` (aquí, el perfil "${context.sharedOwner}": la activa para todos los perfiles que sirve su gateway, y reiniciarlo corta sus sesiones)`
    : '';
  const legacy = context.legacyKeys ? ' mueve WEBHOOK_ENABLED y WEBHOOK_PORT del .env a ese config.yaml tras una copia del .env,' : '';
  return `Hermes v${version} detectado. ¿Conectar el plano de control ahora? Crea dos perfiles de Hermes con los nombres que elijas a continuación, cada uno con SU bot: el de control (aprueba) y el advisor (consulta y prepara borradores; inerte hasta verificar el aislamiento). Escribe el .env de cada uno (token del bot, usuarios y canales permitidos), su skill y el bloque gestionado de SOUL.md, y del de control sus scripts; habilita la plataforma webhook con el bloque platforms.webhook en el config.yaml del perfil dueño del listener${owner},${legacy} crea la ruta del webhook y el cron, y reinicia el gateway de Hermes si está instalado. (escribe "s" para conectar; vacío = saltar)`;
}

export function ownerQuestion(owner: string): string {
  return `El listener del webhook pertenece al perfil "${owner}" de Hermes. Habilitar la plataforma en su config.yaml la activa para todos los perfiles que sirve su gateway, y reiniciarlo corta sus sesiones. ¿Hacerlo? (no = el webhook queda pendiente y el tick sigue operativo)`;
}

export const TOKEN_HELP =
  'Token: portal de desarrolladores de Discord → tu aplicación → Bot → Reset Token. Es el bot de TU servidor; no uses el de otro perfil.';

/** Pregunta del nombre de un perfil (named-hermes-profiles 6.2): vacío = el propuesto. */
export function profileNameQuestion(role: ProfileRole, proposed: string): string {
  const what = role === 'control' ? 'el de control (aprueba)' : 'el advisor (consulta y borradores)';
  return `Nombre del perfil de Hermes para ${what} (vacío = ${proposed}). Es local: el nombre visible del bot lo pone Discord.`;
}

/** Pide un nombre hasta que vale; `null` = cancelación. `other` es el nombre ya elegido para el otro papel. */
async function askProfileName(prompts: AssistantPrompts, role: ProfileRole, proposed: string, other?: string): Promise<string | null> {
  for (;;) {
    const reply = await ask(prompts, profileNameQuestion(role, proposed));
    if (reply === null) {
      return null;
    }
    const name = reply === '' ? proposed : reply;
    const problem = profileNameProblem(name, other);
    if (problem === null) {
      return name;
    }
    prompts.note(`"${name}" no vale: ${problem}.`);
  }
}

/** Lo que el paso va a escribir en Hermes, antes de la primera escritura (named-hermes-profiles 6.2). */
export function profilesNote(home: string, names: ProfileNames, projectId: string | null): string {
  const project = projectId === null ? '' : ` · job ${pollJobName(names.control, projectId)} · script ${pollScriptName(projectId)}`;
  return `Perfiles: control ${names.control} (${path.join(home, 'profiles', names.control)}) · advisor ${names.advisor} (${path.join(home, 'profiles', names.advisor)})${project}.`;
}

/** Una respuesta o `null` (cancelación). La validación decide si se repite. */
async function ask(prompts: AssistantPrompts, message: string, masked = false): Promise<string | null> {
  const reply = masked && prompts.password ? await prompts.password(message) : await prompts.text(message);
  return reply === null ? null : reply.trim();
}

/**
 * Paso opt-in del plano de control (la última pregunta del asistente). Solo con entrada enmascarada, terminal y
 * Hermes ≥ 0.23. Vacío o cancelación = cero escrituras. Todas las respuestas son obligatorias.
 */
export async function offerControlStep(prompts: AssistantPrompts, ctx: CliContext, idea: string | null): Promise<number> {
  return (await runControlStep(prompts, ctx, idea)).code;
}

/** El paso interactivo con su informe (init-fiabilidad, IO-02): `null` si no se ofreció (sin Hermes o sin terminal). */
export async function runControlStep(prompts: AssistantPrompts, ctx: CliContext, idea: string | null): Promise<StepResult> {
  if (!prompts.password) {
    return { code: 0, report: null };
  }
  const host = contextHost(ctx);
  let version: string;
  let hermesPath: string;
  try {
    const cli = await resolveHermes(host);
    version = cli.version;
    hermesPath = cli.path;
  } catch (error) {
    if (error instanceof HermesNotFoundError || error instanceof HermesVersionError) {
      ctx.io.out(error instanceof HermesVersionError ? `control: ${error.message}` : LATER_LINE);
      return { code: 0, report: null };
    }
    throw error;
  }
  // CO-01: si el perfil ya existe, la topología y las claves heredadas se conocen antes de preguntar (solo lectura).
  // named-hermes-profiles: hasta que la persona elige el nombre, el perfil es el del manifiesto (o el de siempre).
  const manifest = await loadManifestContext(ctx.root).then((context) => context.manifest, () => null);
  const proposed = profiles(manifest);
  let controlProfile = proposed.control;
  const profileDir = path.join(hermesHome(host), 'profiles', controlProfile);
  let sharedOwner: string | null = null;
  let legacyKeys = false;
  if (await host.exists(profileDir)) {
    const topology = await gatewayTopology({ path: hermesPath, version, run: (args) => host.exec(hermesPath, args, { cwd: host.cwd }) }, controlProfile);
    sharedOwner = topology.shared ? topology.owner : null;
    const envText = await fs.readFile(path.join(profileDir, '.env'), 'utf8').catch(() => '');
    legacyKeys = /^\s*(?:export\s+)?WEBHOOK_(?:ENABLED|PORT)\s*=/m.test(envText);
  }
  const entry = await prompts.text(entryQuestion(version, { sharedOwner, legacyKeys }));
  if (entry === null || !/^(s|si|sí|y|yes)$/i.test(entry.trim())) {
    ctx.io.out(SKIPPED);
    return { code: 0, report: NOT_REQUESTED };
  }
  // named-hermes-profiles 6.2: primero los dos nombres, validados y repetidos si no valen; nada se escribe en Hermes
  // hasta la última respuesta. El nombre es local: el nombre visible del bot lo pone Discord.
  const control = await askProfileName(prompts, 'control', proposed.control);
  if (control === null) {
    ctx.io.out(CANCELLED);
    return CANCELLED_RESULT;
  }
  const advisor = await askProfileName(prompts, 'advisor', proposed.advisor, control);
  if (advisor === null) {
    ctx.io.out(CANCELLED);
    return CANCELLED_RESULT;
  }
  controlProfile = control;
  let unvalidated = false;
  let botId: string | null = null;
  const doFetch: DiscordFetch = ctx.discordFetch ?? defaultDiscordFetch;
  const diagnostic = (line: string): void => ctx.io.err(line);
  prompts.note(TOKEN_HELP);
  // a) Token: obligatorio, enmascarado, validado; un token rechazado nunca se guarda.
  let token = '';
  for (;;) {
    const reply = await ask(prompts, 'Token del bot de Discord (obligatorio; no se mostrará)', true);
    if (reply === null) {
      ctx.io.out(CANCELLED);
      return CANCELLED_RESULT;
    }
    if (reply === '') {
      prompts.note('El token es obligatorio para conectar el plano de control (Ctrl+C cancela sin escribir nada).');
      continue;
    }
    const check = await checkBotToken(doFetch, reply, diagnostic);
    if (check.kind === 'rejected') {
      prompts.note(tokenMessage(check));
      continue;
    }
    let acceptedUnvalidated = false;
    if (check.kind === 'unreachable') {
      // Un 429 o un 5xx no piden cambiar una respuesta que puede ser correcta; solo la red caída se puede guardar.
      if (check.failure.status !== null) {
        prompts.note(tokenMessage(check));
        continue;
      }
      const save = await prompts.confirm('No se pudo contactar con Discord para validar el token. ¿Guardarlo sin validar?');
      if (save === null) {
        ctx.io.out(CANCELLED);
        return CANCELLED_RESULT;
      }
      if (!save) {
        continue;
      }
      acceptedUnvalidated = true;
    } else {
      botId = check.botId;
      prompts.note(`Token aceptado por Discord: bot "${check.botName}".`);
    }
    // CO-02: la colisión se comprueba en memoria antes de preguntar por el canal.
    const owner = await tokenOwner(hermesHome(host), reply, controlProfile);
    if (owner !== null) {
      prompts.note(`Ese token es el bot del perfil "${owner}"; ${controlProfile} necesita su propio bot (no se escribió nada).`);
      continue;
    }
    token = reply;
    unvalidated = acceptedUnvalidated;
    break;
  }
  // a') Token del advisor (named-hermes-profiles 8.2): enmascarado y validado; vacío = el advisor queda pendiente, sin
  // perfil. El de control, el de otro perfil o uno rechazado se niegan y se vuelve a preguntar.
  let advisorToken: string | null = null;
  for (;;) {
    const reply = await ask(prompts, advisorTokenQuestion(advisor), true);
    if (reply === null) {
      ctx.io.out(CANCELLED);
      return CANCELLED_RESULT;
    }
    if (reply === '') {
      break;
    }
    if (reply === token) {
      prompts.note(`Ese token es el bot del perfil de control "${control}"; el advisor ${advisor} necesita su propio bot.`);
      continue;
    }
    const check = await checkBotToken(doFetch, reply, diagnostic);
    if (check.kind !== 'valid') {
      prompts.note(`${tokenMessage(check)} (vacío = dejar el advisor pendiente)`);
      continue;
    }
    const owner = await tokenOwner(hermesHome(host), reply, advisor);
    if (owner !== null) {
      prompts.note(`Ese token es el bot del perfil "${owner}"; el advisor ${advisor} necesita su propio bot.`);
      continue;
    }
    advisorToken = reply;
    break;
  }
  // a'') Acceso de escritura del advisor (control-onboarding › The advisor write access reuses the project tracker
  // token): el paso del tracker ya guardó el token del proyecto en `.ai-hub/.env` (E5); se lee en memoria. Con token, el
  // advisor recibe una copia sin pregunta de token ni sí/no, y solo se ofrecen capacidades y riesgo, cada una saltable;
  // sin token, se salta todo el acceso y se nombra la acción. No entra en el plan ni en el informe de control.
  let advisorWrite: AdvisorWriteAnswers | null = null;
  if (advisorToken !== null) {
    const tracker = manifest?.tracker;
    const projectToken = tracker ? (await readHarnessEnv(ctx.root).catch(() => null))?.[tracker.tokenEnv]?.trim() : undefined;
    if (projectToken) {
      const access = await askAdvisorWrite(prompts);
      if (access === 'cancelled') {
        ctx.io.out(CANCELLED);
        return CANCELLED_RESULT;
      }
      advisorWrite = access;
    } else {
      advisorWrite = { projectToken: false, capabilities: null, risk: false };
    }
  }
  // b) Canal: id numérico o nombre; el bot tiene que verlo.
  let channelId = '';
  let channelName: string | null = null;
  for (;;) {
    const reply = await ask(prompts, 'Canal de Discord de control: id numérico o nombre (#control)');
    if (reply === null) {
      ctx.io.out(CANCELLED);
      return CANCELLED_RESULT;
    }
    if (reply === '') {
      prompts.note('El canal es obligatorio.');
      continue;
    }
    const channel = await resolveChannel(doFetch, token, reply, { botId, diagnostic });
    if (channel.kind === 'found') {
      channelId = channel.id;
      channelName = channel.name;
      prompts.note(`Canal: ${channel.id}${channel.name ? ` (#${channel.name})` : ''}.`);
      break;
    }
    if (channel.kind === 'unreachable' && channel.failure.status === null && MIN_ID.test(reply)) {
      prompts.note('Discord no responde: se usa el id tal cual, sin validar.');
      channelId = reply;
      unvalidated = true;
      break;
    }
    prompts.note(channelMessage(channel) ?? 'El canal no se pudo validar.');
  }
  // c) Aprobador: id numérico de usuario de Discord (no es secreto).
  let approver = '';
  for (;;) {
    const reply = await ask(prompts, 'Tu id de usuario de Discord como aprobador (numérico)');
    if (reply === null) {
      ctx.io.out(CANCELLED);
      return CANCELLED_RESULT;
    }
    if (APPROVER_ID.test(reply)) {
      approver = reply;
      break;
    }
    prompts.note('Hace falta el id numérico de usuario (Modo desarrollador → clic derecho → Copiar ID de usuario).');
  }
  // d) TTL y expiración, con valores por defecto.
  let ttlHours = DEFAULT_TTL_HOURS;
  for (;;) {
    const reply = await ask(prompts, `Horas hasta que caduca una decisión sin respuesta (vacío = ${DEFAULT_TTL_HOURS})`);
    if (reply === null) {
      ctx.io.out(CANCELLED);
      return CANCELLED_RESULT;
    }
    const hours = reply === '' ? DEFAULT_TTL_HOURS : Number(reply);
    if (Number.isFinite(hours) && hours > 0 && hours <= 720) {
      ttlHours = hours;
      break;
    }
    prompts.note('Un número de horas entre 1 y 720.');
  }
  let expire: 'block' | 'notify' = 'block';
  for (;;) {
    const reply = await ask(prompts, 'Al caducar: block (pasa a ai::blocked) o notify (solo aviso) (vacío = block)');
    if (reply === null) {
      ctx.io.out(CANCELLED);
      return CANCELLED_RESULT;
    }
    if (reply === '' || reply === 'block' || reply === 'notify') {
      expire = reply === 'notify' ? 'notify' : 'block';
      break;
    }
    prompts.note('Responde block o notify.');
  }
  // 6.2: los nombres, sus rutas, el job y el script se muestran antes de la primera escritura; no entran en el hash del plan.
  prompts.note(profilesNote(hermesHome(host), { control, advisor }, manifest?.project.id ?? null));
  const answers: ConnectAnswers = { token, channelId, channelName, approver, ttlHours, expire, profile: control };
  const outcome = await connectControlPlane(ctx.root, answers, {
    host,
    hermes: hermesPath,
    idea,
    adoptSoul: async (file) =>
      (await prompts.confirm(
        `El perfil ${controlProfile} ya tiene ${file} sin marcas de AI-Hub. ¿Adoptarlo? Se guardará una copia SOUL.md.pre-ai-hub antes de escribir el bloque gestionado.`,
      )) === true,
    ...(ctx.onConnectStage ? { onStage: ctx.onConnectStage } : {}),
    reconfigure: async () =>
      (await prompts.confirm(`El perfil ${controlProfile} ya tiene otro bot. ¿Sustituirlo por este? (no = dejarlo como está)`)) === true,
    // design §D9: aceptar la pregunta que ya nombró al dueño es el consentimiento; si no se conocía, se pregunta ahora.
    confirmOwner: async (owner) => owner === sharedOwner || (await prompts.confirm(ownerQuestion(owner))) === true,
    notify: (line) => ctx.io.err(line),
  });
  for (const line of outcome.lines) {
    (outcome.code === 0 ? ctx.io.out : ctx.io.err)(line);
  }
  const advisorReport = await advisorAfterControl(ctx, outcome.code, advisor, advisorToken === null ? null : { profile: advisor, token: advisorToken, approver, channelId }, { host, hermes: hermesPath }, advisorWrite);
  return { code: outcome.code, report: connectReport(outcome, unvalidated), advisor: advisorReport };
}

/** Respuestas del acceso de escritura del advisor recogidas en `init` (vacías = el advisor queda inerte). */
export interface AdvisorWriteAnswers {
  /** `.ai-hub/.env` tenía el token del tracker del proyecto: el advisor recibe su copia (D1). */
  projectToken: boolean;
  capabilities: DeclarableCapability[] | null;
  risk: boolean;
}

/** Acción cuando el proyecto no tiene token del tracker: nunca solo `--use-project-token`, que fallaría sin token. */
const NO_PROJECT_TOKEN_ACTION = 'configura el tracker y después ai-hub advisor enroll --use-project-token, o un token propio con ai-hub advisor enroll --tracker-token-stdin';

/** Capacidades y riesgo, cada una saltable; sin pregunta de token ni de reutilización (D6). */
async function askAdvisorWrite(prompts: AssistantPrompts): Promise<AdvisorWriteAnswers | 'cancelled'> {
  const chosen = await prompts.multiselect(
    'Capacidades del advisor, con la copia del token del tracker del proyecto (vacío = ninguna; el advisor queda inerte)',
    DECLARABLE_CAPABILITIES.map((value) => ({ value, label: value === 'issue_create' ? 'issue_create: crear issues con ai::todo tras confirmación' : 'issue_note: añadir notas tras confirmación' })),
    [...DECLARABLE_CAPABILITIES],
  );
  if (chosen === null) {
    return 'cancelled';
  }
  const capabilities = DECLARABLE_CAPABILITIES.filter((value) => chosen.includes(value));
  const risk = capabilities.length > 0 ? await prompts.confirm(RISK_QUESTION) : false;
  if (risk === null) {
    return 'cancelled';
  }
  // Ninguna capacidad = saltar: no se declara nada ni se registra el nivel local (queda «inerte hasta verificar»); la
  // copia del token se escribe igual (control-onboarding › The person skips the write access).
  return { projectToken: true, capabilities: capabilities.length > 0 ? capabilities : null, risk };
}

/** Pregunta del token del advisor: enmascarada; vacío lo deja pendiente. */
export function advisorTokenQuestion(advisor: string): string {
  return `Token del bot de Discord del advisor ${advisor}, distinto del de control (vacío = dejar el advisor pendiente; no se mostrará)`;
}

/**
 * La integración `advisor` corre después del control y aislada (named-hermes-profiles 8.2): sin token, o si el control
 * no terminó, queda pendiente sin perfil; un fallo propio es `fallida` y nunca cambia el informe de control.
 */
async function advisorAfterControl(
  ctx: CliContext,
  controlCode: number,
  advisorProfile: string,
  answers: AdvisorAnswers | null,
  options: { host: ResolverHost; hermes?: string },
  write: AdvisorWriteAnswers | null = null,
): Promise<IntegrationReport> {
  if (controlCode !== 0) {
    if (answers === null) {
      ctx.io.out(`pendiente: advisor (${ADVISOR_ACTION})`);
      return advisorPending();
    }
    ctx.io.err(`advisor: pendiente; el plano de control no terminó. Después: ${ADVISOR_ACTION}`);
    return advisorPending('control');
  }
  let report: IntegrationReport;
  if (answers === null) {
    // El nombre elegido se declara (si no es el de siempre) para que `advisor enroll` lo retome; nada en Hermes.
    await writeManifestAdvisor(ctx.root, { profile: advisorProfile }, (line) => ctx.io.err(line));
    ctx.io.out(`pendiente: advisor (${ADVISOR_ACTION})`);
    report = advisorPending();
  } else {
    const outcome = await runAdvisorStep(ctx.root, answers, { ...options, notify: (line) => ctx.io.err(line) });
    for (const line of outcome.lines) {
      (outcome.report.state === 'completada' ? ctx.io.out : ctx.io.err)(line);
    }
    report = outcome.report;
  }
  let level: string | null = null;
  if (answers !== null && report.state === 'completada') {
    level = await advisorLevelAfterInit(ctx, answers, options, write);
  }
  // 6.3 (host-profiles › The installation is explainable): una línea con los dos perfiles, sus rutas, el job y el script
  // de este proyecto, el estado del advisor y lo pendiente.
  const manifest = await loadManifestContext(ctx.root).then((context) => context.manifest, () => null);
  if (manifest !== null) {
    ctx.io.out(installSummary(hermesHome(options.host), { control: profiles(manifest).control, advisor: advisorProfile }, projectHostNames(profiles(manifest).control, manifest.project.id, manifest.control?.pollJob), report, level));
  }
  return report;
}

/**
 * Skill del proyecto, acceso de escritura y nivel del advisor tras inscribirlo en `init` (control-onboarding › The
 * installation summary states whether the advisor is active or inert). Devuelve el texto del resumen; un fallo deja el
 * advisor inerte con su causa y nunca cambia el informe de control.
 */
async function advisorLevelAfterInit(
  ctx: CliContext,
  answers: AdvisorAnswers,
  options: { host: ResolverHost; hermes?: string },
  write: AdvisorWriteAnswers | null,
): Promise<string> {
  try {
    const manifest = (await loadManifestContext(ctx.root)).manifest;
    const canonical = await installationRoot(ctx.root);
    if (!canonical.ok) {
      ctx.io.err(`advisor: ${canonical.message}`);
      return 'inerte: root_unquotable · mueve el proyecto';
    }
    const cli = await resolveHermes(options.host, options.hermes);
    const outcome = await advisorWriteAccess(ctx, {
      manifest,
      profile: answers.profile,
      home: hermesHome(options.host),
      root: canonical.root,
      channelId: answers.channelId,
      cli,
      host: options.host,
      prompts: undefined,
      trackerToken: null,
      useProjectToken: false,
      writeRequested: write?.projectToken === true,
      capabilities: write?.projectToken === true ? write.capabilities : null,
      riskFlag: write?.projectToken === true && write.risk,
      url: null,
    });
    if (typeof outcome === 'number') {
      return `inerte: credential_missing · ${ADVISOR_ACTION}`;
    }
    ctx.io.out(levelLine(answers.profile, outcome.report));
    if (write?.projectToken === false) {
      ctx.io.out(`advisor: sin token del tracker del proyecto se salta el acceso de escritura · ${NO_PROJECT_TOKEN_ACTION}`);
      if (outcome.report.inert?.code === 'local_missing' || outcome.report.inert?.code === 'credential_missing') {
        return `inerte: credential_missing · ${NO_PROJECT_TOKEN_ACTION}`;
      }
    }
    return summaryText(outcome.report);
  } catch (error) {
    ctx.io.err(`advisor: el acceso de escritura no se configuró (${(error instanceof Error ? error.message : String(error)).split('\n')[0]}); queda inerte · ${ADVISOR_ACTION}`);
    return `inerte · ${ADVISOR_ACTION}`;
  }
}

/** Resumen de la instalación: `control … · advisor … · job … · script … · pendiente: …` (sin ningún valor secreto). */
export function installSummary(home: string, names: ProfileNames, host: Pick<ProjectHostNames, 'job' | 'script'>, advisor: IntegrationReport, level: string | null = null): string {
  const state =
    advisor.state === 'completada' ? (level ?? 'inerte') : advisor.state === 'fallida' ? `fallido en ${advisor.stage ?? 'advisor'}` : 'pendiente';
  const pending = advisor.state === 'completada' ? 'ninguno' : `advisor (${ADVISOR_ACTION})`;
  return `instalación: control ${names.control} (${path.join(home, 'profiles', names.control)}) · advisor ${names.advisor} (${path.join(home, 'profiles', names.advisor)}; ${state}) · job ${host.job} · script ${host.script} · pendiente: ${pending}`;
}

export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    return '';
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** El token nunca se acepta como valor de un flag: queda en el historial del shell y en la lista de procesos (D7). */
export const TOKEN_FLAG_REFUSED =
  '--discord-token no se admite: el token del bot se lee solo de la entrada estándar con --discord-token-stdin';

export const CONNECT_USAGE =
  'Uso: ai-hub init --yes --connect-hermes --discord-channel <id|nombre> --approver <id-de-usuario> --discord-token-stdin --advisor-pending [--control-profile <nombre>] [--advisor-profile <nombre>] [--ttl-hours N] [--expire block|notify] [--allow-unvalidated] [--reconfigure-hermes] [--webhook-owner <perfil>]';

/** Nombre de perfil de Hermes aceptable como valor de `--webhook-owner`. */
export const OWNER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * init-fiabilidad (CO-07): los argumentos de `--connect-hermes` se validan antes del apply. Devuelve el mensaje de
 * error (salida 2, nada escrito) o `null` si son válidos.
 */
export function validateConnectFlags(flags: Record<string, string | boolean>): string | null {
  if (flags['discord-token'] !== undefined) {
    return TOKEN_FLAG_REFUSED;
  }
  if (!flags['discord-token-stdin']) {
    return `--connect-hermes necesita --discord-token-stdin (el token nunca va en un flag)\n${CONNECT_USAGE}`;
  }
  const text = (name: string): string | null => (typeof flags[name] === 'string' ? (flags[name] as string).trim() : null);
  const channelInput = text('discord-channel');
  const approver = text('approver');
  const ttlRaw = text('ttl-hours');
  const expireRaw = text('expire') ?? 'block';
  const ttlHours = ttlRaw === null ? DEFAULT_TTL_HOURS : Number(ttlRaw);
  if (
    channelInput === null ||
    channelInput === '' ||
    approver === null ||
    !APPROVER_ID.test(approver) ||
    !(ttlHours > 0 && ttlHours <= 720) ||
    (expireRaw !== 'block' && expireRaw !== 'notify')
  ) {
    return CONNECT_USAGE;
  }
  const owner = flags['webhook-owner'];
  if (owner !== undefined && (typeof owner !== 'string' || !OWNER_NAME.test(owner.trim()))) {
    return `--webhook-owner necesita el nombre del perfil dueño del listener\n${CONNECT_USAGE}`;
  }
  // named-hermes-profiles 8.3 (dev-cli › Profile flags are validated before the apply).
  const names = flagProfiles(flags);
  if (typeof names === 'string') {
    return `${names}\n${CONNECT_USAGE}`;
  }
  if (flags['advisor-pending'] !== true) {
    return ADVISOR_DECISION;
  }
  return null;
}

/** Sin `--advisor-pending`, `--connect-hermes` no decide por la persona qué pasa con el advisor. */
export const ADVISOR_DECISION =
  '--connect-hermes conecta solo el perfil de control (un token por la entrada estándar). Decide el advisor: añade --advisor-pending para dejarlo pendiente e instalarlo después con ai-hub advisor enroll, o ejecuta ai-hub init en una terminal para dar también su token. No se escribió nada.';

/**
 * Nombres de `--control-profile` y `--advisor-profile` (el que falte toma el del manifiesto o el de siempre), o el
 * problema del primero que no vale.
 */
export function flagProfiles(flags: Record<string, string | boolean>, current: ProfileNames = profiles(null)): ProfileNames | string {
  const read = (flag: string, fallback: string): string | null => {
    const value = flags[flag];
    if (value === undefined) {
      return fallback;
    }
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  };
  const control = read('control-profile', current.control);
  const advisor = read('advisor-profile', current.advisor);
  if (control === null) {
    return '--control-profile necesita un nombre de perfil';
  }
  if (advisor === null) {
    return '--advisor-profile necesita un nombre de perfil';
  }
  const controlProblem = profileNameProblem(control);
  if (controlProblem !== null) {
    return `--control-profile "${control}" no vale: ${controlProblem}`;
  }
  const advisorProblem = profileNameProblem(advisor, control);
  if (advisorProblem !== null) {
    return `--advisor-profile "${advisor}" no vale: ${advisorProblem}`;
  }
  return { control, advisor };
}

/**
 * `init --connect-hermes` (D7): sin preguntas. Canal, aprobador, TTL y expiración por flags; el token solo por stdin.
 * Mismas validaciones que el paso interactivo; sin red, guarda solo con `--allow-unvalidated`.
 */
export async function connectFromFlags(
  flags: Record<string, string | boolean>,
  ctx: CliContext,
  idea: string | null = null,
  token?: string,
): Promise<number> {
  return (await connectFromFlagsReport(flags, ctx, idea, token)).code;
}

/** Igual que `connectFromFlags`, con el informe de integración (init-fiabilidad, DEV-08). */
export async function connectFromFlagsReport(
  flags: Record<string, string | boolean>,
  ctx: CliContext,
  idea: string | null = null,
  preread?: string,
): Promise<StepResult> {
  const invalid = validateConnectFlags(flags);
  if (invalid !== null) {
    ctx.io.err(invalid);
    return { code: 2, report: null };
  }
  // named-hermes-profiles 8.3: un flag ausente toma el nombre del manifiesto (o el de siempre).
  const declared = await loadManifestContext(ctx.root).then((context) => context.manifest, () => null);
  const names = flagProfiles(flags, profiles(declared));
  if (typeof names === 'string') {
    ctx.io.err(`${names}
${CONNECT_USAGE}`);
    return { code: 2, report: null };
  }
  const text = (name: string): string => (flags[name] as string).trim();
  const channelInput = text('discord-channel');
  const approver = text('approver');
  const ttlHours = typeof flags['ttl-hours'] === 'string' ? Number(text('ttl-hours')) : DEFAULT_TTL_HOURS;
  const expireRaw: 'block' | 'notify' = typeof flags.expire === 'string' && text('expire') === 'notify' ? 'notify' : 'block';
  const token = (preread ?? (await (ctx.stdin ?? readStdin)())).trim();
  if (token === '') {
    ctx.io.err('--discord-token-stdin: la entrada estándar está vacía; no se escribió nada');
    return { code: 2, report: null };
  }
  const allowUnvalidated = Boolean(flags['allow-unvalidated']);
  let unvalidated = false;
  const doFetch: DiscordFetch = ctx.discordFetch ?? defaultDiscordFetch;
  const diagnostic = (line: string): void => ctx.io.err(line);
  let botId: string | null = null;
  const check = await checkBotToken(doFetch, token, diagnostic);
  if (check.kind === 'rejected') {
    ctx.io.err(`control: ${tokenMessage(check)} (no se escribió nada)`);
    return { code: 1, report: retake('discord') };
  }
  if (check.kind === 'unreachable') {
    if (check.failure.status !== null || !allowUnvalidated) {
      const suffix = check.failure.status === null && !allowUnvalidated
        ? '; repite con --allow-unvalidated para guardarlo sin validar (no se escribió nada)'
        : ' (no se escribió nada)';
      ctx.io.err(`control: ${tokenMessage(check)}${suffix}`);
      return { code: 1, report: retake('discord') };
    }
    unvalidated = true;
  } else {
    botId = check.botId;
  }
  let channelId: string;
  let channelName: string | null = null;
  const channel = await resolveChannel(doFetch, token, channelInput, { botId, diagnostic });
  if (channel.kind === 'found') {
    channelId = channel.id;
    channelName = channel.name;
  } else if (channel.kind === 'unreachable' && channel.failure.status === null && allowUnvalidated && MIN_ID.test(channelInput)) {
    channelId = channelInput;
    unvalidated = true;
  } else {
    ctx.io.err(`control: ${channelMessage(channel) ?? 'el canal no se pudo validar'} (no se escribió nada)`);
    return { code: 1, report: retake('discord') };
  }
  try {
    const outcome = await connectControlPlane(
      ctx.root,
      { token, channelId, channelName, approver, ttlHours, expire: expireRaw, profile: names.control },
      {
        host: contextHost(ctx),
        idea,
        reconfigure: async () => Boolean(flags['reconfigure-hermes']),
        ...(typeof flags['webhook-owner'] === 'string' ? { webhookOwner: flags['webhook-owner'].trim() } : {}),
        notify: (line) => ctx.io.err(line),
        ...(ctx.onConnectStage ? { onStage: ctx.onConnectStage } : {}),
      },
    );
    for (const line of outcome.lines) {
      (outcome.code === 0 ? ctx.io.out : ctx.io.err)(line);
    }
    // named-hermes-profiles 8.3: sin terminal el advisor queda pendiente (--advisor-pending es obligatorio).
    const advisorReport = await advisorAfterControl(ctx, outcome.code, names.advisor, null, { host: contextHost(ctx) });
    return { code: outcome.code, report: connectReport(outcome, unvalidated), advisor: advisorReport };
  } catch (error) {
    if (error instanceof HermesNotFoundError) {
      ctx.io.err(error.message);
      return { code: 2, report: retake('resolver', [error.message.split('\n')[0]]) };
    }
    if (error instanceof HermesVersionError) {
      ctx.io.err(error.message);
      return { code: 1, report: retake('resolver', [error.message]) };
    }
    throw error;
  }
}
