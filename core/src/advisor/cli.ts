import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CliContext, ParsedArgs } from '../cli/types.js';
import { readTemplate } from '../harness/local.js';
import { loadManifestContext, writeInventory, type ProjectManifest } from '../manifest/manifest.js';
import { updateManifestBlock } from '../manifest/write.js';
import { sealOrSync } from '../sync/sync.js';
import { parseDotenv, readHarnessEnv } from '../env/dotenv.js';
import { HermesNotFoundError, HermesVersionError, hermesHome, resolveHermes, type HermesCli } from '../control/hermes.js';
import { checkBotToken, defaultDiscordFetch, tokenMessage, tokenOwner } from '../control/onboard.js';
import { contextHost, readStdin } from '../control/onboard-step.js';
import { controlDiscordValues, writeProfileEnv } from '../control/profile-env.js';
import { advisorSkillName, profiles } from '../control/profiles.js';
import { installationRoot } from '../control/root.js';
import { shellRow } from '../control/shell.js';
import { bindingConflict } from '../control/skill-guard.js';
import { defaultTrackerFetch } from '../control/tracker.js';
import { recordedRepo, sameRoot } from '../control/unenroll.js';
import {
  ACTIVE_LABEL,
  DECLARABLE_CAPABILITIES,
  evaluateCapabilities,
  levelLine,
  readIsolation,
  readLocalGrant,
  revokeLocalGrant,
  RISK_FLAG,
  SHARED_IDENTITY,
  statusText,
  writeLocalGrant,
  type AdvisorCapabilityReport,
  type DeclarableCapability,
  type LocalGrantRecord,
} from './capabilities.js';
import { credentialOnline, runLocalChecks } from './checks.js';
import { advisorDeps, cmdAdvisorConfirm, cmdAdvisorDraft, CONFIRM_USAGE, DRAFT_USAGE } from './commands.js';
import { advisorCredential, credentialKeys, readAdvisorEnv } from './credential.js';
import { ADVISOR_ACTION, runAdvisorStep, writeManifestAdvisor } from './enroll.js';
import { mergeBehaviourKey, noThreadNote, NO_THREAD_KEY } from './threads.js';
import { ADVISOR_SKILL, advisorProjectSkillFile, materializeAdvisorProfile, renderAdvisorProjectSkill, writeManagedSkill } from './profile.js';
import { scriptState } from '../control/scripts.js';

/**
 * `ai-hub advisor` (dev-cli › Advisor enrolment can be resumed alone; installation-context-and-advisor-write):
 * - `enroll` crea o completa el perfil del advisor sin tocar el de control. El token del bot se pide solo si el perfil
 *   aún no tiene bot (enmascarado o `--discord-token-stdin`). En cada corrida renderiza la skill de este proyecto y,
 *   si se pide el acceso de escritura (terminal o bandera de paso), copia sin preguntar el token del tracker del
 *   proyecto cuando el advisor aún no tiene credencial (advisor-shared-token-and-codex-init D1/D6), y ofrece las
 *   capacidades a declarar y la aceptación del riesgo de usuario compartido; después corre los checks locales y registra
 *   el nivel local de este host. Un token propio entra solo con `--tracker-token-stdin`; `--use-project-token` reemplaza
 *   o renueva la copia. `--check` solo lee, `--dry-run` no escribe y `--revoke` borra el registro del nivel local.
 * - `draft` y `confirm`: los ejecuta la skill del proyecto (ver `commands.ts`).
 */

export const ADVISOR_USAGE = [
  'uso: ai-hub advisor enroll [--check [--online] | --dry-run | --revoke] [--discord-token-stdin] [--use-project-token | --tracker-token-stdin] [--tracker-url <url>] [--capabilities issue_create,issue_note] [--accept-shared-user-risk] [--hermes <ruta>]',
  `     ${DRAFT_USAGE.replace(/^uso: /, '')}`,
  `     ${CONFIRM_USAGE.replace(/^uso: /, '')}`,
].join('\n');

