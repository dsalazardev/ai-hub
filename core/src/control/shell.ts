import path from 'node:path';

/**
 * Shell de las skills (installation-context-and-advisor-write D2; host-profiles › Skill commands are POSIX shell and the
 * host must provide bash). Hermes ejecuta los comandos en primer plano con bash en todas las plataformas: Git for
 * Windows en Windows, `bash` en POSIX; solo los procesos en segundo plano usan un `$SHELL` de la familia sh. Por eso la
 * fila `shell` exige bash y un `$SHELL` dash o zsh sin bash no pasa. Se busca donde lo busca Hermes: `PATH` y, en
 * Windows, la instalación de Git for Windows. El `bash.exe` de `System32` y de `WindowsApps` es el lanzador de WSL, no
 * Git Bash, y no cuenta.
 */

export interface ShellHost {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  exists(file: string): Promise<boolean>;
}

export const GIT_FOR_WINDOWS = 'Git for Windows (https://git-scm.com/download/win)';

function windowsCandidates(env: Record<string, string | undefined>): string[] {
  const join = path.win32.join;
  const fromPath = (env.PATH ?? env.Path ?? '')
    .split(';')
    .filter((dir) => dir.trim() !== '' && !/\\(?:system32|windowsapps)\\?$/i.test(dir.trim()))
    .map((dir) => join(dir.trim(), 'bash.exe'));
  const installs = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs') : undefined]
    .filter((dir): dir is string => typeof dir === 'string' && dir !== '')
    .flatMap((dir) => [join(dir, 'Git', 'bin', 'bash.exe'), join(dir, 'Git', 'usr', 'bin', 'bash.exe')]);
  return [...new Set([...fromPath, ...installs])];
}

function posixCandidates(env: Record<string, string | undefined>): string[] {
  return [...new Set((env.PATH ?? '').split(':').filter((dir) => dir !== '').map((dir) => path.posix.join(dir, 'bash')))];
}

/** Ruta del bash que usaría Hermes, o `null` si no hay ninguno. */
export async function findBash(host: ShellHost): Promise<string | null> {
  const candidates = host.platform === 'win32' ? windowsCandidates(host.env) : posixCandidates(host.env);
  for (const candidate of candidates) {
    if (await host.exists(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Fila `shell` de los checks de enrolamiento: OK con la ruta, o FAIL nombrando qué instalar. */
export async function shellRow(host: ShellHost): Promise<{ ok: boolean; line: string }> {
  const bash = await findBash(host);
  if (bash !== null) {
    return { ok: true, line: `shell: ${bash.replace(/\\/g, '/')}` };
  }
  return host.platform === 'win32'
    ? { ok: false, line: `shell: no se encontró bash; Hermes ejecuta las skills con bash: instala ${GIT_FOR_WINDOWS}` }
    : { ok: false, line: 'shell: no se encontró bash en PATH; Hermes ejecuta las skills con bash y un $SHELL sh (dash, zsh) sin bash no basta: instala bash' };
}
