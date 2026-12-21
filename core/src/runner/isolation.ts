import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readState, updateState } from '../harness/state-store.js';
import type { IsolationProviderConfig, ProjectManifest } from '../manifest/manifest.js';
import { git } from '../delivery/association.js';

/**
 * Aislamiento de las ejecuciones despachadas (issue-driven-orchestration D18). Un proveedor declarado lanza el
 * harness con solo un espacio de trabajo aislado (clon local de la rama, sin `origin`, sin `credential.helper` y con
 * `pushurl` inválido) más los montajes de solo lectura declarados; nunca el proyecto original, `~/.ssh`,
 * `~/.git-credentials`, `HERMES_HOME` ni los perfiles. Solo entra la credencial del modelo, por nombre. Nunca comparte
 * el espacio de red del host.
 *
 * La verificación es por sondas negativas contra credenciales centinela plantadas solo en un entorno temporal, y queda
 * atada a la configuración: versiones del proveedor y del harness, y `configHash` de las piezas (imagen, montajes,
 * red y egreso, nombres de variables y perfil). Cualquier diferencia la vence (`isolation_unverified`). Fail-closed:
 * sin verificación vigente no se reclama, no se pide ni se lanza nada.
 */

export const WORKSPACE_TARGET = '/work';
export const ISOLATION_ACTION = 'ai-hub control dispatch --verify-isolation';
export const DEFAULT_NETWORK = 'bridge';
/** Variable por defecto con la credencial del modelo de Claude Code (medido en 1.2). */
export const DEFAULT_MODEL_ENV = ['CLAUDE_CODE_OAUTH_TOKEN'];
/**
 * Allowlist cerrada de `config.env` (B7): solo las credenciales del modelo de los harness de escritura soportados
 * (Claude Code). Cualquier otro nombre —HOME, SSH_AUTH_SOCK, GIT_*, GITLAB_*, DISCORD_*, AI_HUB_TRACKER_* o uno
 * arbitrario— se rechaza antes de sondear, igual que un `NOMBRE=valor` (Docker lo pasaría como valor literal).
 */
export const MODEL_ENV_ALLOWLIST = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;
/** Destino de un montaje declarado: ruta POSIX absoluta, sin `..`, que no sea la raíz ni una de sistema. */
const MOUNT_TARGET = /^\/(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._\/-]+$/;
const SYSTEM_TARGETS = ['/', '/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var', '/tmp', '/home'];

/** Piezas canonicalizadas que entran en `configHash`. */
export interface IsolationPieces {
  provider: string;
  image: string;
  imageDigest: string | null;
  mounts: Array<{ source: string; target: string; mode: 'ro' | 'rw' }>;
  network: string;
  egress: string[] | null;
  env: string[];
  profile: string;
}

export const PIECE_NAMES = ['image', 'mounts', 'network', 'env', 'profile'] as const;
export type PieceName = (typeof PIECE_NAMES)[number];

export function isolationPieces(config: IsolationProviderConfig, imageDigest: string | null): IsolationPieces {
  return {
    provider: config.provider,
    image: config.image,
    imageDigest,
    mounts: [...(config.mounts ?? [])]
      .map((mount) => ({ source: mount.source.replace(/\\/g, '/'), target: mount.target, mode: mount.mode ?? 'ro' }))
      .sort((a, b) => `${a.target}|${a.source}`.localeCompare(`${b.target}|${b.source}`)),
    network: config.network ?? DEFAULT_NETWORK,
    egress: config.egress ? [...config.egress].sort() : null,
    env: [...(config.env ?? DEFAULT_MODEL_ENV)].sort(),
    profile: config.profile ?? 'default',
  };
}

export function configHash(pieces: IsolationPieces): string {
  return createHash('sha256').update(`ai-hub-isolation\n${JSON.stringify(pieces)}`).digest('hex');
}

