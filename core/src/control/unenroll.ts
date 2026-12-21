import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadManifestContext } from '../manifest/manifest.js';
import { HermesNotFoundError, HermesVersionError, hermesHome, resolveHermes, supportsCronPause, type HermesCli, type ResolverHost } from './hermes.js';
import { MANAGED_MARK } from './scripts.js';
import { LEGACY_HOST_NAMES, advisorSkillName, profiles, projectHostNames, type ProfileRole } from './profiles.js';
import { dispatchJobName, dispatchScriptName } from './dispatch.js';

/**
 * `ai-hub control unenroll` (named-hermes-profiles, host-profiles › Retiring is part of the installation): retira de
 * Hermes lo que AI-Hub escribió para ESTE proyecto. Solo actúa sobre scripts gestionados cuyo `REPO=` es esta raíz;
 * uno de otra raíz se nombra y no se toca. Un perfil se borra solo con `--delete-profile <control|advisor>` y una
 * confirmación por perfil. Nunca imprime secretos: no lee ningún `.env`.
 */

export type UnenrollMode = 'dry-run' | 'yes';

export interface UnenrollOptions {
  mode: UnenrollMode;
  /** Retira el par heredado (`control-poll.sh`, `gitlab-route.sh`, job `ai-hub-control-poll`) de esta raíz. */
  legacy?: boolean;
  deleteProfiles?: readonly ProfileRole[];
  /** Confirmación por perfil antes de borrarlo; ausente = no se borra ninguno. */
  confirm?: (profile: string) => Promise<boolean>;
  host: ResolverHost;
  hermes?: string;
}

export interface UnenrollOutcome {
  code: number;
  lines: string[];
}

/** Un script de proyecto y el job y la ruta que lo ejecutan. */
export interface ProjectPair {
  script: string;
  job: string;
  routeScript?: string;
  route?: string;
  /** Skill del canal del proyecto en `skills/<skill>/SKILL.md`. */
  skill?: string;
  /** El par heredado comparte nombres entre proyectos: sin su script no hay prueba de la raíz y el job no se toca. */
  shared?: boolean;
  /**
   * El job lleva el id del proyecto en su nombre (despacho): sin su script se retira igual, porque el despacho pudo
   * desactivarse y su script borrarse después de enrolar, y el job no debe quedar activo.
   */
  projectJob?: boolean;
}

/** Comandos manuales de limpieza: pause verificado desde Hermes 0.23.4 (harden 2.5); el borrado, sin verificar. */
export function manualCleanup(profile: string, job: string): string {
  return `hermes -p ${profile} cron pause ${job} y, tras comprobarlo, hermes -p ${profile} cron remove ${job} (borrado sin verificar en este Hermes)`;
}

/** Raíz registrada por un script gestionado (`REPO='…'` o `cd '…'`), y si lleva la marca de AI-Hub. */
export async function recordedRepo(file: string): Promise<{ managed: boolean; repo: string | null } | null> {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  if (text === null) {
    return null;
  }
  // control-poll.sh declara `REPO='…'`; gitlab-route.sh y SKILL.md (sangrado), `cd '…'` (engine/templates/hermes).
  const match = /^\s*(?:REPO=|cd )'([^']*)'/m.exec(text);
  return { managed: MANAGED_MARK.test(text), repo: match ? match[1] : null };
}

/**
 * Misma raíz, sin distinguir separadores ni, en Windows, mayúsculas. Si la ruta existe se compara su destino real
 * (enlace simbólico o junction: installation-context-and-advisor-write D1); si no existe, la ruta tal cual.
 */