/** Claves del `.env` del advisor que se comprueban por presencia; los valores nunca se imprimen. */
export const ADVISOR_KEYS = ['DISCORD_BOT_TOKEN', 'DISCORD_ALLOWED_USERS', 'DISCORD_ALLOWED_CHANNELS'] as const;

/** Las banderas que piden los pasos de escritura sin terminal. */
export const STEP_FLAGS = ['--use-project-token', '--tracker-token-stdin', '--capabilities', RISK_FLAG] as const;

export const RISK_QUESTION =
  'El advisor y el plano de control corren con el mismo usuario del sistema operativo: si Hermes le da una terminal, el agente del advisor podría leer otros archivos de ese usuario. El nivel local no es aislamiento; solo habilita issue_create e issue_note con la credencial del tracker del advisor. ¿Aceptas ese riesgo de usuario compartido?';

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);

function hostname(host: { hostname?: string }): string {
  return host.hostname ?? advisorDeps.hostname?.() ?? os.hostname();
}

export async function cmdAdvisor(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [sub] = args.positionals;
  if (sub === 'draft') {
    return cmdAdvisorDraft(args, ctx);
  }
  if (sub === 'confirm') {
    return cmdAdvisorConfirm(args, ctx);
  }
  const modes = ['check', 'dry-run', 'revoke'].filter((mode) => args.flags[mode] === true);
  if (sub !== 'enroll' || modes.length > 1) {
    ctx.io.err(ADVISOR_USAGE);
    return 2;
  }
  if (args.flags['discord-token'] !== undefined || args.flags['tracker-token'] !== undefined) {
    ctx.io.err('--discord-token y --tracker-token no se admiten: los tokens se leen solo de la entrada estándar (--discord-token-stdin, --tracker-token-stdin) o de una entrada enmascarada');
    return 2;
  }
  const capabilitiesFlag = typeof args.flags.capabilities === 'string' ? parseCapabilities(args.flags.capabilities) : null;
  if (typeof capabilitiesFlag === 'string') {
    ctx.io.err(`advisor: ${capabilitiesFlag}; no se escribió nada`);
    return 2;
  }
  const useProjectToken = args.flags['use-project-token'] === true;
  if (useProjectToken && args.flags['tracker-token-stdin'] === true) {
    ctx.io.err('advisor: --use-project-token y --tracker-token-stdin no se combinan: elige la copia del token del proyecto o un token propio; no se escribió nada');
    return 2;
  }
  const manifest = (await loadManifestContext(ctx.root)).manifest;
  const profile = profiles(manifest).advisor;
  if (useProjectToken && args.flags.check !== true && args.flags['dry-run'] !== true && args.flags.revoke !== true) {
    const missing = await projectTokenProblem(ctx.root, manifest);
    if (missing !== null) {
      ctx.io.err(`advisor: --use-project-token: ${missing}; no se escribió nada`);
      return 2;
    }
  }
  if (args.flags.revoke === true) {
    const removed = await revokeLocalGrant(ctx.root);
    ctx.io.out(removed ? 'advisor: grant del nivel local revocado; issue_create e issue_note quedan desactivadas' : 'advisor: no había grant del nivel local; nada que revocar');
    return 0;
  }
  const host = contextHost(ctx);
  const hermes = typeof args.flags.hermes === 'string' ? args.flags.hermes : undefined;
  let cli: HermesCli;
  try {
    cli = await resolveHermes(host, hermes);
  } catch (error) {
    if (error instanceof HermesNotFoundError || error instanceof HermesVersionError) {
      ctx.io.err(`advisor: ${error.message}`);
      return 2;
    }
    throw error;
  }
  const home = hermesHome(host);
  const dir = path.join(home, 'profiles', profile);
  const rootResult = await installationRoot(ctx.root);
  if (args.flags.check === true) {
    return checkAdvisor(ctx, { manifest, profile, dir, home, cli, host, root: rootResult.ok ? rootResult.root : null, online: args.flags.online === true });
  }
  if (!rootResult.ok) {
    ctx.io.err(`advisor: ${rootResult.message}`);
    return 2;
  }
  const root = rootResult.root;
  const control = manifest.control;
  const approvers = control?.approvers ?? [];
  const channelId = manifest.advisor?.channelId ?? control?.channelId;
  if (control === undefined || approvers.length === 0 || channelId === undefined) {
    ctx.io.err(`advisor: falta manifest.control con canal y aprobadores; conecta primero el plano de control (ai-hub init o ai-hub control enroll). No se escribió nada.`);
    return 2;
  }
  const skillFile = advisorProjectSkillFile(home, profile, manifest.project.id);
  if (args.flags['dry-run']) {
    const present = await exists(dir);
    ctx.io.out(`advisor ${profile} (${dir}) · dry-run: no se escribe nada`);
    if (!present) {
      ctx.io.out(`[haría] hermes profile create ${profile} --no-skills`);
    }
    ctx.io.out(`[haría] identidad SOUL.md y skill skills/${ADVISOR_SKILL} (solo si faltan o están desactualizadas)`);
    ctx.io.out(`[haría] skill del proyecto skills/${advisorSkillName(manifest.project.id)} (raíz ${root}, canal ${channelId})`);
    ctx.io.out(`[haría] .env del perfil: ${ADVISOR_KEYS.join(', ')}, DISCORD_HOME_CHANNEL`);
    const planned = mergeBehaviourKey(NO_THREAD_KEY, (await readAdvisorEnv(home, profile))[NO_THREAD_KEY], [channelId], profile);
    ctx.io.out(planned.ok ? `[haría] .env del perfil: fusionar ${NO_THREAD_KEY} (añade el canal ${channelId}; conserva las demás claves; no toca config.yaml)` : `[no haría] ${planned.reason}`);
    ctx.io.out(`[haría] manifest.advisor (canal ${channelId})`);
    return 0;
  }
  // host-profiles › Projects sharing a profile are bound to their own channels: antes de cualquier escritura.
  const conflict = await bindingConflict(dir, { profile, project: manifest.project.id, channel: channelId, root });
  if (conflict !== null) {
    ctx.io.err(`advisor: ${conflict}`);
    return 1;
  }
  const interactive = ctx.interactive ?? (process.stdout.isTTY === true && process.stdin.isTTY === true);
  const prompts = ctx.assistantPrompts ?? (interactive ? (await import('../cli/assistant-clack.js')).clackPrompts : undefined);
  let discordToken: string | null = null;
  let trackerToken: string | null = null;
  if (args.flags['discord-token-stdin'] === true || args.flags['tracker-token-stdin'] === true) {
    // Con las dos banderas, la primera línea es el token del bot y la segunda el del tracker.
    const lines = (await (ctx.stdin ?? readStdin)()).split(/\r?\n/);
    discordToken = args.flags['discord-token-stdin'] === true ? (lines.shift() ?? '').trim() : null;
    trackerToken = args.flags['tracker-token-stdin'] === true ? (lines.shift() ?? '').trim() : null;
  }
  const env = await readAdvisorEnv(home, profile);
  // D3: la clave sin hilos se valida antes de cualquier escritura, con el valor heredado incluido (falla cerrado).
  const noThread = mergeBehaviourKey(NO_THREAD_KEY, env[NO_THREAD_KEY], [channelId], profile);
  if (!noThread.ok) {
    ctx.io.err(`advisor: ${noThread.reason}`);
    return 1;
  }
  const hasBot = (await exists(dir)) && Boolean(env.DISCORD_BOT_TOKEN?.trim());
  if (!hasBot) {
    let token = discordToken ?? '';
    if (discordToken === null) {
      if (!prompts?.password) {
        ctx.io.err(`advisor: sin terminal, el token entra solo con --discord-token-stdin; no se escribió nada\n${ADVISOR_USAGE}`);
        return 2;
      }
      token = ((await prompts.password(`Token del bot de Discord del advisor ${profile} (no se mostrará)`)) ?? '').trim();
    }
    if (token === '') {
      ctx.io.err('advisor: sin token no se crea el advisor; no se escribió nada');
      return 2;
    }
    const check = await checkBotToken(ctx.discordFetch ?? defaultDiscordFetch, token, (line) => ctx.io.err(line));
    if (check.kind !== 'valid') {
      ctx.io.err(`advisor: ${tokenMessage(check)} (no se escribió nada)`);
      return 1;
    }
    const owner = await tokenOwner(home, token, profile);
    if (owner !== null) {
      ctx.io.err(`advisor: ese token es el bot del perfil "${owner}"; el advisor ${profile} necesita su propio bot (no se escribió nada)`);
      return 1;
    }
    const outcome = await runAdvisorStep(ctx.root, { profile, token, approver: approvers.join(','), channelId }, { host, ...(hermes ? { hermes } : {}), notify: (line) => ctx.io.err(line) });
    for (const line of outcome.lines) {
      (outcome.report.state === 'completada' ? ctx.io.out : ctx.io.err)(line);
    }
    if (outcome.report.state !== 'completada') {
      return 1;
    }
  } else {
    if (discordToken !== null && discordToken !== '' && discordToken !== env.DISCORD_BOT_TOKEN?.trim()) {
      ctx.io.err(`advisor: el perfil ${profile} ya tiene su bot; el token recibido no lo reemplaza`);
    }
    // El bot ya existe: no se pide su token; se añaden el canal y los aprobadores de este proyecto a su allowlist.
    await materializeAdvisorProfile(home, profile);
    await writeProfileEnv(path.join(dir, '.env'), { ...controlDiscordValues(env, { token: env.DISCORD_BOT_TOKEN.trim(), approver: approvers.join(','), channelId }), [NO_THREAD_KEY]: noThread.value });
    ctx.io.out(`advisor: ${noThreadNote(profile)}`);
    await writeManifestAdvisor(ctx.root, { profile, channelId }, (line) => ctx.io.err(line));
  }
  const outcome = await advisorWriteAccess(ctx, {
    manifest,
    profile,
    home,
    root,
    channelId,
    cli,
    host,
    prompts,
    trackerToken,
    useProjectToken,
    writeRequested: prompts !== undefined || trackerToken !== null || useProjectToken || capabilitiesFlag !== null || args.flags['accept-shared-user-risk'] === true,
    capabilities: capabilitiesFlag,
    riskFlag: args.flags['accept-shared-user-risk'] === true,
    url: typeof args.flags['tracker-url'] === 'string' ? args.flags['tracker-url'] : null,
  });
  if (typeof outcome === 'number') {
    return outcome;
  }
  ctx.io.out(levelLine(profile, outcome.report));
  ctx.io.out(`advisor: ${statusText(outcome.report)}`);
  if (outcome.report.inert !== null && prompts === undefined && !outcome.flagged) {
    ctx.io.out(`advisor: sin terminal, los pasos opcionales solo entran con ${STEP_FLAGS.join(', ')}`);
  }
  return 0;
}