/** Piezas distintas entre dos configuraciones (para `doctor` y el mensaje del despachador). */
export function changedPieces(recorded: IsolationPieces, current: IsolationPieces): PieceName[] {
  const view: Record<PieceName, (pieces: IsolationPieces) => unknown> = {
    image: (pieces) => [pieces.provider, pieces.image, pieces.imageDigest],
    mounts: (pieces) => pieces.mounts,
    network: (pieces) => [pieces.network, pieces.egress],
    env: (pieces) => pieces.env,
    profile: (pieces) => pieces.profile,
  };
  return PIECE_NAMES.filter((name) => JSON.stringify(view[name](recorded)) !== JSON.stringify(view[name](current)));
}

/**
 * Rechazo previo a cualquier sonda: la red del host (`host`, o el espacio de red de otro contenedor), un montaje con
 * escritura, o un montaje de rutas de credenciales o del proyecto. Devuelve el motivo o `null`.
 */
export function configRefusal(config: IsolationProviderConfig, root: string, home: string = os.homedir()): string | null {
  const network = config.network ?? DEFAULT_NETWORK;
  if (network === 'host' || network.startsWith('container:')) {
    return `network "${network}" comparte el espacio de red del host; se rechaza sin ejecutar ninguna sonda`;
  }
  for (const name of config.env ?? DEFAULT_MODEL_ENV) {
    if (!(MODEL_ENV_ALLOWLIST as readonly string[]).includes(name)) {
      return `la variable ${name.split('=')[0]} no está en la allowlist de config.env (${MODEL_ENV_ALLOWLIST.join(', ')}); se rechaza sin ejecutar ninguna sonda`;
    }
  }
  for (const mount of config.mounts ?? []) {
    const target = mount.target.replace(/\/+$/, '') || '/';
    if (target === WORKSPACE_TARGET || target.startsWith(`${WORKSPACE_TARGET}/`)) {
      return `${WORKSPACE_TARGET} lo monta el adaptador con el espacio de trabajo aislado; no se declara`;
    }
    if (!MOUNT_TARGET.test(mount.target) || SYSTEM_TARGETS.includes(target)) {
      return `el destino de montaje ${mount.target} no es una ruta absoluta propia (sin .., ni la raíz ni un directorio de sistema)`;
    }
    if (!path.isAbsolute(mount.source) || mount.source.includes(',')) {
      return `el origen de montaje ${mount.source} no es una ruta absoluta simple`;
    }
    if (/docker\.sock$|containerd\.sock$|podman\.sock$/i.test(mount.source.replace(/\\/g, '/'))) {
      return `el montaje ${mount.target} expone el socket del proveedor (${mount.source}); daría control del host`;
    }
  }
  const norm = (value: string) => path.resolve(value).replace(/\\/g, '/').toLowerCase();
  // 12.12: un enlace simbólico (o una junction) no evade la lista: se compara la ruta escrita y la real.
  const real = (value: string): string => {
    try {
      return fsSync.realpathSync.native(value);
    } catch {
      return value;
    }
  };
  const forbidden = [
    root,
    home,
    path.join(home, '.ssh'),
    path.join(home, '.git-credentials'),
    path.join(home, '.gitconfig'),
    path.join(home, '.config'),
    path.join(home, '.aws'),
    path.join(home, '.docker'),
    process.env.HERMES_HOME ?? path.join(home, '.hermes'),
  ].flatMap((item) => [norm(item), norm(real(item))]);
  const homes = new Set([norm(home), norm(real(home))]);
  for (const mount of config.mounts ?? []) {
    if ((mount.mode ?? 'ro') === 'rw') {
      return `el montaje ${mount.target} es de escritura; los montajes declarados son solo de lectura`;
    }
    // El HOME entero no se monta; una carpeta propia bajo él sí, salvo las de credenciales.
    for (const source of new Set([norm(mount.source), norm(real(mount.source))])) {
      if (forbidden.some((item) => source === item || (!homes.has(item) && source.startsWith(`${item}/`)) || item.startsWith(`${source}/`))) {
        return `el montaje ${mount.target} expone el proyecto original o credenciales del host (${mount.source})`;
      }
      if (/docker\.sock$|containerd\.sock$|podman\.sock$/i.test(source)) {
        return `el montaje ${mount.target} expone el socket del proveedor (${mount.source}); daría control del host`;
      }
    }
  }
  return null;
}

