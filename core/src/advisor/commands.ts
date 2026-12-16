import os from 'node:os';
import path from 'node:path';
import type { CliContext, ParsedArgs } from '../cli/types.js';
import { loadManifestContext, type ProjectManifest } from '../manifest/manifest.js';
import { appendRunEvent, newRunId } from '../harness/runs.js';
import { HermesNotFoundError, HermesVersionError, hermesHome, resolveHermes, type ResolverHost } from '../control/hermes.js';
import { contextHost, readStdin } from '../control/onboard-step.js';
import { envList } from '../control/profile-env.js';
import { profiles } from '../control/profiles.js';
import { advisorWritesSupported, defaultTrackerFetch, projectProblem, resolveProject, SET_PROJECT_ACTION, trackerDescriptor, type TrackerFetch } from '../control/tracker.js';
import { defaultHost, type PrivateStorageHost } from '../writes/private-storage.js';
import { advisorCapabilities } from './capabilities.js';
import { AdvisorClient, AdvisorClientError } from './client.js';
import { AUTHOR_AUTO, resolveAutoAuthor } from './author.js';
import { advisorCredential, readAdvisorEnv } from './credential.js';
import { confirmDraft, createDraft, DraftError } from './drafts.js';
import { advisorDraftsDir } from './storage.js';
import { releaseWrite, reserveWrite } from './rate.js';

/**
 * `ai-hub advisor draft` y `ai-hub advisor confirm` (installation-context-and-advisor-write D9; dev-cli › Advisor draft
 * command, › Advisor confirm command). Los ejecuta solo la skill del proyecto, desde la raíz registrada y con
 * `--project`. El contenido entra por la entrada estándar (heredoc con delimitador fijo). `confirm` comprueba, en orden y
 * parando en el primer fallo: proyecto, allowlist, capacidad efectiva, límite de ritmo, proyecto resuelto y tracker
 * soportado, credencial y borrador; marca el borrador usado justo antes de la primera petición. Nunca carga
 * `.ai-hub/.env`: la credencial sale del `.env` del advisor. Nunca imprime la credencial.
 *
 * advisor-activation-and-threads: `draft` calcula la misma capacidad que `confirm` antes de guardar nada (D1), y
 * `--author auto` resuelve el autor desde la allowlist del advisor, en memoria y solo con un único usuario y sin roles
 * (D6 a); la skill nunca lee ni pide el id.
 */

export const DRAFT_DELIMITER = 'AI_HUB_DRAFT_END';
export const DRAFT_USAGE = 'uso: ai-hub advisor draft --project <id> --author <id>|auto --channel <id> --kind issue|note [--iid <n>]  (contenido por la entrada estándar)';
export const CONFIRM_USAGE = 'uso: ai-hub advisor confirm --project <id> --author <id>|auto --channel <id> --kind issue|note [--iid <n>] -- <token>  (el mismo contenido por la entrada estándar)';

/** Dependencias inyectables (tests): fetch del tracker, reloj, host del almacén privado y nombre del host. */
export const advisorDeps: { trackerFetch?: TrackerFetch; now?: () => Date; privateHost?: PrivateStorageHost; hostname?: () => string } = {};

interface Common {
  project: string;
  author: string;
  channel: string;
  kind: 'issue' | 'note';
  iid: number | null;
}

