import fs from 'node:fs/promises';
import path from 'node:path';
import { readTemplate } from '../harness/local.js';
import { createExclusive } from '../writes/proposals.js';
import { DEFAULT_ADVISOR_PROFILE, advisorSkillName } from '../control/profiles.js';
import { render } from '../control/enroll.js';
import { replaceManagedScript, scriptState, type ScriptState } from '../control/scripts.js';

/**
 * Perfil del advisor (R-078, R-080): identidad y skill propias en un perfil distinto del de control. Los
 * archivos se crean en exclusiva (D-65): uno existente nunca se sobrescribe y se informa. El perfil de control no se
 * toca. El token del bot y el almacenamiento son del advisor; nunca hay una ruta al `.env` de control.
 *
 * installation-context-and-advisor-write D3: la skill compartida `ai-hub-advisor` (v=2) ya no nombra ningún comando y
 * remite a la skill del canal; cada proyecto tiene la suya, `ai-hub-advisor-<proyecto>`, con su raíz, su id y su canal.
 * Una skill gestionada desactualizada se sustituye con copia; una sin la marca de AI-Hub es de la persona y no se toca.
 */

/** Nombre por defecto; el configurado sale de `profiles(manifest).advisor` (named-hermes-profiles 6.1). */
export const ADVISOR_PROFILE = DEFAULT_ADVISOR_PROFILE;
export const ADVISOR_SKILL = 'ai-hub-advisor';
export const ADVISOR_PROJECT_TEMPLATE = 'hermes-advisor/project-SKILL.md';
const SKILL_TARGET = 'hermes-advisor-profile';

export interface AdvisorProfileResult {
  dir: string;
  created: string[];
  kept: string[];
  /** Skills gestionadas desactualizadas sustituidas con copia previa. */
  replaced: string[];
  /** Archivos sin la marca de AI-Hub: se informan y no se tocan. */
  unmanaged: string[];
}

export interface MaterializeOptions {
  /**
   * El perfil lo acaba de crear `hermes profile create` en esta misma ejecución (named-hermes-profiles 8.2): su
   * `SOUL.md` es el de Hermes por defecto, no de la persona, y se sustituye por la identidad del advisor.
   */
  fresh?: boolean;
}

export async function materializeAdvisorProfile(
  hermesHome: string,
  profile: string = DEFAULT_ADVISOR_PROFILE,
  options: MaterializeOptions = {},
): Promise<AdvisorProfileResult> {
  const dir = path.join(hermesHome, 'profiles', profile);
  const soul = path.join(dir, 'SOUL.md');
  const result: AdvisorProfileResult = { dir, created: [], kept: [], replaced: [], unmanaged: [] };
  const soulContent = await readTemplate('hermes-advisor/SOUL.md');
  if (await createExclusive(soul, soulContent)) {
    result.created.push(soul);
  } else if (options.fresh === true) {
    await fs.writeFile(soul, soulContent, 'utf8');
    result.created.push(soul);
  } else {
    result.kept.push(soul);
  }
  const shared = path.join(dir, 'skills', ADVISOR_SKILL, 'SKILL.md');
  const outcome = await writeManagedSkill(shared, await readTemplate('hermes-advisor/SKILL.md'), '');
  result[outcome === 'created' ? 'created' : outcome === 'replaced' ? 'replaced' : outcome === 'unmanaged' ? 'unmanaged' : 'kept'].push(shared);
  return result;
}

/** Skill de un proyecto en el perfil del advisor: `skills/ai-hub-advisor-<proyecto>/SKILL.md`. */
export function advisorProjectSkillFile(hermesHome: string, profile: string, projectId: string): string {
  return path.join(hermesHome, 'profiles', profile, 'skills', advisorSkillName(projectId), 'SKILL.md');
}

/** Contenido de la skill de un proyecto para su raíz canónica, su id y su canal. */
export async function renderAdvisorProjectSkill(root: string, projectId: string, channelId: string): Promise<string> {
  return render(ADVISOR_PROJECT_TEMPLATE, root, { skill: advisorSkillName(projectId), project: projectId, channel: channelId });
}

export type SkillOutcome = 'created' | 'current' | 'replaced' | 'unmanaged';

/** Crea, sustituye con copia (gestionada y desactualizada) o respeta (sin marca) una skill del advisor. */
export async function writeManagedSkill(file: string, rendered: string, root: string): Promise<SkillOutcome> {
  const { state, text } = await scriptState(file, rendered, root);
  return applySkill(file, rendered, state, text);
}

async function applySkill(file: string, rendered: string, state: ScriptState, text: string | null): Promise<SkillOutcome> {
  if (state === 'current') {
    return 'current';
  }
  if (state === 'unmanaged') {
    return 'unmanaged';
  }
  if (state === 'outdated' && text !== null) {
    await replaceManagedScript(file, rendered, text, SKILL_TARGET);
    return 'replaced';
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  return (await createExclusive(file, rendered)) ? 'created' : 'unmanaged';
}