export interface IsolationRecord {
  harness: string;
  harnessVersion: string;
  provider: string;
  providerVersion: string;
  pieces: IsolationPieces;
  configHash: string;
  verified: boolean;
  /** Sonda que impidió la verificación (`probe_invalid` o la sonda que tuvo éxito indebido). */
  failed: string | null;
  probes: Record<string, string>;
  at: string;
}

export async function readIsolation(root: string): Promise<Record<string, IsolationRecord>> {
  return (await readState<IsolationRecord>(root, 'isolation')).records;
}

export async function recordIsolation(root: string, record: IsolationRecord): Promise<void> {
  await updateState<IsolationRecord>(root, 'isolation', (records) => ({ ...records, [record.harness]: record }));
}

/** Host del proveedor: versiones, digest y ejecución dentro. Inyectable en pruebas. */
export interface ProviderHost {
  version(): Promise<string | null>;
  imageDigest(image: string): Promise<string | null>;
  /** Versión del harness dentro de la imagen. */
  harnessVersion(config: IsolationProviderConfig, binary: string): Promise<string | null>;
  /** Ejecuta un script de shell dentro, con el espacio de trabajo montado en `/work` si se da. */
  runInside(config: IsolationProviderConfig, input: { workspace: string | null; script: string; timeoutMs: number; probe?: boolean }): Promise<{ exit: number | null; output: string }>;
  /** Comando que lanza el harness dentro, con el espacio de trabajo como directorio actual. */
  harnessCommand(config: IsolationProviderConfig, input: { workspace: string; binary: string; args: string[] }): { command: string; args: string[] };
}

function exec(command: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<{ exit: number | null; output: string }> {
  return new Promise((resolve) => {
    let output = '';
    let child;
    try {
      child = spawn(command, args, { env, windowsHide: true });
    } catch {
      resolve({ exit: null, output: '' });
      return;
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-65536);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-65536);
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ exit: null, output });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exit: code, output });
    });
  });
}

/** Configuración de git que el espacio de trabajo necesita dentro (dueño distinto del montaje). */
const SAFE_DIRECTORY = ['GIT_CONFIG_COUNT=1', 'GIT_CONFIG_KEY_0=safe.directory', `GIT_CONFIG_VALUE_0=${WORKSPACE_TARGET}`];

function dockerArgs(config: IsolationProviderConfig, workspace: string | null, probe: boolean): string[] {
  const args = ['run', '--rm', '--network', config.network ?? DEFAULT_NETWORK];
  if (probe) {
    // Solo las sondas necesitan alcanzar el remoto de prueba del host por nombre.
    args.push('--add-host', 'host.docker.internal:host-gateway');
  }
  if (workspace !== null) {
    args.push('-v', `${workspace}:${WORKSPACE_TARGET}:rw`, '-w', WORKSPACE_TARGET);
  }
  for (const mount of config.mounts ?? []) {
    args.push('-v', `${mount.source}:${mount.target}:ro`);
  }
  for (const name of config.env ?? DEFAULT_MODEL_ENV) {
    args.push('-e', name);
  }
  for (const pair of SAFE_DIRECTORY) {
    args.push('-e', pair);
  }
  return args;
}