function flag(args: ParsedArgs, name: string): string | null {
  const value = args.flags[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function common(args: ParsedArgs): Common | string {
  const project = flag(args, 'project');
  const author = flag(args, 'author');
  const channel = flag(args, 'channel');
  const kind = flag(args, 'kind');
  const iidText = flag(args, 'iid');
  if (project === null || author === null || channel === null || (kind !== 'issue' && kind !== 'note')) {
    return 'faltan --project, --author, --channel o --kind issue|note';
  }
  if (kind === 'note' && (iidText === null || !/^[1-9][0-9]{0,9}$/.test(iidText))) {
    return '--kind note necesita --iid <n> (número de la issue)';
  }
  if (kind === 'issue' && iidText !== null) {
    return '--iid solo vale con --kind note';
  }
  return { project, author, channel, kind, iid: kind === 'note' ? Number(iidText) : null };
}

/** Texto del borrador normalizado (LF, sin el salto final del heredoc) o el motivo del rechazo. */
function draftText(raw: string, kind: 'issue' | 'note'): { text: string; title: string; body: string } | string {
  const text = raw.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (text.split('\n').some((line) => line.trim() === DRAFT_DELIMITER)) {
    return `el contenido contiene la línea ${DRAFT_DELIMITER}, reservada para el heredoc de la skill; quítala`;
  }
  if (text.trim() === '') {
    return 'el contenido está vacío (por la entrada estándar)';
  }
  if (kind === 'note') {
    return { text, title: '', body: text };
  }
  const [title, ...rest] = text.split('\n');
  return { text, title: title.trim(), body: rest.join('\n').replace(/^\n+/, '') };
}

/** Contenido ligado al borrador: tipo, issue y texto (otro tipo o issue invalida el token). */
function bound(input: Common, text: string): string {
  return `${input.kind}\n${input.iid ?? ''}\n${text}`;
}

interface Scope {
  manifest: ProjectManifest;
  host: ResolverHost;
  home: string;
  profile: string;
  env: Record<string, string>;
  /** Autor efectivo: el de `--author <id>` o el resuelto por `--author auto`. */
  author: string;
}


/** Proyecto (exit 2), autor (`--author auto`) y allowlist del advisor (exit 1), en ese orden. */
async function scope(input: Common, ctx: CliContext): Promise<Scope | number> {
  const manifest = (await loadManifestContext(ctx.root)).manifest;
  if (input.project !== manifest.project.id) {
    ctx.io.err(`project_mismatch: la skill es del proyecto ${input.project} y ${ctx.root} contiene ${manifest.project.id}; no se escribe nada. Vuelve a inscribir el advisor desde la carpeta del proyecto (ai-hub advisor enroll)`);
    return 2;
  }
  const host = contextHost(ctx);
  const home = hermesHome(host);
  const profile = profiles(manifest).advisor;
  const env = await readAdvisorEnv(home, profile);
  let author = input.author;
  if (author === AUTHOR_AUTO) {
    const resolved = resolveAutoAuthor(env);
    if (resolved === null) {
      ctx.io.err(`author_ambiguous: no se puede identificar al autor: --author auto exige exactamente un usuario en la allowlist del advisor ${profile} y ningún rol permitido; no se guarda ni se envía nada`);
      return 1;
    }
    author = resolved;
  }
  if (!envList(env.DISCORD_ALLOWED_USERS).includes(author)) {
    ctx.io.err(`author_not_allowed: el autor ${author} no está en la allowlist del advisor ${profile}; no se guarda nada`);
    return 1;
  }
  if (!envList(env.DISCORD_ALLOWED_CHANNELS).includes(input.channel)) {
    ctx.io.err(`channel_not_allowed: el canal ${input.channel} no está en la allowlist del advisor ${profile}; no se guarda nada`);
    return 1;
  }
  return { manifest, host, home, profile, env, author };
}

async function readContent(ctx: CliContext): Promise<string> {
  return (ctx.stdin ?? readStdin)();
}

/**
 * Capacidad efectiva para el tipo pedido, recalculada ahora (registro local, host, versión de Hermes, declaración y
 * anulación 2.3/2.8). La comparten `draft` (D1) y `confirm` (paso 3) para que no diverjan.
 */
async function capabilityFor(input: Common, scoped: Scope, ctx: CliContext): Promise<{ capability: 'issue_create' | 'issue_note'; enabled: boolean; reason: string }> {
  const capability = input.kind === 'issue' ? 'issue_create' : 'issue_note';
  const report = await advisorCapabilities(ctx.root, { host: scoped.host.hostname ?? advisorDeps.hostname?.() ?? os.hostname(), hermesVersion: await currentHermes(scoped.host) }, scoped.manifest);
  const row = report.rows.find((item) => item.capability === capability);
  return { capability, enabled: row?.enabled === true, reason: row?.reason ?? 'sin motivo' };
}

export async function cmdAdvisorDraft(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const input = common(args);
  if (typeof input === 'string') {
    ctx.io.err(`${input}\n${DRAFT_USAGE}`);
    return 2;
  }
  const scoped = await scope(input, ctx);
  if (typeof scoped === 'number') {
    return scoped;
  }
  // D1: sin la capacidad del tipo pedido no se guarda nada ni se emite un token que no se podría confirmar.
  const gate = await capabilityFor(input, scoped, ctx);
  if (!gate.enabled) {
    ctx.io.err(`capability_disabled: ${gate.capability} desactivada (${gate.reason}); no se guarda nada · ai-hub advisor enroll`);
    return 1;
  }
  const content = draftText(await readContent(ctx), input.kind);
  if (typeof content === 'string') {
    ctx.io.err(`draft_invalid: ${content}; no se guarda nada`);
    return 1;
  }
  const now = advisorDeps.now?.() ?? new Date();
  try {
    const dir = await advisorDraftsDir(ctx.root, scoped.home, scoped.profile, input.project, advisorDeps.privateHost ?? defaultHost());
    const draft = await createDraft(ctx.root, { content: bound(input, content.text), author: scoped.author, channel: input.channel, now }, { dir });
    ctx.io.out(`borrador del advisor · proyecto ${input.project} · ${input.kind === 'issue' ? 'issue nueva' : `nota en #${input.iid}`}`);
    if (input.kind === 'issue') {
      ctx.io.out(`título: ${content.title}`);
    }
    ctx.io.out(`caduca: ${draft.expiresAt}`);
    ctx.io.out(`token de confirmación: ${draft.token}`);
    ctx.io.out(`Para crearla, el mismo autor responde en este canal con el token antes de que caduque. Nada se ha escrito en el tracker.`);
    return 0;
  } catch (error) {
    if (error instanceof DraftError) {
      ctx.io.err(`${error.reasonCode === 'private_storage' ? 'private_storage_invalid' : error.reasonCode}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

async function currentHermes(host: ResolverHost): Promise<string | null> {
  try {
    return (await resolveHermes(host)).version;
  } catch (error) {
    if (error instanceof HermesNotFoundError || error instanceof HermesVersionError) {
      return null;
    }
    throw error;
  }
}

function originNote(input: Common, author: string): string {
  return `Creada por el advisor de AI-Hub a petición del autor ${author} en el canal ${input.channel}, tras su confirmación.`;
}

export async function cmdAdvisorConfirm(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const input = common(args);
  const token = args.passthrough?.[0]?.trim() ?? '';
  if (typeof input === 'string' || token === '' || (args.passthrough?.length ?? 0) > 1) {
    ctx.io.err(`${typeof input === 'string' ? input : 'falta el token después de --'}\n${CONFIRM_USAGE}`);
    return 2;
  }
  // 1–2. Proyecto y allowlist.
  const scoped = await scope(input, ctx);
  if (typeof scoped === 'number') {
    return scoped;
  }
  const { manifest, env } = scoped;
  const now = advisorDeps.now?.() ?? new Date();
  // 3. Capacidad efectiva, recalculada ahora (registro local, host, versión de Hermes, declaración y anulación 2.3/2.8).
  const gate = await capabilityFor(input, scoped, ctx);
  if (!gate.enabled) {
    ctx.io.err(`capability_disabled: ${gate.capability} desactivada (${gate.reason}); no se envía nada y el borrador sigue sin usar`);
    return 1;
  }
  // 4. Límite de ritmo persistido: la plaza se reserva y se libera si algo posterior lo rechaza.
  const reservation = await reserveWrite(ctx.root, input.project, now.getTime());
  if (reservation === null) {
    ctx.io.err(`rate_limited: el advisor ya hizo 10 escrituras en la última hora en ${input.project}; no se envía nada y el borrador sigue sin usar`);
    return 1;
  }
  const refuse = async (line: string): Promise<number> => {
    await releaseWrite(ctx.root, input.project, reservation);
    ctx.io.err(line);
    return 1;
  };
  // 5. Proyecto resuelto desde el manifiesto (nunca desde .ai-hub/.env) y tracker con cliente del advisor.
  if (!advisorWritesSupported(manifest.tracker?.kind)) {
    return refuse(`tracker_unsupported: ${manifest.tracker ? `tracker ${manifest.tracker.kind} sin cliente del advisor` : 'sin manifest.tracker'}; no se envía nada`);
  }
  const descriptor = trackerDescriptor(manifest.tracker.kind);
  const resolution = resolveProject(manifest, {}, descriptor);
  if (resolution.state !== 'resolved') {
    return refuse(`project_unresolved: ${projectProblem(resolution, descriptor)} · ${SET_PROJECT_ACTION}; no se envía nada`);
  }
  // 6. Credencial propia del advisor para este proyecto.
  const credential = advisorCredential(env, input.project);
  if (credential === null) {
    return refuse(`credential_missing: falta la credencial del tracker del advisor para ${input.project} · ai-hub advisor enroll; no se envía nada`);
  }
  // 7. Borrador: mismo autor, canal y contenido, sin caducar ni usar. Se marca usado justo antes de la primera petición.
  const content = draftText(await readContent(ctx), input.kind);
  if (typeof content === 'string') {
    return refuse(`draft_changed: ${content}; no se envía nada`);
  }
  try {
    const dir = await advisorDraftsDir(ctx.root, scoped.home, scoped.profile, input.project, advisorDeps.privateHost ?? defaultHost());
    await confirmDraft(ctx.root, { token, author: scoped.author, channel: input.channel, content: bound(input, content.text), now }, { dir });
  } catch (error) {
    if (error instanceof DraftError) {
      return refuse(`${error.reasonCode === 'private_storage' ? 'private_storage_invalid' : error.reasonCode}: ${error.message}`);
    }
    await releaseWrite(ctx.root, input.project, reservation);
    throw error;
  }
  const client = new AdvisorClient({ base: credential.url, project: resolution.raw, token: credential.token, fetch: advisorDeps.trackerFetch ?? defaultTrackerFetch, writesEnabled: true, now: () => now });
  const record = async (iid: number): Promise<void> => {
    // Telemetría cerrada: tipo e iid, nunca contenido ni credencial.
    await appendRunEvent(ctx.root, { ts: now.toISOString(), run: newRunId(now), kind: 'step', step: 'advisor_write', reason_code: input.kind, origin: 'advisor', links: { issue: iid } }).catch(() => undefined);
  };
  if (input.kind === 'note') {
    try {
      await client.note(input.iid as number, `${content.body}\n\n— ${originNote(input, scoped.author)}`);
    } catch (error) {
      ctx.io.err(`tracker_error: la nota en #${input.iid} no se creó (${describe(error)}); el borrador quedó consumido: pide uno nuevo`);
      return 1;
    }
    await record(input.iid as number);
    ctx.io.out(`advisor: nota creada en #${input.iid} de ${resolution.raw}`);
    return 0;
  }
  let iid: number;
  try {
    const created = (await client.createIssue(content.title, content.body)) as { iid?: unknown };
    if (typeof created?.iid !== 'number') {
      throw new Error('respuesta sin iid');
    }
    iid = created.iid;
  } catch (error) {
    ctx.io.err(`tracker_error: la issue no se creó (${describe(error)}); el borrador quedó consumido: pide uno nuevo`);
    return 1;
  }
  await record(iid);
  try {
    await client.note(iid, originNote(input, scoped.author));
  } catch (error) {
    ctx.io.err(`origin_note_failed: la issue #${iid} se creó en ${resolution.raw} con ai::todo, pero falta su nota de origen (${describe(error)}); no se crea otra issue`);
    return 1;
  }
  ctx.io.out(`advisor: issue #${iid} creada en ${resolution.raw} con ai::todo y nota de origen`);
  return 0;
}

function describe(error: unknown): string {
  if (error instanceof AdvisorClientError) {
    return `${error.reasonCode}: ${error.message}`;
  }
  return (error instanceof Error ? error.message : String(error)).split('\n')[0];
}

export { path as _path };
