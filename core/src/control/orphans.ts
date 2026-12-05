import fs from 'node:fs/promises';
import path from 'node:path';
import { LEGACY_HOST_NAMES, pollJobName } from './profiles.js';
import { manualCleanup, recordedRepo, sameRoot } from './unenroll.js';

/**
 * Scripts de poll huérfanos y desactualizados (host-profiles › Orphaned and foreign project scripts are reported,
 * never changed): se leen solo los scripts gestionados por AI-Hub en `scripts/` de los perfiles configurados; nunca
 * el almacén de jobs de Hermes, nunca se ejecuta Hermes y nunca se cambia nada.
 */

/** `legacy`: el par heredado (`control-poll.sh`) de esta raíz; se informa y solo lo retira `unenroll --legacy`. */
export type ScriptKind = 'own' | 'legacy' | 'orphan' | 'stale' | 'foreign';

export interface ScriptFinding {
  profile: string;
  script: string;
  file: string;
  repo: string | null;
  /** Proyecto del nombre del script; `null` = par heredado `control-poll.sh`. */
  project: string | null;
  job: string;
  kind: ScriptKind;
}

const POLL_SCRIPT = /^control-poll(?:-([a-z][a-z0-9-]*))?\.sh$/;

async function present(repo: string): Promise<boolean> {
  const entries = await fs.readdir(repo.replace(/\//g, path.sep)).catch(() => null);
  return entries !== null && entries.length > 0;
}

export async function scanPollScripts(home: string, profileNames: readonly string[], root: string, projectId: string): Promise<ScriptFinding[]> {
  const findings: ScriptFinding[] = [];
  for (const profile of [...new Set(profileNames)]) {
    const dir = path.join(home, 'profiles', profile, 'scripts');
    const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => POLL_SCRIPT.test(name)).sort();
    for (const script of names) {
      const file = path.join(dir, script);
      const recorded = await recordedRepo(file);
      if (!recorded?.managed) {
        continue;
      }
      const project = POLL_SCRIPT.exec(script)?.[1] ?? null;
      const job = project === null ? LEGACY_HOST_NAMES.job : pollJobName(profile, project);
      const repo = recorded.repo;
      let kind: ScriptKind;
      if (repo === null || !(await present(repo))) {
        kind = 'orphan';
      } else if (sameRoot(repo, root)) {
        kind = project === null ? 'legacy' : 'own';
      } else if (project === projectId) {
        kind = 'stale';
      } else {
        kind = 'foreign';
      }
      findings.push({ profile, script, file, repo, project, job, kind });
    }
  }
  return findings;
}

/** Línea de diagnóstico de un hallazgo que pide acción (huérfano o desactualizado). */
export function findingLine(finding: ScriptFinding): string | null {
  if (finding.kind === 'orphan') {
    return `huérfano: ${finding.profile}/${finding.script} apunta a ${finding.repo ?? '(sin REPO)'}, que no existe o está vacío; retira su job a mano: ${manualCleanup(finding.profile, finding.job)}`;
  }
  if (finding.kind === 'legacy') {
    return `heredado: ${finding.profile}/${finding.script} (job ${finding.job}) es el par de 0.17–0.18 de esta raíz; no se reemplaza: retíralo con ai-hub control unenroll --legacy`;
  }
  if (finding.kind === 'stale') {
    return `desactualizado: ${finding.profile}/${finding.script} es de este proyecto pero apunta a ${finding.repo}; reescríbelo con ai-hub control enroll --yes`;
  }
  return null;
}