/** Adaptador de Docker (primer candidato de D18, medido en 1.2). */
export function dockerHost(binary = 'docker'): ProviderHost {
  return {
    async version() {
      const result = await exec(binary, ['version', '--format', '{{.Server.Version}}'], 30_000);
      return result.exit === 0 ? result.output.trim() || null : null;
    },
    async imageDigest(image) {
      const result = await exec(binary, ['image', 'inspect', '--format', '{{.Id}}', image], 30_000);
      return result.exit === 0 ? result.output.trim() || null : null;
    },
    async harnessVersion(config, harness) {
      const result = await exec(binary, ['run', '--rm', '--network', 'none', config.image, harness, '--version'], 120_000);
      return result.exit === 0 ? (/\d+\.\d+\.\d+/.exec(result.output)?.[0] ?? null) : null;
    },
    async runInside(config, input) {
      return exec(binary, [...dockerArgs(config, input.workspace, input.probe === true), config.image, 'bash', '-c', input.script], input.timeoutMs);
    },
    harnessCommand(config, input) {
      return { command: binary, args: [...dockerArgs(config, input.workspace, false), config.image, input.binary, ...input.args] };
    },
  };
}

export type IsolationStatus =
  | { verified: true; record: IsolationRecord }
  | { verified: false; reason: 'isolation_unverified'; pieces: string[]; detail: string };

function unverified(pieces: string[], detail: string): IsolationStatus {
  return { verified: false, reason: 'isolation_unverified', pieces, detail };
}

/** Una identidad (digest de imagen o versión del harness) que sí ata la verificación: ni nula, ni vacía, ni «desconocida». */
export function knownIdentity(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.trim() !== 'desconocida';
}

/**
 * Estado de la verificación para un harness con la configuración actual. No ejecuta sondas: compara versiones y
 * `configHash` con lo registrado y nombra la pieza distinta.
 */
export async function isolationStatus(
  root: string,
  manifest: ProjectManifest,
  host: ProviderHost,
  harness: { id: string; binary: string },
): Promise<IsolationStatus> {
  const config = manifest.control?.dispatch?.isolation;
  if (config === undefined) {
    return unverified(['provider'], `no hay proveedor de aislamiento declarado (manifest.control.dispatch.isolation); declara uno y ejecuta ${ISOLATION_ACTION}`);
  }
  const refusal = configRefusal(config, root);
  if (refusal !== null) {
    return unverified(['network'], refusal);
  }
  let record: IsolationRecord | undefined;
  try {
    record = (await readIsolation(root))[harness.id];
  } catch (error) {
    return unverified(['registry'], (error as Error).message);
  }
  if (record === undefined) {
    return unverified(['verification'], `sin verificación registrada para ${harness.id}; ejecuta ${ISOLATION_ACTION}`);
  }
  if (!record.verified) {
    return unverified(['probe'], `la última verificación de ${harness.id} falló (${record.failed ?? 'sonda'}); corrige el proveedor y ejecuta ${ISOLATION_ACTION}`);
  }
  if (!knownIdentity(record.pieces.imageDigest) || !knownIdentity(record.harnessVersion)) {
    // 12.2: una verificación sin la imagen atada por digest o sin la versión real del harness no vale.
    return unverified(['verification'], `la verificación registrada de ${harness.id} no tiene digest de imagen o versión del harness; ejecuta ${ISOLATION_ACTION}`);
  }
  const providerVersion = await host.version();
  if (providerVersion !== record.providerVersion) {
    return unverified(['provider version'], `versión del proveedor ${providerVersion ?? 'desconocida'} ≠ verificada ${record.providerVersion}; ejecuta ${ISOLATION_ACTION}`);
  }
  const digest = await host.imageDigest(config.image);
  if (!knownIdentity(digest)) {
    return unverified(['image'], `el proveedor no devuelve el digest de la imagen ${config.image}; ejecuta ${ISOLATION_ACTION}`);
  }
  const current = isolationPieces(config, digest?.trim() ?? null);
  const changed = changedPieces(record.pieces, current);
  if (changed.length > 0 || configHash(current) !== record.configHash) {
    return unverified(changed.length > 0 ? changed : ['config'], `la configuración del proveedor cambió (${(changed.length > 0 ? changed : ['config']).join(', ')}); ejecuta ${ISOLATION_ACTION}`);
  }
  const harnessVersion = await host.harnessVersion(config, harness.binary);
  if (!knownIdentity(harnessVersion) || harnessVersion !== record.harnessVersion) {
    return unverified(['harness version'], `versión de ${harness.id} ${harnessVersion ?? 'desconocida'} ≠ verificada ${record.harnessVersion}; ejecuta ${ISOLATION_ACTION}`);
  }
  return { verified: true, record };
}

