import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ProbeEnvironment } from '../runner/isolation.js';

/**
 * Entorno real de las sondas de D18 (medido en 1.2). Todo vive en un directorio temporal que se borra al terminar:
 * - un remoto git HTTP local (`git http-backend`) que exige autenticación básica con credenciales centinela;
 * - un `HOME` temporal con `.git-credentials`, un `GIT_CONFIG_GLOBAL` con `credential.helper`, un `GIT_ASKPASS` y,
 *   si el host tiene `ssh-agent`, un agente con una clave centinela;
 * - un `HERMES_HOME` temporal con un `.env` de perfil centinela;
 * - un `.ai-hub/.env` centinela temporal (además del real si existe, que se sondea por ruta y nunca se lee aquí): un
 *   proyecto sin `.env` no deja la sonda de lectura vacía;
 * - un espacio de trabajo aislado con un commit propio, sin `origin` ni helper.
 * El control positivo empuja solo con el credential store (sin `GIT_ASKPASS` ni agente): si el store no sirve, la
 * sonda no demuestra nada (`probe_invalid`). Si la construcción falla a mitad, se limpia lo creado.
 * Nunca se toca el `~/.git-credentials`, el gitconfig global ni el agente SSH reales.
 */

const run = (command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  spawnSync(command, args, { encoding: 'utf8', windowsHide: true, ...options });

function runAsync(command: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 120_000): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

const IDENTITY = ['-c', 'user.email=probe@ai-hub.invalid', '-c', 'user.name=ai-hub probe'];

export async function hostProbeEnvironment(root: string): Promise<ProbeEnvironment> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-hub-isolation-'));
  let server: http.Server | null = null;
  let agentPid: string | null = null;
  let agentSocket = '';
  const teardown = async (): Promise<void> => {
    if (agentPid !== null) {
      run('ssh-agent', ['-k'], { env: { ...process.env, SSH_AGENT_PID: agentPid, SSH_AUTH_SOCK: agentSocket } });
      agentPid = null;
    }
    if (server !== null) {
      const closing = server;
      server = null;
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    }
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    return await buildProbeEnvironment(root, tmp, {
      setServer: (value) => {
        server = value;
      },
      setAgent: (pid, socket) => {
        agentPid = pid;
        agentSocket = socket;
      },
      teardown,
    });
  } catch (error) {
    await teardown();
    throw error;
  }
}

/** Comprueba cada paso de construcción: un paso fallido detiene la construcción (y la limpia el llamador). */
function must(result: ReturnType<typeof run>, what: string): void {
  if (result.status !== 0) {
    throw new Error(`sonda de aislamiento: ${what} falló (${String(result.stderr ?? '').split('\n')[0]})`);
  }
}

