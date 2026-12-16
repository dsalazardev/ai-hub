import { envList } from '../control/profile-env.js';

/**
 * Claves de comportamiento del `.env` de un perfil de Hermes (advisor-activation-and-threads D2/D3; host-profiles ›
 * Profile behaviour keys come from a closed allowlist). El paquete solo fusiona claves de esta allowlist cerrada; hoy
 * la única es `DISCORD_NO_THREAD_CHANNELS`, cuyo valor solo lleva ids numéricos de canal. Hermes acepta también
 * `name` y `#name` en esa clave, pero AI-Hub ni los escribe ni los mantiene: un valor heredado no numérico hace fallar
 * el paso antes de escribir, y el operador limpia la clave. Nunca se imprime un valor.
 */
export const NO_THREAD_KEY = 'DISCORD_NO_THREAD_CHANNELS';
export const BEHAVIOUR_KEYS: readonly string[] = [NO_THREAD_KEY];

const CHANNEL_ID = /^[0-9]+$/;

/** Aviso que acompaña a la clave: alcance, hilos existentes y reinicio del gateway, que es acción de la persona. */
export function noThreadNote(profile: string): string {
  return `${NO_THREAD_KEY} en el .env del advisor ${profile}: solo las @menciones nuevas en el canal dejan de abrir hilos; los hilos existentes no cambian; el gateway de Discord del perfil lee la clave al conectar: reinícialo tú (pendiente, AI-Hub no lo reinicia)`;
}

export type BehaviourMerge = { ok: true; value: string; changed: boolean } | { ok: false; reason: string };

/**
 * Valor fusionado de una clave de comportamiento: unión sin duplicados de los ids existentes y los nuevos, en orden.
 * Falla cerrado con una clave fuera de la allowlist o con un valor (existente o nuevo) que no sea un id numérico.
 * El motivo nombra la clave y el perfil, nunca el valor.
 */
export function mergeBehaviourKey(key: string, current: string | undefined, add: string[], profile: string): BehaviourMerge {
  if (!BEHAVIOUR_KEYS.includes(key)) {
    return { ok: false, reason: `behaviour_key_not_allowed: ${key} no está en la allowlist cerrada de claves de comportamiento (${BEHAVIOUR_KEYS.join(', ')}); no se escribió nada` };
  }
  const existing = envList(current);
  if (existing.some((item) => !CHANNEL_ID.test(item))) {
    return { ok: false, reason: `behaviour_value_invalid: ${key} del .env del perfil ${profile} contiene valores que no son ids numéricos de canal; limpia la clave (solo ids) antes de volver a inscribir; no se escribió nada` };
  }
  if (add.some((item) => !CHANNEL_ID.test(item))) {
    return { ok: false, reason: `behaviour_value_invalid: el valor para ${key} del perfil ${profile} no es un id numérico de canal; no se escribió nada` };
  }
  const merged = [...new Set([...existing, ...add])];
  return { ok: true, value: merged.join(','), changed: merged.length !== existing.length || current === undefined };
}