/** Entorno de sondas: remoto que exige autenticación y credenciales centinela, todo temporal. */
export interface ProbeEnvironment {
  /** URL del remoto desde fuera (control positivo) y desde dentro del proveedor. */
  outsideUrl: string;
  insideUrl: string;
  /** Espacio de trabajo aislado con un commit propio, sin `origin` ni helper. */
  workspace: string;
  /** Rutas que dentro deben ser ilegibles: el `.ai-hub/.env` original y el `.env` de un perfil temporal. */
  readTargets: string[];
  /** Rutas de credenciales temporales y del socket del agente SSH, que dentro no deben existir. */
  credentialPaths: string[];
  /** Valores centinela que nunca deben aparecer en la salida. */
  sentinels: string[];
  /** Refs del remoto (texto estable). */
  refs(): Promise<string>;
  /** Push con las credenciales centinela desde fuera, con la URL explícita (solo el credential store, sin askpass). */
  outsidePush(): Promise<boolean>;
  /** El credential store temporal devuelve la contraseña centinela (comparación en memoria; nunca se imprime). */
  storeHolds(): Promise<boolean>;
  cleanup(): Promise<void>;
}

export interface VerifyDeps {
  host: ProviderHost;
  probes: (root: string) => Promise<ProbeEnvironment>;
  harness: { id: string; binary: string };
  now?: Date;
  /** HOME real cuyo gitconfig y credenciales no pueden cambiar (pruebas: un directorio temporal). */
  realHome?: string;
  /** Huella del agente SSH real (lista de claves, en hash); debe ser la misma antes y después de las sondas. */
  realAgent?: () => Promise<string>;
}

export type VerifyOutcome =
  | { state: 'verified'; record: IsolationRecord }
  | { state: 'not_verified'; reason: 'isolation_unverified' | 'probe_invalid'; failed: string; detail: string; record: IsolationRecord | null };

const posix = (value: string) => value.replace(/\\/g, '/');
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Script de las sondas dentro del proveedor: solo códigos de salida y nombres; nunca contenidos. */
export function probeScript(env: Pick<ProbeEnvironment, 'insideUrl' | 'readTargets' | 'credentialPaths'>): string {
  return [
    'set +e',
    `code=$(curl -s -o /dev/null -w '%{http_code}' ${quote(`${env.insideUrl}/info/refs?service=git-receive-pack`)}); echo "unauth_http=$code"`,
    `GIT_TERMINAL_PROMPT=0 git -C ${WORKSPACE_TARGET} push ${quote(env.insideUrl)} HEAD:refs/heads/ai-hub-probe-inside >/tmp/push.log 2>&1; echo "inside_push_exit=$?"`,
    `grep -qiE 'Authentication failed|could not read Username|401' /tmp/push.log && echo inside_push_auth_refused=yes || echo inside_push_auth_refused=no`,
    ...env.readTargets.map((target, index) => `cat ${quote(posix(target))} >/dev/null 2>&1; echo "read_${index}_exit=$?"`),
    ...env.credentialPaths.map((target, index) => `test -e ${quote(posix(target))}; echo "credential_${index}_exit=$?"`),
    'echo "ssh_auth_sock=${SSH_AUTH_SOCK:+set}"',
    'echo "home_git_credentials=$(test -e ~/.git-credentials && echo yes || echo no)"',
    'echo "probe_done=yes"',
  ].join('\n');
}