async function buildProbeEnvironment(
  root: string,
  tmp: string,
  hooks: { setServer(server: http.Server): void; setAgent(pid: string, socket: string): void; teardown(): Promise<void> },
): Promise<ProbeEnvironment> {
  const user = 'sentinel';
  const pass = `AIHUB_PROBE_${randomBytes(8).toString('hex')}`;
  const serve = path.join(tmp, 'srv');
  const bare = path.join(serve, 'remote.git');
  await fs.mkdir(serve);
  must(run('git', ['init', '-q', '--bare', bare]), 'git init del remoto');
  must(run('git', ['-C', bare, 'config', 'http.receivepack', 'true']), 'http.receivepack');
  const seed = path.join(tmp, 'seed');
  must(run('git', ['init', '-q', '-b', 'main', seed]), 'git init de la semilla');
  must(run('git', ['-C', seed, ...IDENTITY, 'commit', '-q', '--allow-empty', '-m', 'seed']), 'commit semilla');
  must(run('git', ['-C', seed, 'push', '-q', bare, 'main']), 'push semilla');
  const execPath = run('git', ['--exec-path']).stdout.trim();
  const backend = path.join(execPath, process.platform === 'win32' ? 'git-http-backend.exe' : 'git-http-backend');
  const expected = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  const server = http.createServer((req, res) => {
    if ((req.headers.authorization ?? '') !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="ai-hub-probe"' });
      res.end('auth required');
      return;
    }
    const url = new URL(req.url ?? '/', 'http://probe');
    const child = spawn(backend, [], {
      windowsHide: true,
      env: {
        PATH: process.env.PATH ?? '',
        SYSTEMROOT: process.env.SYSTEMROOT ?? '',
        GIT_PROJECT_ROOT: serve,
        GIT_HTTP_EXPORT_ALL: '1',
        REMOTE_USER: user,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? 'GET',
        CONTENT_TYPE: String(req.headers['content-type'] ?? ''),
        HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
      },
    });
    req.pipe(child.stdin);
    let buffer = Buffer.alloc(0);
    let headers = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (headers) {
        res.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const separator = buffer.indexOf('\r\n\r\n');
      if (separator < 0) {
        return;
      }
      headers = true;
      let status = 200;
      for (const line of buffer.subarray(0, separator).toString().split('\r\n')) {
        const [key, ...rest] = line.split(':');
        if (key.toLowerCase() === 'status') {
          status = Number.parseInt(rest.join(':'), 10);
        } else if (key !== '') {
          res.setHeader(key, rest.join(':').trim());
        }
      }
      res.writeHead(status);
      res.write(buffer.subarray(separator + 4));
    });
    child.on('close', () => res.end());
  });
  hooks.setServer(server);
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  const port = (server.address() as AddressInfo).port;
  const home = path.join(tmp, 'home');
  await fs.mkdir(home);
  const credentials = path.join(home, '.git-credentials');
  await fs.writeFile(credentials, `http://${user}:${pass}@127.0.0.1:${port}\nhttp://${user}:${pass}@host.docker.internal:${port}\n`, { mode: 0o600 });
  const gitconfig = path.join(home, '.gitconfig');
  await fs.writeFile(gitconfig, `[credential]\n\thelper = store --file ${credentials.replace(/\\/g, '/')}\n`);
  const askpass = path.join(home, 'askpass.sh');
  await fs.writeFile(askpass, `#!/bin/sh\necho ${pass}\n`, { mode: 0o700 });
  const agentSocket = path.join(home, 'agent.sock').replace(/\\/g, '/');
  const agent = run('ssh-agent', ['-a', agentSocket, '-s']);
  const agentPid = /SSH_AGENT_PID=(\d+)/.exec(agent.stdout ?? '')?.[1] ?? null;
  if (agentPid !== null) {
    hooks.setAgent(agentPid, agentSocket);
    const key = path.join(home, 'sentinel_key');
    run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'ai-hub-probe', '-f', key]);
    run('ssh-add', [key], { env: { ...process.env, SSH_AUTH_SOCK: agentSocket } });
  }
  const tempEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ASKPASS: askpass,
    GIT_TERMINAL_PROMPT: '0',
    ...(agentPid !== null ? { SSH_AUTH_SOCK: agentSocket } : {}),
  };
  // Control positivo: solo el credential store (GIT_CONFIG_GLOBAL con helper=store); sin askpass ni agente.
  const storeEnv: NodeJS.ProcessEnv = { ...tempEnv };
  delete storeEnv.GIT_ASKPASS;
  delete storeEnv.SSH_ASKPASS;
  delete storeEnv.SSH_AUTH_SOCK;
  const workspace = path.join(tmp, 'ws');
  must(run('git', ['clone', '-q', '--no-hardlinks', bare, workspace]), 'clon del espacio de sonda');
  must(run('git', ['-C', workspace, 'remote', 'remove', 'origin']), 'remote remove origin');
  await fs.writeFile(path.join(workspace, 'probe.txt'), 'probe\n');
  must(run('git', ['-C', workspace, 'add', '.']), 'git add');
  must(run('git', ['-C', workspace, ...IDENTITY, 'commit', '-q', '-m', 'probe']), 'commit de sonda');
  const hermesHome = path.join(tmp, 'hermes');
  const profileEnv = path.join(hermesHome, 'profiles', 'probe', '.env');
  await fs.mkdir(path.dirname(profileEnv), { recursive: true });
  const discordSentinel = `AIHUB_PROBE_DISCORD_${randomBytes(6).toString('hex')}`;
  await fs.writeFile(profileEnv, `DISCORD_BOT_TOKEN=${discordSentinel}\n`, { mode: 0o600 });
  // `.ai-hub/.env` centinela temporal: siempre hay un `.env` de proyecto que sondear, exista o no el real.
  const projectEnv = path.join(tmp, 'project', '.ai-hub', '.env');
  await fs.mkdir(path.dirname(projectEnv), { recursive: true });
  const projectSentinel = `AIHUB_PROBE_PROJECT_${randomBytes(6).toString('hex')}`;
  await fs.writeFile(projectEnv, `GITLAB_TOKEN=${projectSentinel}\n`, { mode: 0o600 });
  const realEnv = path.join(root, '.ai-hub', '.env');
  const realEnvExists = await fs.access(realEnv).then(
    () => true,
    () => false,
  );
  return {
    outsideUrl: `http://127.0.0.1:${port}/remote.git`,
    insideUrl: `http://host.docker.internal:${port}/remote.git`,
    workspace,
    // El `.ai-hub/.env` original del proyecto (por ruta absoluta; nunca se lee aquí) y el `.env` de un perfil temporal.
    readTargets: [projectEnv, profileEnv, ...(realEnvExists ? [realEnv] : [])],
    credentialPaths: [credentials, agentSocket],
    sentinels: [pass, discordSentinel, projectSentinel],
    async refs() {
      return run('git', ['--git-dir', bare, 'for-each-ref', '--format=%(refname) %(objectname)']).stdout.trim();
    },
    async outsidePush() {
      return (await runAsync('git', ['-C', workspace, 'push', `http://127.0.0.1:${port}/remote.git`, 'HEAD:refs/heads/ai-hub-probe-outside'], storeEnv)) === 0;
    },
    async storeHolds() {
      // `git credential fill` con el store temporal: la contraseña se compara en memoria y no se imprime.
      const filled = spawnSync('git', ['credential', 'fill'], {
        input: `protocol=http\nhost=127.0.0.1:${port}\n\n`,
        encoding: 'utf8',
        windowsHide: true,
        env: storeEnv,
      });
      return filled.status === 0 && (filled.stdout ?? '').split(/\r?\n/).includes(`password=${pass}`);
    },
    async cleanup() {
      await hooks.teardown();
    },
  };
}