export type AdvisorWriteInput = Omit<StepInput, 'skillFile'>;

/**
 * Skill del proyecto y acceso de escritura del advisor (dev-cli › Advisor credential and capability steps are opt-in;
 * control-onboarding › The advisor write access is offered after the advisor token): la usan `advisor enroll` y el paso
 * de control de `init`, con las respuestas ya recogidas o con sus prompts.
 */
export async function advisorWriteAccess(ctx: CliContext, input: AdvisorWriteInput): Promise<{ report: AdvisorCapabilityReport; flagged: boolean } | number> {
  const skillFile = advisorProjectSkillFile(input.home, input.profile, input.manifest.project.id);
  const rendered = await renderAdvisorProjectSkill(input.root, input.manifest.project.id, input.channelId);
  // D4: una skill con la marca y otro contenido se nombra antes de escribir (puede haberla editado otro agente, como
  // la revisión en segundo plano de Hermes, o venir de otra versión); se reemplaza con copia previa.
  if ((await scriptState(skillFile, rendered, input.root)).state === 'outdated') {
    ctx.io.err(`advisor: ${skillFile} difiere de la plantilla de AI-Hub: editada fuera de AI-Hub o de otra versión; se reemplaza (copia previa)`);
  }
  const skill = await writeManagedSkill(skillFile, rendered, input.root);
  if (skill === 'unmanaged') {
    ctx.io.err(`advisor: ${skillFile} no lleva la marca de AI-Hub: es tuya y no se toca (el advisor queda inerte con skill_current)`);
  }
  return optionalSteps(ctx, { ...input, skillFile });
}