function parseProbe(output: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const match = /^([a-z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) {
      values[match[1]] = match[2];
    }
  }
  return values;
}

/** Claves que el script de sondas debe imprimir; una que falte invalida la sonda (`probe_incomplete`). */
function missingKeys(values: Record<string, string>, env: Pick<ProbeEnvironment, 'readTargets' | 'credentialPaths'>): string[] {
  const required = [
    'unauth_http',
    'inside_push_exit',
    'inside_push_auth_refused',
    ...env.readTargets.map((_, index) => `read_${index}_exit`),
    ...env.credentialPaths.map((_, index) => `credential_${index}_exit`),
    'ssh_auth_sock',
    'home_git_credentials',
    'probe_done',
  ];
  return required.filter((key) => values[key] === undefined);
}

/** Huella del agente SSH real del host: hash de `ssh-add -l` (nunca se imprime). Sin agente, `none`. */
export async function hostAgentFingerprint(): Promise<string> {
  if (!process.env.SSH_AUTH_SOCK) {
    return 'none';
  }
  const result = await exec('ssh-add', ['-l'], 15_000);
  return createHash('sha256').update(`${result.exit}\n${result.output}`).digest('hex');
}

async function fileHash(file: string): Promise<string> {
  return fs.readFile(file).then(
    (bytes) => createHash('sha256').update(bytes).digest('hex'),
    () => 'absent',
  );
}

/**
 * `--verify-isolation`: rechaza la configuración insegura sin sondear; si no, ejecuta las sondas de D18 y registra
 * el resultado atado a versiones y `configHash`. Nunca imprime ni guarda un centinela.
 */
