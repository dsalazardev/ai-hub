import { envList } from '../control/profile-env.js';

/** Valor de `--author` con el que la skill delega la resolución del autor en AI-Hub (advisor-activation-and-threads D6 a). */
export const AUTHOR_AUTO = 'auto';

/**
 * `--author auto` (hermes-advisor › The author id is resolved from a single allowed user): el único id de
 * `DISCORD_ALLOWED_USERS` del advisor, solo si `DISCORD_ALLOWED_ROLES` está vacío o ausente; con roles el gateway admite
 * a otras personas y el id no identificaría al autor. `null` = ambiguo (`author_ambiguous`). Lo lee el CLI en memoria;
 * el modelo nunca.
 */
export function resolveAutoAuthor(env: Record<string, string>): string | null {
  const users = envList(env.DISCORD_ALLOWED_USERS);
  const roles = envList(env.DISCORD_ALLOWED_ROLES);
  return users.length === 1 && roles.length === 0 ? users[0] : null;
}
