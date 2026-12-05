import fs from 'node:fs/promises';
import path from 'node:path';
import type { CliContext, ParsedArgs } from '../cli/types.js';
import { readTemplate } from '../harness/local.js';
import { loadManifestContext } from '../manifest/manifest.js';
import { parseDotenv } from '../env/dotenv.js';
import { HermesNotFoundError, HermesVersionError, hermesHome, resolveHermes } from '../control/hermes.js';
import { checkBotToken, defaultDiscordFetch, tokenMessage, tokenOwner } from '../control/onboard.js';
import { contextHost, readStdin } from '../control/onboard-step.js';
import { profiles } from '../control/profiles.js';
import { ADVISOR_SKILL } from './profile.js';
import { ADVISOR_ACTION, runAdvisorStep } from './enroll.js';

/**
 * `ai-hub advisor enroll` (named-hermes-profiles 8.4; dev-cli › Advisor enrolment can be resumed alone): crea o completa
 * el perfil del advisor configurado sin tocar el de control. El token entra por una entrada enmascarada o por
 * `--discord-token-stdin`, nunca como valor de un flag. `--check` solo lee y `--dry-run` no escribe nada.
 */

export const ADVISOR_USAGE = 'uso: ai-hub advisor enroll [--check | --dry-run] [--discord-token-stdin] [--hermes <ruta>]';

/** Claves del `.env` del advisor que se comprueban por presencia; los valores nunca se imprimen. */
export const ADVISOR_KEYS = ['DISCORD_BOT_TOKEN', 'DISCORD_ALLOWED_USERS', 'DISCORD_ALLOWED_CHANNELS'] as const;

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);

export async function cmdAdvisor(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [sub] = args.positionals;
  if (sub !== 'enroll' || (args.flags.check && args.flags['dry-run'])) {
    ctx.io.err(ADVISOR_USAGE);
    return 2;
  }
  if (args.flags['discord-token'] !== undefined) {
    ctx.io.err('--discord-token no se admite: el token del bot se lee solo de la entrada estándar con --discord-token-stdin');
    return 2;
  }
  const manifest = (await loadManifestContext(ctx.root)).manifest;
  const profile = profiles(manifest).advisor;
  const host = contextHost(ctx);
  const hermes = typeof args.flags.hermes === 'string' ? args.flags.hermes : undefined;
  try {
    await resolveHermes(host, hermes);
  } catch (error) {
    if (error instanceof HermesNotFoundError || error instanceof HermesVersionError) {
      ctx.io.err(`advisor: ${error.message}`);
      return 2;
    }
    throw error;
  }
  const dir = path.join(hermesHome(host), 'profiles', profile);
  if (args.flags.check) {
    return checkAdvisor(ctx, profile, dir);
  }
  const control = manifest.control;
  const approvers = control?.approvers ?? [];
  const channelId = manifest.advisor?.channelId ?? control?.channelId;
  if (control === undefined || approvers.length === 0 || channelId === undefined) {
    ctx.io.err(`advisor: falta manifest.control con canal y aprobadores; conecta primero el plano de control (ai-hub init o ai-hub control enroll). No se escribió nada.`);
    return 2;
  }
  if (args.flags['dry-run']) {
    const present = await exists(dir);
    ctx.io.out(`advisor ${profile} (${dir}) · dry-run: no se escribe nada`);
    if (!present) {
      ctx.io.out(`[haría] hermes profile create ${profile} --no-skills`);
    }
    ctx.io.out(`[haría] identidad SOUL.md y skill skills/${ADVISOR_SKILL} (solo si faltan)`);
    ctx.io.out(`[haría] .env del perfil: ${ADVISOR_KEYS.join(', ')}, DISCORD_HOME_CHANNEL`);
    ctx.io.out(`[haría] manifest.advisor (canal ${channelId})`);
    return 0;
  }
  let token: string;
  if (args.flags['discord-token-stdin']) {
    token = (await (ctx.stdin ?? readStdin)()).trim();
  } else {
    const interactive = ctx.interactive ?? (process.stdout.isTTY === true && process.stdin.isTTY === true);
    const prompts = ctx.assistantPrompts ?? (interactive ? (await import('../cli/assistant-clack.js')).clackPrompts : undefined);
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
  const owner = await tokenOwner(hermesHome(host), token, profile);
  if (owner !== null) {
    ctx.io.err(`advisor: ese token es el bot del perfil "${owner}"; el advisor ${profile} necesita su propio bot (no se escribió nada)`);
    return 1;
  }
  const outcome = await runAdvisorStep(ctx.root, { profile, token, approver: approvers.join(','), channelId }, {
    host,
    ...(hermes ? { hermes } : {}),
    notify: (line) => ctx.io.err(line),
  });
  for (const line of outcome.lines) {
    (outcome.report.state === 'completada' ? ctx.io.out : ctx.io.err)(line);
  }
  return outcome.report.state === 'completada' ? 0 : 1;
}

/** `--check`: solo lectura; perfil, identidad, skill y claves del `.env` por presencia. */
async function checkAdvisor(ctx: CliContext, profile: string, dir: string): Promise<number> {
  const rows: Array<[boolean, string]> = [];
  const present = await exists(dir);
  rows.push([present, present ? `perfil: ${profile} (${dir})` : `perfil: ${profile} no existe · ${ADVISOR_ACTION}`]);
  const soul = await fs.readFile(path.join(dir, 'SOUL.md'), 'utf8').catch(() => null);
  const identity = soul !== null && soul === (await readTemplate('hermes-advisor/SOUL.md'));
  rows.push([identity, identity ? 'identidad: SOUL.md del advisor' : soul === null ? 'identidad: falta SOUL.md' : 'identidad: SOUL.md no es la del advisor (no se toca)']);
  const skill = await exists(path.join(dir, 'skills', ADVISOR_SKILL, 'SKILL.md'));
  rows.push([skill, skill ? `skill: ${ADVISOR_SKILL}` : `skill: falta skills/${ADVISOR_SKILL}`]);
  const env = parseDotenv(await fs.readFile(path.join(dir, '.env'), 'utf8').catch(() => ''));
  for (const key of ADVISOR_KEYS) {
    rows.push([Boolean(env[key]), `${key}: ${env[key] ? 'presente' : 'falta'}`]);
  }
  for (const [ok, line] of rows) {
    ctx.io.out(`[${ok ? 'OK' : 'FAIL'}] ${line}`);
  }
  ctx.io.out('capacidades: repo_read, issue_create, issue_note y execution_request apagadas hasta verificar el aislamiento');
  return rows.every(([ok]) => ok) ? 0 : 1;
}