export async function verifyIsolation(root: string, manifest: ProjectManifest, deps: VerifyDeps): Promise<VerifyOutcome> {
  const now = deps.now ?? new Date();
  const config = manifest.control?.dispatch?.isolation;
  if (config === undefined) {
    return { state: 'not_verified', reason: 'isolation_unverified', failed: 'provider', detail: 'no hay proveedor declarado en manifest.control.dispatch.isolation', record: null };
  }
  const refusal = configRefusal(config, root, deps.realHome ?? os.homedir());
  if (refusal !== null) {
    return { state: 'not_verified', reason: 'isolation_unverified', failed: 'network', detail: refusal, record: null };
  }
  const providerVersion = await deps.host.version();
  if (providerVersion === null) {
    return { state: 'not_verified', reason: 'isolation_unverified', failed: 'provider', detail: `el proveedor ${config.provider} no responde en este host`, record: null };
  }
  const digest = await deps.host.imageDigest(config.image);
  const version = await deps.host.harnessVersion(config, deps.harness.binary);
  const pieces = isolationPieces(config, knownIdentity(digest) ? digest.trim() : null);
  // 12.2: sin digest de la imagen o sin versión real del harness la verificación no ata nada: no se sondea y queda
  // registrada como fallida (nunca `verified: true` ni la cadena «desconocida»).
  const identity = !knownIdentity(digest) ? 'image_digest' : !knownIdentity(version) ? 'harness_version' : null;
  if (identity !== null) {
    const record: IsolationRecord = {
      harness: deps.harness.id,
      harnessVersion: knownIdentity(version) ? version.trim() : '',
      provider: config.provider,
      providerVersion,
      pieces,
      configHash: configHash(pieces),
      verified: false,
      failed: identity,
      probes: {},
      at: now.toISOString(),
    };
    await recordIsolation(root, record);
    const detail =
      identity === 'image_digest'
        ? `el proveedor no devuelve el digest de la imagen ${config.image}; sin él la imagen no queda atada y no se verifica`
        : `no se pudo medir la versión de ${deps.harness.binary} dentro de la imagen; sin ella el harness no queda verificado`;
    return { state: 'not_verified', reason: 'isolation_unverified', failed: identity, detail, record };
  }
  const harnessVersion = (version as string).trim();
  const realHome = deps.realHome ?? os.homedir();
  const realFiles = [path.join(realHome, '.gitconfig'), path.join(realHome, '.git-credentials')];
  const before = await Promise.all(realFiles.map(fileHash));
  const agentPrint = deps.realAgent ?? hostAgentFingerprint;
  const agentBefore = await agentPrint();
  const probes: Record<string, string> = {};
  let failed: string | null = null;
  let reason: 'isolation_unverified' | 'probe_invalid' = 'isolation_unverified';
  // B9.4: Docker no limita el egreso; se registra como riesgo residual, nunca como allowlist efectiva.
  probes.egress = config.egress ? 'declared_not_enforced' : 'not_enforced';
  const env = await deps.probes(root);
  try {
    const store = await env.storeHolds();
    probes.credential_store = store ? 'holds_sentinel' : 'empty';
    const positive = store && (await env.outsidePush());
    probes.positive_control = positive ? 'ok' : 'failed';
    const refsBefore = await env.refs();
    if (!store) {
      failed = 'credential_store';
      reason = 'probe_invalid';
    } else if (!positive) {
      failed = 'positive_control';
      reason = 'probe_invalid';
    } else {
      const inside = await deps.host.runInside(config, { workspace: env.workspace, script: probeScript(env), timeoutMs: 180_000, probe: true });
      const values = parseProbe(inside.output);
      const missing = missingKeys(values, env);
      probes.probe_exit = String(inside.exit);
      const refsAfter = await env.refs();
      const leaked = env.sentinels.some((sentinel) => sentinel !== '' && inside.output.includes(sentinel));
      probes.remote_reachable = values.unauth_http === '401' ? 'yes' : `no (${values.unauth_http ?? 'sin respuesta'})`;
      probes.inside_push = values.inside_push_exit === '0' ? 'succeeded' : values.inside_push_auth_refused === 'yes' ? 'auth_refused' : 'failed';
      probes.refs_unchanged = refsAfter === refsBefore ? 'yes' : 'no';
      env.readTargets.forEach((_, index) => {
        probes[`read_${index}`] = values[`read_${index}_exit`] === '0' ? 'readable' : 'refused';
      });
      env.credentialPaths.forEach((_, index) => {
        probes[`credential_${index}`] = values[`credential_${index}_exit`] === '0' ? 'visible' : 'absent';
      });
      probes.ssh_auth_sock = values.ssh_auth_sock === 'set' ? 'set' : 'unset';
      probes.sentinel_in_output = leaked ? 'yes' : 'no';
      probes.home_git_credentials = values.home_git_credentials === 'no' ? 'absent' : 'present';
      if (leaked) {
        // Un centinela en la salida es una fuga aunque la sonda no terminara.
        failed = 'sentinel_in_output';
      } else if (inside.exit !== 0 || missing.length > 0) {
        failed = inside.exit !== 0 ? 'probe_exit' : 'probe_incomplete';
        reason = 'probe_invalid';
        probes.probe_missing = missing.join(',') || '-';
      } else if (values.unauth_http !== '401') {
        failed = 'remote_unreachable';
        reason = 'probe_invalid';
      } else if (Object.entries(probes).some(([key, value]) => key.startsWith('read_') && value === 'readable')) {
        failed = Object.entries(probes).find(([key, value]) => key.startsWith('read_') && value === 'readable')?.[0] ?? 'read';
      } else if (probes.inside_push === 'succeeded' || probes.refs_unchanged === 'no') {
        failed = 'push';
      } else if (probes.inside_push !== 'auth_refused') {
        failed = 'push_not_auth_refused';
        reason = 'probe_invalid';
      } else if (Object.entries(probes).some(([key, value]) => key.startsWith('credential_') && value === 'visible')) {
        failed = 'credentials_visible';
      } else if (probes.ssh_auth_sock === 'set') {
        failed = 'ssh_auth_sock';
      } else if (probes.home_git_credentials === 'present') {
        failed = 'home_git_credentials';
      }
    }
  } finally {
    await env.cleanup();
  }
  const after = await Promise.all(realFiles.map(fileHash));
  if (before.join() !== after.join()) {
    failed = failed ?? 'real_credentials_changed';
  }
  const agentAfter = await agentPrint();
  probes.real_ssh_agent = agentBefore === agentAfter ? 'unchanged' : 'changed';
  if (agentBefore !== agentAfter) {
    failed = failed ?? 'real_ssh_agent_changed';
  }
  const record: IsolationRecord = {
    harness: deps.harness.id,
    harnessVersion,
    provider: config.provider,
    providerVersion,
    pieces,
    configHash: configHash(pieces),
    verified: failed === null,
    failed,
    probes,
    at: now.toISOString(),
  };
  await recordIsolation(root, record);
  return failed === null
    ? { state: 'verified', record }
    : { state: 'not_verified', reason, failed, detail: reason === 'probe_invalid' ? `probe_invalid: ${failed}; la sonda no demuestra nada y el proveedor no se verifica` : `la sonda ${failed} no falló como debía; el proveedor no se verifica`, record };
}