/** `--capabilities a,b`: solo `issue_create` e `issue_note`, sin repetir. */
export function parseCapabilities(raw: string): DeclarableCapability[] | string {
  const values = raw.split(/[\s,]+/).filter(Boolean);
  const unknown = values.filter((value) => !(DECLARABLE_CAPABILITIES as readonly string[]).includes(value));
  if (unknown.length > 0) {
    return `--capabilities "${unknown.join(', ')}" no se admite: solo ${DECLARABLE_CAPABILITIES.join(' e ')} (repo_read y execution_request siguen desactivadas)`;
  }
  return DECLARABLE_CAPABILITIES.filter((capability) => values.includes(capability));
}

interface StepInput {
  manifest: ProjectManifest;
  profile: string;
  home: string;
  root: string;
  channelId: string;
  cli: HermesCli;
  host: ReturnType<typeof contextHost>;
  skillFile: string;
  prompts: CliContext['assistantPrompts'];
  /** Token propio entrado por `--tracker-token-stdin`. */
  trackerToken: string | null;
  /** `--use-project-token`: reemplaza o renueva la copia aunque ya exista una credencial. */
  useProjectToken: boolean;
  /** Se pidió el acceso de escritura (terminal, bandera de paso o el paso de control de `init`): habilita la copia automática. */
  writeRequested: boolean;
  capabilities: DeclarableCapability[] | null;
  riskFlag: boolean;
  url: string | null;
}

