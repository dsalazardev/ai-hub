import { createHash } from 'node:crypto';
import type { ProjectManifest } from '../manifest/manifest.js';

/**
 * Nombres de los perfiles de Hermes (named-hermes-profiles, host-profiles › Profile names are chosen by the installer):
 * única fuente. Sin el campo en el manifiesto, los nombres de siempre; ningún lector usa los literales fuera de aquí.
 */

export const DEFAULT_CONTROL_PROFILE = 'hermes-control';
export const DEFAULT_ADVISOR_PROFILE = 'hermes-advisor';

/** Patrón propio de AI-Hub para un nombre de perfil (las reglas de Hermes no están verificadas: design.md › Risks). */
export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const RESERVED_PROFILE = 'default';

export type ProfileRole = 'control' | 'advisor';

export interface ProfileNames {
  control: string;
  advisor: string;
}

export function profiles(manifest: Pick<ProjectManifest, 'control' | 'advisor'> | null | undefined): ProfileNames {
  return {
    control: manifest?.control?.profile ?? DEFAULT_CONTROL_PROFILE,
    advisor: manifest?.advisor?.profile ?? DEFAULT_ADVISOR_PROFILE,
  };
}

/** Motivo por el que un nombre no vale (`null` = válido). `other` es el nombre del otro perfil, si ya se eligió. */
export function profileNameProblem(name: string, other?: string): string | null {
  if (name === RESERVED_PROFILE) {
    return `"${RESERVED_PROFILE}" está reservado para el perfil por defecto de Hermes`;
  }
  if (!PROFILE_NAME.test(name)) {
    return `el nombre debe cumplir ${PROFILE_NAME.source} (minúsculas, dígitos y guiones; empieza por letra o dígito; hasta 40)`;
  }
  if (other !== undefined && name === other) {
    return `el perfil de control y el del advisor deben llamarse distinto ("${name}" ya está elegido)`;
  }
  return null;
}

/** Tope del nombre de un job (`pollJob`: `^[a-z0-9][a-z0-9-]{0,62}$`). */
export const JOB_NAME_MAX = 63;

/**
 * Job del poll de un proyecto (hermes-control › Each project has its own poll script and poll job):
 * `<perfil>-poll-<proyecto>`, recortado con 8 hex del sha256 del id del proyecto si pasa de 63. Determinista.
 */
export function pollJobName(profile: string, projectId: string): string {
  return bounded(`${profile}-poll-${projectId}`, projectId);
}

/** Recorta un nombre derivado del proyecto a 63 con 8 hex del sha256 del id del proyecto. Determinista. */
function bounded(full: string, projectId: string): string {
  if (full.length <= JOB_NAME_MAX) {
    return full;
  }
  const hash = createHash('sha256').update(projectId).digest('hex').slice(0, 8);
  return `${full.slice(0, JOB_NAME_MAX - hash.length - 1).replace(/-+$/, '')}-${hash}`;
}

/** Script del poll de un proyecto en `scripts/` del perfil. */
export function pollScriptName(projectId: string): string {
  return `control-poll-${projectId}.sh`;
}

/**
 * Lo que un proyecto deja en el perfil de control (named-hermes-profiles D3): su script y job de poll y su ruta de
 * GitLab con su script. Dos proyectos en el mismo perfil nunca comparten un nombre.
 */
export interface ProjectHostNames {
  script: string;
  job: string;
  routeScript: string;
  route: string;
  /** Skill de `skills/` que lleva las respuestas del canal de este proyecto a su raíz. */
  skill: string;
}

/** `pollJob` del manifiesto, si existe, sustituye al job derivado. */
export function projectHostNames(profile: string, projectId: string, pollJob?: string): ProjectHostNames {
  return {
    script: pollScriptName(projectId),
    job: pollJob ?? pollJobName(profile, projectId),
    routeScript: `gitlab-route-${projectId}.sh`,
    route: bounded(`ai-hub-gitlab-${projectId}`, projectId),
    skill: bounded(`ai-hub-control-${projectId}`, projectId),
  };
}

/** Skill del advisor de un proyecto (installation-context-and-advisor-write D3): `ai-hub-advisor-<proyecto>`. */
export function advisorSkillName(projectId: string): string {
  return bounded(`ai-hub-advisor-${projectId}`, projectId);
}

/** Par heredado de 0.17–0.18: un solo script, job, ruta y skill por perfil. Se informa y solo se retira con `--legacy`. */
export const LEGACY_HOST_NAMES: ProjectHostNames = {
  script: 'control-poll.sh',
  job: 'ai-hub-control-poll',
  routeScript: 'gitlab-route.sh',
  route: 'ai-hub-gitlab',
  skill: 'ai-hub-control',
};
