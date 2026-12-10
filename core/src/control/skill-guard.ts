import fs from 'node:fs/promises';
import path from 'node:path';
import { loadManifestContext } from '../manifest/manifest.js';
import { MANAGED_MARK } from './scripts.js';
import { recordedRepo, sameRoot } from './unenroll.js';

/**
 * Guardas de varias instalaciones en un perfil (installation-context-and-advisor-write D5; host-profiles › Projects
 * sharing a profile are bound to their own channels). Antes de escribir nada en Hermes, un enrolamiento rechaza:
 * - un canal que ya atiende la skill gestionada de OTRO proyecto en el mismo perfil (el control y el advisor de un mismo
 *   proyecto viven en perfiles distintos y pueden compartir canal);
 * - el mismo id de proyecto cuya skill gestionada registra otra raíz que todavía existe y contiene ese proyecto (un
 *   segundo checkout). Si esa raíz ya no existe o contiene otro proyecto, el proyecto se movió y re-enrolar es lo esperado.
 * Solo lee las skills gestionadas (con la marca de AI-Hub); una skill sin marca es de la persona y no cuenta.
 */

/** Metadatos legibles que las plantillas gestionadas escriben en cada skill de proyecto. */
export const SKILL_BINDING = /<!-- ai-hub-skill: project=([a-z][a-z0-9-]*) channel=([^ ]+) -->/;

export interface SkillBinding {
  dir: string;
  project: string | null;
  channel: string | null;
  root: string | null;
}

/** Skills gestionadas de un perfil con su proyecto, canal y raíz (las de 0.19–0.20 se leen por nombre y descripción). */
export async function managedSkillBindings(profileDir: string): Promise<SkillBinding[]> {
  const skillsDir = path.join(profileDir, 'skills');
  const entries = await fs.readdir(skillsDir, { withFileTypes: true }).catch(() => []);
  const bindings: SkillBinding[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const file = path.join(skillsDir, entry.name, 'SKILL.md');
    const text = await fs.readFile(file, 'utf8').catch(() => null);
    if (text === null || !MANAGED_MARK.test(text)) {
      continue;
    }
    const meta = SKILL_BINDING.exec(text);
    const legacyProject = /^ai-hub-control-([a-z][a-z0-9-]*)$/.exec(entry.name)?.[1] ?? null;
    const legacyChannel = /Discord channel `?([0-9]{5,})`?/.exec(text)?.[1] ?? null;
    bindings.push({
      dir: entry.name,
      project: meta?.[1] ?? legacyProject,
      channel: meta?.[2] ?? legacyChannel,
      root: (await recordedRepo(file))?.repo ?? null,
    });
  }
  return bindings;
}

async function holdsProject(root: string, projectId: string): Promise<boolean> {
  return loadManifestContext(root).then(
    (context) => context.manifest.project.id === projectId,
    () => false,
  );
}

/**
 * Motivo del rechazo (`null` = se puede escribir). `profile` es el perfil que se va a escribir; `root`, la raíz canónica
 * de esta instalación.
 */
export async function bindingConflict(
  profileDir: string,
  input: { profile: string; project: string; channel: string | undefined; root: string },
): Promise<string | null> {
  for (const binding of await managedSkillBindings(profileDir)) {
    if (binding.project === null) {
      continue;
    }
    if (binding.project !== input.project) {
      if (input.channel !== undefined && binding.channel === input.channel) {
        return `el canal ${input.channel} ya lo atiende el proyecto ${binding.project} (skills/${binding.dir}) en el perfil ${input.profile}; cada proyecto de un perfil compartido usa su propio canal. Elige otro canal; no se escribió nada`;
      }
      continue;
    }
    if (binding.root !== null && !sameRoot(binding.root, input.root) && (await holdsProject(binding.root, input.project))) {
      return `el proyecto ${input.project} ya está inscrito en el perfil ${input.profile} desde ${binding.root}; un segundo checkout no puede reemplazarlo. Retíralo desde ${binding.root} con ai-hub control unenroll --yes, o trabaja desde esa carpeta; no se escribió nada`;
    }
  }
  return null;
}