export function sameRoot(a: string, b: string): boolean {
  const real = (value: string): string => {
    try {
      return fsSync.realpathSync.native(value);
    } catch {
      return value;
    }
  };
  const norm = (value: string) => {
    const resolved = path.resolve(real(path.resolve(value.replace(/\//g, path.sep)))).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/** Par heredado de 0.17–0.18: un solo script por perfil, sin nombre de proyecto (su job era `pollJob` o el de siempre). */
export function legacyPair(pollJob: string | undefined): ProjectPair {
  return { ...LEGACY_HOST_NAMES, job: pollJob ?? LEGACY_HOST_NAMES.job, shared: true };
}

async function listed(cli: HermesCli, profile: string, kind: 'cron' | 'webhook', name: string): Promise<boolean> {
  const result = await cli.run(['-p', profile, kind, 'list']);
  return result.status === 0 && new RegExp(`(^|[^a-z0-9-])${name.replace(/[-]/g, '\\-')}([^a-z0-9-]|$)`, 'im').test(result.stdout);
}

export async function runUnenroll(root: string, options: UnenrollOptions): Promise<UnenrollOutcome> {
  const manifest = (await loadManifestContext(root)).manifest;
  const names = profiles(manifest);
  const pollJob = manifest.control?.pollJob;
  let cli: HermesCli;
  try {
    cli = await resolveHermes(options.host, options.hermes);
  } catch (error) {
    if (error instanceof HermesNotFoundError || error instanceof HermesVersionError) {
      return { code: 2, lines: [`unenroll: ${error.message}`] };
    }
    throw error;
  }
  const home = hermesHome(options.host);
  const control = names.control;
  const scripts = path.join(home, 'profiles', control, 'scripts');
  const dry = options.mode === 'dry-run';
  const lines: string[] = [`Hermes ${cli.version} · perfil de control ${control} · raíz ${root}`];
  let failed = false;
  const run = async (args: string[], label: string): Promise<boolean> => {
    if (dry) {
      lines.push(`[haría] hermes ${args.join(' ')}`);
      return true;
    }
    const result = await cli.run(args);
    lines.push(`${result.status === 0 ? '[hecho]' : '[falló]'} ${label}`);
    return result.status === 0;
  };

  // named-hermes-profiles 7.2: el par de este proyecto siempre; el heredado solo con --legacy (y si es de esta raíz).
  // issue-driven-orchestration 9.3: el script y el job de despacho del proyecto, siempre: un despacho desactivado
  // después de enroll, o con el script ya borrado, también se retira.
  const dispatchPair: ProjectPair = { script: dispatchScriptName(manifest.project.id), job: dispatchJobName(control, manifest.project.id), projectJob: true };
  const pairs: ProjectPair[] = [
    projectHostNames(control, manifest.project.id, pollJob),
    dispatchPair,
    ...(options.legacy ? [legacyPair(pollJob)] : []),
  ];
  for (const pair of pairs) {
    const file = path.join(scripts, pair.script);
    const recorded = await recordedRepo(file);
    if (recorded === null) {
      lines.push(`[ausente] ${pair.script}: no existe en ${scripts}`);
      if (pair.projectJob && (await listed(cli, control, 'cron', pair.job))) {
        const pausedOk = supportsCronPause(cli.version) ? await run(['-p', control, 'cron', 'pause', pair.job], `job ${pair.job} en pausa`) : true;
        const removed = await run(['-p', control, 'cron', 'remove', pair.job], `job ${pair.job} borrado`);
        if (!removed && !dry) {
          lines.push(`  el borrado del job no está verificado en este Hermes; ${pausedOk && supportsCronPause(cli.version) ? 'queda en pausa' : 'sigue activo'}: ${manualCleanup(control, pair.job)}`);
          failed = failed || !pausedOk || !supportsCronPause(cli.version);
        }
        continue;
      }
      if (pair.shared) {
        // Sin el script no se sabe de qué raíz es el job heredado: se nombra y no se toca.
        if (await listed(cli, control, 'cron', pair.job)) {
          lines.push(`[sin prueba de raíz] job ${pair.job}: no se toca. Limpieza manual si es de este proyecto: ${manualCleanup(control, pair.job)}`);
        }
        continue;
      }
    } else if (!recorded.managed) {
      lines.push(`[ajeno] ${pair.script}: sin marca de AI-Hub; se deja intacto`);
      continue;
    } else if (recorded.repo === null || !sameRoot(recorded.repo, root)) {
      lines.push(`[otra raíz] ${pair.script} y el job ${pair.job} pertenecen a ${recorded.repo ?? '(sin REPO)'}; no se tocan. Limpieza manual: ${manualCleanup(control, pair.job)}`);
      continue;
    }
    if (await listed(cli, control, 'cron', pair.job)) {
      const pausedOk = supportsCronPause(cli.version) ? await run(['-p', control, 'cron', 'pause', pair.job], `job ${pair.job} en pausa`) : true;
      const removed = await run(['-p', control, 'cron', 'remove', pair.job], `job ${pair.job} borrado`);
      if (!removed && !dry) {
        lines.push(`  el borrado del job no está verificado en este Hermes; ${pausedOk && supportsCronPause(cli.version) ? 'queda en pausa' : 'sigue activo'}: ${manualCleanup(control, pair.job)}`);
        failed = failed || !pausedOk || !supportsCronPause(cli.version);
      }
    } else {
      lines.push(`[ausente] job ${pair.job}: no está listado en ${control}`);
    }
    if (pair.route && pair.routeScript) {
      const route = await recordedRepo(path.join(scripts, pair.routeScript));
      if (route?.managed && route.repo !== null && sameRoot(route.repo, root) && (await listed(cli, control, 'webhook', pair.route))) {
        failed = !(await run(['-p', control, 'webhook', 'remove', pair.route], `ruta ${pair.route} retirada`)) || failed;
      }
    }
    for (const name of [pair.script, pair.routeScript, `.${pair.script}.orphan-notified`].filter((item): item is string => Boolean(item))) {
      const target = path.join(scripts, name);
      const state = await recordedRepo(target);
      if (state === null && !name.endsWith('.orphan-notified')) {
        continue;
      }
      if (name.endsWith('.orphan-notified') || (state?.managed && state.repo !== null && sameRoot(state.repo, root))) {
        if (dry) {
          lines.push(`[haría] borrar ${target}`);
        } else if (await fs.rm(target).then(() => true, () => false)) {
          lines.push(`[hecho] ${target} borrado`);
        }
      }
    }
    if (pair.skill) {
      // La skill del proyecto (o la heredada, con --legacy) se retira solo si su `cd` es esta raíz.
      const dir = path.join(home, 'profiles', control, 'skills', pair.skill);
      const skill = await recordedRepo(path.join(dir, 'SKILL.md'));
      if (skill !== null && skill.managed && skill.repo !== null && sameRoot(skill.repo, root)) {
        if (dry) {
          lines.push(`[haría] borrar ${dir}`);
        } else if (await fs.rm(dir, { recursive: true }).then(() => true, () => false)) {
          lines.push(`[hecho] ${dir} borrado`);
        }
      } else if (skill !== null) {
        lines.push(`[${skill.managed ? 'otra raíz' : 'ajeno'}] skill ${pair.skill}: ${skill.managed ? `pertenece a ${skill.repo ?? '(sin raíz)'}` : 'sin marca de AI-Hub'}; no se toca`);
      }
    }
  }

  // installation-context-and-advisor-write D3: la skill del advisor de este proyecto, solo si su `cd` es esta raíz.
  {
    const dir = path.join(home, 'profiles', names.advisor, 'skills', advisorSkillName(manifest.project.id));
    const skill = await recordedRepo(path.join(dir, 'SKILL.md'));
    if (skill !== null && skill.managed && skill.repo !== null && sameRoot(skill.repo, root)) {
      if (dry) {
        lines.push(`[haría] borrar ${dir}`);
      } else if (await fs.rm(dir, { recursive: true }).then(() => true, () => false)) {
        lines.push(`[hecho] ${dir} borrado`);
      }
    } else if (skill !== null) {
      lines.push(`[${skill.managed ? 'otra raíz' : 'ajeno'}] skill ${advisorSkillName(manifest.project.id)}: ${skill.managed ? `pertenece a ${skill.repo ?? '(sin raíz)'}` : 'sin marca de AI-Hub'}; no se toca`);
    }
  }

  for (const role of options.deleteProfiles ?? []) {
    const profile = names[role];
    const dir = path.join(home, 'profiles', profile);
    const present = await fs.access(dir).then(() => true, () => false);
    if (!present) {
      lines.push(`[ausente] perfil ${profile} (${role}): no existe`);
      continue;
    }
    if (dry) {
      lines.push(`[haría] hermes profile delete ${profile} (pide confirmación)`);
      continue;
    }
    if (!options.confirm || !(await options.confirm(profile))) {
      lines.push(`[sin confirmar] perfil ${profile} (${role}): no se borra`);
      continue;
    }
    const deleted = await run(['profile', 'delete', profile], `perfil ${profile} (${role}) borrado`);
    if (!deleted) {
      lines.push(`  no se pudo borrar con Hermes; retíralo tú: hermes profile delete ${profile} (sin verificar en este Hermes)`);
      failed = true;
    }
  }
  return { code: failed ? 1 : 0, lines };
}