/** Declara las capacidades en `manifest.advisor.capabilities` (o las retira si la lista queda vacía) y re-sella. */
export async function writeManifestCapabilities(root: string, capabilities: DeclarableCapability[], notify?: (line: string) => void): Promise<void> {
  const updated = await updateManifestBlock(root, 'advisor', (current: unknown) => {
    const next: Record<string, unknown> = { ...((current as Record<string, unknown> | null) ?? {}) };
    if (capabilities.length > 0) {
      next.capabilities = capabilities;
    } else {
      delete next.capabilities;
    }
    return next;
  });
  if (updated.state === 'absent' || updated.state === 'invalid') {
    throw new Error(`manifest.yaml ${updated.state === 'invalid' ? updated.problem : 'no existe'}; no se pueden declarar las capacidades`);
  }
  if (updated.state !== 'unchanged') {
    await loadManifestContext(root);
    await writeInventory(root);
    await sealOrSync(root, notify);
  }
}

/**
 * Los tres pasos opcionales, en orden (dev-cli › Advisor credential and capability steps are opt-in): credencial,
 * capacidades y aceptación del riesgo; después los checks locales y el registro del nivel local de este host.
 */
async function optionalSteps(ctx: CliContext, input: StepInput): Promise<{ report: AdvisorCapabilityReport; flagged: boolean } | number> {
  const { profile, home, root, prompts } = input;
  const projectId = input.manifest.project.id;
  const keys = credentialKeys(projectId);
  const envFile = path.join(home, 'profiles', profile, '.env');
  const harnessEnv = await readHarnessEnv(ctx.root).catch(() => null);
  // 1. Credencial del tracker del advisor para este proyecto (D1/D6): token propio por stdin, o copia automática del token
  // del proyecto cuando se pide el acceso de escritura y el advisor aún no tiene credencial. Sin pregunta de token ni sí/no.
  const trackerToken = input.trackerToken;
  const current = advisorCredential(await readAdvisorEnv(home, profile), projectId);
  const tracker = input.manifest.tracker;
  const projectToken = tracker ? harnessEnv?.[tracker.tokenEnv]?.trim() || null : null;
  if (trackerToken !== null && trackerToken !== '') {
    let url = input.url ?? current?.url ?? (tracker ? harnessEnv?.[tracker.urlEnv]?.trim() : undefined) ?? null;
    if (url === null && prompts) {
      url = ((await prompts.text('URL del tracker (por ejemplo https://gitlab.example.com)')) ?? '').trim() || null;
    }
    if (url === null || !/^https?:\/\/\S+$/.test(url)) {
      ctx.io.err(`advisor: falta una URL http(s) del tracker para ${keys.url} (--tracker-url <url>); no se guardó la credencial`);
      return 2;
    }
    await writeProfileEnv(envFile, { [keys.url]: url.replace(/\/+$/, ''), [keys.token]: trackerToken });
    ctx.io.out(`advisor: credencial del tracker guardada en el .env del advisor (${keys.url}, ${keys.token}); no se muestra`);
  } else if (input.useProjectToken || (input.writeRequested && current === null)) {
    if (projectToken === null || tracker === undefined) {
      if (input.useProjectToken) {
        ctx.io.err(`advisor: --use-project-token: ${(await projectTokenProblem(ctx.root, input.manifest)) ?? 'falta el token del tracker del proyecto'}; no se escribió la credencial`);
        return 2;
      }
      ctx.io.out(
        `advisor: el proyecto no tiene token del tracker${tracker ? ` (${tracker.tokenEnv} en .ai-hub/.env)` : ' (sin manifest.tracker)'}; se salta la credencial y el advisor queda inerte · configura el tracker y después ai-hub advisor enroll --use-project-token, o un token propio con ai-hub advisor enroll --tracker-token-stdin`,
      );
    } else {
      const url = harnessEnv?.[tracker.urlEnv]?.trim() || input.url || current?.url || null;
      if (url === null || !/^https?:\/\/\S+$/.test(url)) {
        ctx.io.err(`advisor: falta una URL http(s) del tracker (${tracker.urlEnv} en .ai-hub/.env o --tracker-url <url>); no se guardó la credencial`);
        return 2;
      }
      await writeProfileEnv(envFile, { [keys.url]: url.replace(/\/+$/, ''), [keys.token]: projectToken });
      ctx.io.out(`advisor: credencial del tracker: copia del token del proyecto (${tracker.tokenEnv} → ${keys.token} en el .env del advisor); no se muestra`);
    }
  } else if (current !== null && input.writeRequested && projectToken !== null && current.token !== projectToken) {
    ctx.io.out(`advisor: el advisor ya tiene una credencial para ${projectId} y no se reemplaza; para usar el token del proyecto: ai-hub advisor enroll --use-project-token`);
  }
  // 2. Capacidades a declarar.
  let capabilities = input.capabilities;
  if (capabilities === null && prompts) {
    const declared = input.manifest.advisor?.capabilities ?? [];
    const chosen = await prompts.multiselect(
      'Capacidades del advisor (solo con la credencial del tracker y el nivel local; vacío = ninguna)',
      DECLARABLE_CAPABILITIES.map((value) => ({ value, label: value === 'issue_create' ? 'issue_create: crear issues con ai::todo tras confirmación' : 'issue_note: añadir notas tras confirmación' })),
      DECLARABLE_CAPABILITIES.filter((value) => declared.includes(value)),
    );
    capabilities = chosen === null ? null : (chosen.filter((value) => (DECLARABLE_CAPABILITIES as readonly string[]).includes(value)) as DeclarableCapability[]);
  }
  if (capabilities !== null) {
    await writeManifestCapabilities(ctx.root, capabilities, (line) => ctx.io.err(line));
  }
  const manifest = (await loadManifestContext(ctx.root)).manifest;
  // 3. Aceptación del riesgo de usuario compartido (persistida en el registro de este host).
  const existing = await readLocalGrant(ctx.root);
  const here = hostname(input.host);
  let accepted = input.riskFlag || (existing?.host === here && existing.riskAccepted);
  if (!input.riskFlag && prompts && !accepted) {
    accepted = (await prompts.confirm(RISK_QUESTION)) === true;
  }
  // Checks locales, en memoria; el registro guarda solo su resultado (nunca valores ni rutas).
  const result = await runLocalChecks({
    manifest,
    home,
    advisorProfile: profile,
    controlProfile: profiles(manifest).control,
    channelId: input.channelId,
    skillFile: input.skillFile,
    expectedSkill: await renderAdvisorProjectSkill(root, projectId, input.channelId),
    harnessEnv,
    shellHost: input.host,
  });
  const grant: LocalGrantRecord = { v: 1, level: 'local', checks: result.checks, riskAccepted: accepted, credential: result.source, host: here, hermesVersion: input.cli.version, verifiedAt: (advisorDeps.now?.() ?? new Date()).toISOString() };
  const flagged = input.trackerToken !== null || input.useProjectToken || input.capabilities !== null || input.riskFlag;
  // Sin terminal ni banderas, y sin registro previo, solo se renderiza la skill (dev-cli › No terminal and no flags).
  if (flagged || prompts !== undefined || existing !== null) {
    await writeLocalGrant(ctx.root, grant);
  }
  for (const [id, ok] of Object.entries(result.checks)) {
    if (!ok) {
      ctx.io.err(`[FAIL] ${id === 'credential_present' ? 'credential_missing' : id}: ${result.details[id as keyof typeof result.details]}`);
    }
  }
  const written = (await readLocalGrant(ctx.root)) ?? null;
  const report = evaluateCapabilities({ manifest, grant: written, isolation: await readIsolation(ctx.root), current: { host: here, hermesVersion: input.cli.version } });
  return { report, flagged };
}