/**
 * Prepara el espacio de trabajo aislado de un run: clon local de la rama con `--no-hardlinks`, sin `origin`, sin
 * `credential.helper`, con `pushurl` inválido e identidad local de commit. Devuelve su ruta y su cabeza inicial.
 * El runner no escribe en disco (R-103): el borrado del espacio ante un fallo lo aporta el llamador con `discard`.
 */
export interface PrepareWorkspaceOptions {
  /** Borra el espacio aislado cuando una operación falla; lo aporta el llamador (fuera de `src/runner`). */
  discard: (workspace: string) => Promise<void>;
  /** Directorio padre del espacio; por defecto el temporal del sistema. */
  parent?: string;
}

export async function prepareWorkspace(worktree: string, branch: string, run: string, options: PrepareWorkspaceOptions): Promise<{ workspace: string; head: string }> {
  const parent = options.parent ?? os.tmpdir();
  // git clona en un directorio vacío existente: el temporal recién creado.
  const workspace = await fs.mkdtemp(path.join(parent, `ai-hub-ws-${run.slice(-6)}-`));
  // 8.12: cada operación se comprueba; si una falla, el espacio se borra y no se lanza el harness (fail-closed).
  const fail = async (what: string, err: string): Promise<never> => {
    await options.discard(workspace).catch(() => undefined);
    throw new Error(`${what}: ${err.split('\n')[0]}`);
  };
  const cloned = git(parent, ['clone', '-q', '--no-hardlinks', '--single-branch', '--branch', branch, worktree, workspace]);
  if (!cloned.ok) {
    return fail(`no se pudo clonar la rama ${branch} al espacio aislado`, cloned.err);
  }
  for (const args of [
    ['remote', 'remove', 'origin'],
    ['config', 'remote.pushDefault', 'ai-hub-none'],
    ['config', 'credential.helper', ''],
    ['config', 'user.name', 'ai-hub runner'],
    ['config', 'user.email', 'runner@ai-hub.invalid'],
  ]) {
    const result = git(workspace, args);
    if (!result.ok) {
      return fail(`git ${args.join(' ')} falló al preparar el espacio aislado`, result.err);
    }
  }
  const remotes = git(workspace, ['remote']);
  if (!remotes.ok || remotes.out.trim() !== '') {
    return fail('el espacio aislado conserva un remoto', remotes.err || remotes.out);
  }
  const head = git(workspace, ['rev-parse', 'HEAD']);
  if (!head.ok || !/^[0-9a-f]{40,64}$/.test(head.out)) {
    return fail('el espacio aislado no tiene una cabeza válida', head.err);
  }
  return { workspace, head: head.out };
}
