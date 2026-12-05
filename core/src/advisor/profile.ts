import fs from 'node:fs/promises';
import path from 'node:path';
import { readTemplate } from '../harness/local.js';
import { createExclusive } from '../writes/proposals.js';
import { DEFAULT_ADVISOR_PROFILE } from '../control/profiles.js';

/**
 * Perfil del advisor (R-078, R-080): identidad y skill propias en un perfil distinto del de control. Los
 * archivos se crean en exclusiva (D-65): uno existente nunca se sobrescribe y se informa. El perfil de control no se
 * toca. El token del bot y el almacenamiento son del advisor; nunca hay una ruta al `.env` de control.
 */

/** Nombre por defecto; el configurado sale de `profiles(manifest).advisor` (named-hermes-profiles 6.1). */
export const ADVISOR_PROFILE = DEFAULT_ADVISOR_PROFILE;
export const ADVISOR_SKILL = 'ai-hub-advisor';

export interface AdvisorProfileResult {
  dir: string;
  created: string[];
  kept: string[];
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
  const files: Array<[string, string]> = [
    [soul, await readTemplate('hermes-advisor/SOUL.md')],
    [path.join(dir, 'skills', ADVISOR_SKILL, 'SKILL.md'), await readTemplate('hermes-advisor/SKILL.md')],
  ];
  const result: AdvisorProfileResult = { dir, created: [], kept: [] };
  for (const [file, content] of files) {
    if (await createExclusive(file, content)) {
      result.created.push(file);
    } else if (options.fresh === true && file === soul) {
      await fs.writeFile(soul, content, 'utf8');
      result.created.push(file);
    } else {
      result.kept.push(file);
    }
  }
  return result;
}