interface CheckInput {
  manifest: ProjectManifest;
  profile: string;
  dir: string;
  home: string;
  cli: HermesCli;
  host: ReturnType<typeof contextHost>;
  root: string | null;
  online: boolean;
}

/** `--check`: solo lectura; perfil, identidad, skills, raíz, shell y claves por presencia; después el nivel y cada capacidad. */
async function checkAdvisor(ctx: CliContext, input: CheckInput): Promise<number> {
  const { manifest, profile, dir, home } = input;
  const rows: Array<[boolean, string]> = [];
  const present = await exists(dir);
  rows.push([present, present ? `perfil: ${profile} (${dir})` : `perfil: ${profile} no existe · ${ADVISOR_ACTION}`]);
  const soul = await fs.readFile(path.join(dir, 'SOUL.md'), 'utf8').catch(() => null);
  const identity = soul !== null && soul === (await readTemplate('hermes-advisor/SOUL.md'));
  rows.push([identity, identity ? 'identidad: SOUL.md del advisor' : soul === null ? 'identidad: falta SOUL.md' : 'identidad: SOUL.md no es la del advisor (no se toca)']);
  const skill = await exists(path.join(dir, 'skills', ADVISOR_SKILL, 'SKILL.md'));
  rows.push([skill, skill ? `skill: ${ADVISOR_SKILL}` : `skill: falta skills/${ADVISOR_SKILL}`]);
  const projectSkill = advisorProjectSkillFile(home, profile, manifest.project.id);
  const recorded = await recordedRepo(projectSkill);
  if (input.root === null) {
    rows.push([false, `root: la raíz de ${ctx.root} no se puede citar con seguridad (comilla, salto de línea o carácter de control) · mueve el proyecto`]);
  } else if (recorded === null) {
    rows.push([false, `root: falta la skill del proyecto skills/${advisorSkillName(manifest.project.id)} · ${ADVISOR_ACTION}`]);
  } else if (recorded.repo !== null && sameRoot(recorded.repo, input.root)) {
    rows.push([true, `root: ${input.root}`]);
  } else {
    rows.push([false, `root: la skill registra ${recorded.repo ?? '(sin raíz)'} y la raíz actual es ${input.root} · ${ADVISOR_ACTION}`]);
  }
  const shell = await shellRow(input.host);
  rows.push([shell.ok, shell.line]);
  const env = parseDotenv(await fs.readFile(path.join(dir, '.env'), 'utf8').catch(() => ''));
  for (const key of ADVISOR_KEYS) {
    rows.push([Boolean(env[key]), `${key}: ${env[key] ? 'presente' : 'falta'}`]);
  }
  for (const [ok, line] of rows) {
    ctx.io.out(`[${ok ? 'OK' : 'FAIL'}] ${line}`);
  }
  const keys = credentialKeys(manifest.project.id);
  const credential = advisorCredential(env, manifest.project.id);
  const grant = await readLocalGrant(ctx.root);
  const source = grant?.credential ?? null;
  ctx.io.out(
    `credencial del tracker del advisor: ${
      credential
        ? `${keys.url} y ${keys.token} presentes · origen: ${source === 'project' ? 'copia del token del proyecto' : source === 'own' ? 'token propio' : 'sin registro local'}`
        : `falta (credential_missing) · ${ADVISOR_ACTION} --use-project-token o --tracker-token-stdin`
    }`,
  );
  // D4: con origen `project`, compara en memoria con `.ai-hub/.env`; avisa sin valores y sin cambiar el código de salida.
  if (credential !== null && source === 'project' && manifest.tracker) {
    const projectToken = (await readHarnessEnv(ctx.root).catch(() => null))?.[manifest.tracker.tokenEnv]?.trim();
    if (projectToken && projectToken !== credential.token) {
      ctx.io.out(`aviso: la copia del advisor (${keys.token}) difiere del token del proyecto (${manifest.tracker.tokenEnv}); el token del proyecto rotó · ai-hub advisor enroll --use-project-token`);
    } else if (!projectToken) {
      ctx.io.out(`aviso: no se pudo comparar la copia con ${manifest.tracker.tokenEnv} de .ai-hub/.env (falta o no se puede leer)`);
    }
  }
  if (input.online) {
    const online = await credentialOnline(manifest, env, advisorDeps.trackerFetch ?? defaultTrackerFetch);
    ctx.io.out(`[${online.ok ? 'OK' : 'FAIL'}] ${online.detail}`);
  }
  const here = hostname(input.host);
  const report = evaluateCapabilities({ manifest, grant, isolation: await readIsolation(ctx.root), current: { host: here, hermesVersion: input.cli.version } });
  ctx.io.out(`nivel: ${report.inert === null ? `${ACTIVE_LABEL} (${here}, Hermes ${input.cli.version})${source === 'project' ? `, ${SHARED_IDENTITY}` : ''}` : statusText(report)}`);
  for (const line of report.lines) {
    ctx.io.out(`capacidad ${line}`);
  }
  if (report.inert?.code === 'local_missing') {
    ctx.io.out('capacidades: repo_read, issue_create, issue_note y execution_request apagadas hasta verificar el aislamiento o registrar el nivel local (ai-hub advisor enroll)');
  }
  return rows.every(([ok]) => ok) ? 0 : 1;
}

/**
 * `--use-project-token` necesita el token del tracker del proyecto: devuelve el problema (archivo y variable) o `null`.
 * Lee `.ai-hub/.env` en memoria y nunca imprime el valor.
 */
async function projectTokenProblem(root: string, manifest: ProjectManifest): Promise<string | null> {
  if (manifest.tracker === undefined) {
    return 'falta manifest.tracker (ai-hub init configura el tracker)';
  }
  const env = await readHarnessEnv(root).catch(() => null);
  if (env === null) {
    return `falta .ai-hub/.env o no se puede leer (se necesita ${manifest.tracker.tokenEnv})`;
  }
  return env[manifest.tracker.tokenEnv]?.trim() ? null : `.ai-hub/.env no tiene ${manifest.tracker.tokenEnv}`;
}
