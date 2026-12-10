import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Raíz de la instalación como dato de instalación (installation-context-and-advisor-write D1; host-profiles › The project
 * root is installation data captured at install time). Es la raíz efectiva (`ctx.root`, que `init` puede fijar con
 * `--dir` o `AI_HUB_DIR`), nunca una ruta de un mensaje, de un argumento de la skill ni del agente. Forma canónica:
 * `realpath` (enlaces y junctions resueltos), absoluta, separadores `/` y sin separador final. Una raíz con comilla
 * simple, salto de línea o carácter de control se rechaza antes de escribir nada en Hermes: las plantillas la citan
 * como `'<raíz>'` y `recordedRepo` la lee con `'([^']*)'`.
 */

export const ROOT_UNQUOTABLE = 'root_unquotable';

export async function canonicalRoot(root: string): Promise<string> {
  // Una raíz que no existe (todavía) se usa resuelta tal cual: el rechazo por comilla no puede depender de que exista.
  const real = await fs.realpath(path.resolve(root)).catch(() => path.resolve(root));
  const slashed = real.replace(/\\/g, '/');
  // `C:/` y `/` conservan su separador: sin él dejarían de ser una raíz absoluta.
  return /^(?:[A-Za-z]:)?\/$/.test(slashed) ? slashed : slashed.replace(/\/+$/, '');
}

/** Motivo por el que la raíz no se puede citar entre comillas simples (`null` = se puede). */
export function rootProblem(root: string): string | null {
  if (root.includes("'")) {
    return 'contiene una comilla simple';
  }
  if (/[\r\n]/.test(root)) {
    return 'contiene un salto de línea';
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(root)) {
    return 'contiene un carácter de control';
  }
  return null;
}

/** Mensaje del rechazo: la raíz se muestra escapada (nunca un carácter de control en crudo). */
export function rootRefusal(root: string, problem: string): string {
  return `${ROOT_UNQUOTABLE}: la raíz del proyecto ${JSON.stringify(root)} ${problem}; las skills de Hermes no la pueden citar con seguridad. Mueve o renombra la carpeta sin ese carácter y repite. No se escribió nada en Hermes.`;
}

export type CanonicalRootResult = { ok: true; root: string } | { ok: false; message: string };

/** Raíz canónica lista para escribir en Hermes, o el rechazo (exit 2) con su motivo. */
export async function installationRoot(root: string): Promise<CanonicalRootResult> {
  const canonical = await canonicalRoot(root);
  const problem = rootProblem(canonical);
  return problem === null ? { ok: true, root: canonical } : { ok: false, message: rootRefusal(canonical, problem) };
}
