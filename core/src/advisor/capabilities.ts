import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProjectManifest } from '../manifest/manifest.js';
import { STATE_DIR } from '../harness/state-store.js';
import { advisorWritesSupported } from '../control/tracker.js';
import { transactWrite } from '../writes/transaction.js';

/**
 * Capacidades del advisor (R-085; installation-context-and-advisor-write D7).
 * - `repo_read` y `execution_request` siguen desactivadas mientras no haya una verificación de aislamiento de
 *   herramientas (experimento 2.3 o frontera alternativa 2.8) para este host y esta versión de Hermes; aun con ella,
 *   su habilitación es de las tareas condicionadas 5.4–5.5 (abiertas). Este change no las habilita nunca.
 * - `issue_create` e `issue_note` se habilitan en el nivel local: declaradas en `manifest.advisor.capabilities`,
 *   con todos los checks locales en verde en este host y esta versión de Hermes, y con el riesgo de usuario compartido
 *   aceptado. Ese nivel no es aislamiento: su etiqueta es la del propietario ({@link ACTIVE_LABEL}).
 * Un resultado 2.3/2.8 que muestre acceso al `.env` de control anula el grant local. Todo se recalcula en cada lectura.
 */

export const ADVISOR_CAPABILITIES = ['repo_read', 'issue_create', 'issue_note', 'execution_request'] as const;
export type AdvisorCapability = (typeof ADVISOR_CAPABILITIES)[number];
/** Las únicas declarables en `manifest.advisor.capabilities`. */
export const DECLARABLE_CAPABILITIES = ['issue_create', 'issue_note'] as const;
export type DeclarableCapability = (typeof DECLARABLE_CAPABILITIES)[number];

/** Etiqueta exacta del nivel local (decisión del propietario OD-1). */
export const ACTIVE_LABEL = 'activo, nivel local, riesgo de usuario compartido aceptado';
export const ENROLL = 'ai-hub advisor enroll';
export const RISK_FLAG = '--accept-shared-user-risk';

export const ISOLATION_FILE = `${STATE_DIR}/advisor-isolation.json`;
export const LOCAL_GRANT_FILE = `${STATE_DIR}/advisor-local.json`;

/** Resultado de la verificación de aislamiento de herramientas (2.3 o 2.8), escrito por ese experimento. */
export interface IsolationRecord {
  host: string;
  hermesVersion: string;
  boundary: 'hermes' | 'os-user' | 'container';
  verifiedAt: string;
  evidence: string;
  /** `true` si el experimento mostró que el perfil del advisor alcanza el `.env` de control: revoca el grant local. */
  controlEnvReachable?: boolean;
}

export const LOCAL_CHECK_IDS = [
  'profile_separate',
  'credential_present',
  'credential_reuse',
  'no_control_path',
  'allowlist',
  'skill_current',
  'shell',
  'tracker_supported',
  'project_resolves',
] as const;
export type LocalCheckId = (typeof LOCAL_CHECK_IDS)[number];

/** `project`: copia del token del tracker de `.ai-hub/.env`; `own`: cualquier otro token. */
export type CredentialSource = 'own' | 'project';

/** Registro del nivel local de este host: nunca guarda valores ni rutas. */
export interface LocalGrantRecord {
  v: 1;
  level: 'local';
  checks: Record<LocalCheckId, boolean>;
  riskAccepted: boolean;
  /** Origen de la credencial del tracker: token propio o copia del token del proyecto (advisor-shared-token D3). */
  credential: CredentialSource;
  host: string;
  hermesVersion: string;
  verifiedAt: string;
}

export interface CurrentHost {
  host: string;
  hermesVersion: string | null;
}

export interface CapabilityRow {
  capability: AdvisorCapability;
  enabled: boolean;
  reason: string;
}

/** Primera condición que falta para el nivel local, con su código y la acción que la resuelve. */
export interface InertReason {
  code: string;
  text: string;
  action: string;
}

export interface AdvisorCapabilityReport {
  enabled: AdvisorCapability[];
  rows: CapabilityRow[];
  lines: string[];
  /** `null` si al menos una capacidad está activa en el nivel local. */
  inert: InertReason | null;
  /** Origen de la credencial según el registro local, o `null` sin registro. */
  source: CredentialSource | null;
}

/** Sufijo del nivel activo cuando la credencial es la copia del token del proyecto (advisor-shared-token D5). */
export const SHARED_IDENTITY = 'con la identidad del proyecto en GitLab';

function sharedSuffix(report: AdvisorCapabilityReport): string {
  return report.source === 'project' ? `, ${SHARED_IDENTITY}` : '';
}

async function readJson(file: string): Promise<unknown> {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  if (text === null) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export async function readIsolation(root: string): Promise<IsolationRecord | null> {
  const record = (await readJson(path.join(root, ...ISOLATION_FILE.split('/')))) as Partial<IsolationRecord> | null;
  return record !== null && typeof record === 'object' && typeof record.host === 'string' && typeof record.hermesVersion === 'string' ? (record as IsolationRecord) : null;
}

export async function readLocalGrant(root: string): Promise<LocalGrantRecord | null> {
  const record = (await readJson(path.join(root, ...LOCAL_GRANT_FILE.split('/')))) as Partial<LocalGrantRecord> | null;
  if (record === null || typeof record !== 'object' || record.level !== 'local' || typeof record.host !== 'string' || typeof record.hermesVersion !== 'string') {
    return null;
  }
  const checks = (record.checks ?? {}) as Partial<Record<LocalCheckId, boolean>>;
  return {
    v: 1,
    level: 'local',
    checks: Object.fromEntries(LOCAL_CHECK_IDS.map((id) => [id, checks[id] === true])) as Record<LocalCheckId, boolean>,
    riskAccepted: record.riskAccepted === true,
    // D3: `project` solo si el archivo lo dice; sin campo, `own` o un valor desconocido se leen como `own` (sin reescribir).
    credential: record.credential === 'project' ? 'project' : 'own',
    host: record.host,
    hermesVersion: record.hermesVersion,
    verifiedAt: typeof record.verifiedAt === 'string' ? record.verifiedAt : '',
  };
}

export async function writeLocalGrant(root: string, record: LocalGrantRecord): Promise<void> {
  const file = path.join(root, ...LOCAL_GRANT_FILE.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  const result = await transactWrite({ root, file, module: 'advisor/capabilities.ts', capture: false, transform: () => `${JSON.stringify(record, null, 2)}\n` });
  if (result.status === 'stopped') {
    throw new Error(`${LOCAL_GRANT_FILE}: escritura detenida (${result.reason}): ${result.detail}`);
  }
}

/** `ai-hub advisor enroll --revoke`: borra el registro; las capacidades quedan desactivadas en la siguiente lectura. */
export async function revokeLocalGrant(root: string): Promise<boolean> {
  const file = path.join(root, ...LOCAL_GRANT_FILE.split('/'));
  return fs.rm(file).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  });
}

/** Capacidades declaradas en el manifiesto (solo las declarables; el loader ya rechazó las demás). */
export function declaredCapabilities(manifest: Pick<ProjectManifest, 'advisor'> | null): DeclarableCapability[] {
  const declared = manifest?.advisor?.capabilities ?? [];
  return DECLARABLE_CAPABILITIES.filter((capability) => declared.includes(capability));
}

const ISOLATION_MISSING = 'falta la verificación de aislamiento del perfil del advisor (experimento 2.3 o frontera alternativa 2.8)';

function isolationReason(record: IsolationRecord | null, current: CurrentHost): string {
  if (record === null) {
    return ISOLATION_MISSING;
  }
  if (record.host !== current.host || record.hermesVersion !== current.hermesVersion) {
    return `la verificación registrada es de ${record.host} con Hermes ${record.hermesVersion}; este host es ${current.host} con Hermes ${current.hermesVersion ?? 'desconocido'}`;
  }
  if (record.controlEnvReachable === true) {
    return `el resultado 2.3/2.8 del ${record.verifiedAt} muestra que el advisor alcanza el .env de control`;
  }
  return `aislamiento verificado (${record.boundary}, ${record.verifiedAt}); la habilitación es de las tareas condicionadas 5.4–5.5`;
}

export interface LevelInput {
  manifest: Pick<ProjectManifest, 'advisor' | 'tracker'> | null;
  /** Registro del nivel local (o los checks recién medidos, en `enroll`). */
  grant: LocalGrantRecord | null;
  isolation: IsolationRecord | null;
  current: CurrentHost;
}

/**
 * Primera condición que falta para el nivel local: anulación por 2.3/2.8, tracker soportado, verificación local,
 * credencial, declaración, checks locales, aceptación del riesgo y vigencia del registro (host y versión de Hermes).
 */
export function inertReason(input: LevelInput): InertReason | null {
  const { manifest, grant, isolation, current } = input;
  if (isolation !== null && isolation.controlEnvReachable === true && isolation.host === current.host && isolation.hermesVersion === current.hermesVersion) {
    return { code: 'isolation_negative', text: `el resultado 2.3/2.8 del ${isolation.verifiedAt} muestra que el advisor alcanza el .env de control; el grant local queda revocado`, action: 'resuelve el aislamiento antes de volver a habilitar el advisor' };
  }
  const kind = manifest?.tracker?.kind;
  if (manifest !== null && !advisorWritesSupported(kind)) {
    return { code: 'tracker_supported', text: kind === undefined ? 'sin manifest.tracker' : `tracker ${kind} sin cliente del advisor`, action: kind === undefined ? 'ai-hub init' : 'solo GitLab admite escrituras del advisor en esta versión' };
  }
  if (grant === null) {
    return { code: 'local_missing', text: `${ISOLATION_MISSING}, y falta la verificación del nivel local en este host (${ENROLL})`, action: ENROLL };
  }
  if (!grant.checks.credential_present) {
    return { code: 'credential_missing', text: 'falta la credencial del tracker del advisor para este proyecto', action: `${ENROLL} --tracker-token-stdin` };
  }
  if (manifest !== null && declaredCapabilities(manifest).length === 0) {
    return { code: 'capabilities_missing', text: 'faltan las capacidades declaradas en manifest.advisor.capabilities', action: `${ENROLL} --capabilities issue_create,issue_note` };
  }
  const failed = LOCAL_CHECK_IDS.find((id) => !grant.checks[id]);
  if (failed !== undefined) {
    return { code: failed, text: failed, action: ENROLL };
  }
  if (!grant.riskAccepted) {
    return { code: 'risk_not_accepted', text: 'falta aceptar el riesgo de usuario compartido', action: `${ENROLL} ${RISK_FLAG}` };
  }
  if (grant.host !== current.host || grant.hermesVersion !== current.hermesVersion) {
    return {
      code: 'record_mismatch',
      text: `la verificación local es de ${grant.host} con Hermes ${grant.hermesVersion}; este host es ${current.host} con Hermes ${current.hermesVersion ?? 'desconocido'}`,
      action: ENROLL,
    };
  }
  return null;
}

/** Capacidades efectivas: declaración ∩ registro local válido, sin anulación, solo GitLab. Recalculadas en cada lectura. */
export function evaluateCapabilities(input: LevelInput): AdvisorCapabilityReport {
  const inert = inertReason(input);
  const declared = declaredCapabilities(input.manifest);
  const isolation = isolationReason(input.isolation, input.current);
  const rows: CapabilityRow[] = ADVISOR_CAPABILITIES.map((capability) => {
    if (capability === 'repo_read' || capability === 'execution_request') {
      return { capability, enabled: false, reason: isolation === ISOLATION_MISSING ? `${ISOLATION_MISSING}; el nivel local no la habilita` : isolation };
    }
    if (inert !== null) {
      return { capability, enabled: false, reason: inert.code === inert.text ? `check local ${inert.text} fallido · ${inert.action}` : `${inert.text} · ${inert.action}` };
    }
    if (!declared.includes(capability)) {
      return { capability, enabled: false, reason: `no declarada en manifest.advisor.capabilities · ${ENROLL} --capabilities` };
    }
    return { capability, enabled: true, reason: ACTIVE_LABEL };
  });
  const enabled = rows.filter((row) => row.enabled).map((row) => row.capability);
  return {
    enabled,
    rows,
    lines: rows.map((row) => `${row.capability}: ${row.enabled ? `activa (${row.reason})` : `desactivada (${row.reason})`}`),
    inert: enabled.length > 0 ? null : (inert ?? { code: 'capabilities_missing', text: 'faltan las capacidades declaradas', action: `${ENROLL} --capabilities issue_create,issue_note` }),
    source: input.grant?.credential ?? null,
  };
}

/** Lectura completa para `doctor`, `--check` y `confirm`. */
export async function advisorCapabilities(
  root: string,
  current: CurrentHost,
  manifest: Pick<ProjectManifest, 'advisor' | 'tracker'> | null = null,
): Promise<AdvisorCapabilityReport> {
  return evaluateCapabilities({ manifest, grant: await readLocalGrant(root), isolation: await readIsolation(root), current });
}

/** Línea de estado: `activo, nivel local, … (issue_create, issue_note)` o `inerte (<condición> · <acción>)`. */
export function statusText(report: AdvisorCapabilityReport): string {
  if (report.inert === null) {
    return `${ACTIVE_LABEL} (${report.enabled.join(', ')})${sharedSuffix(report)}`;
  }
  return `inerte (${report.inert.text} · ${report.inert.action.startsWith(ENROLL) ? ENROLL : report.inert.action})`;
}

/** Sin registro local ni resultado 2.3/2.8: lo que falta es la verificación (hermes-advisor › … until isolation is proven). */
export const UNVERIFIED_TEXT = 'inerte hasta verificar el aislamiento';

/**
 * Forma del resumen de instalación: `activo, …: issue_create, issue_note`, `inerte: <código> · <acción>`, o, sin
 * registro local (la persona saltó el acceso de escritura), {@link UNVERIFIED_TEXT}.
 */
export function summaryText(report: AdvisorCapabilityReport): string {
  if (report.inert === null) {
    return `${ACTIVE_LABEL}: ${report.enabled.join(', ')}${sharedSuffix(report)}`;
  }
  if (report.inert.code === 'local_missing') {
    return UNVERIFIED_TEXT;
  }
  return `inerte: ${report.inert.code} · ${report.inert.action.startsWith(ENROLL) ? ENROLL : report.inert.action}`;
}

/**
 * Línea única del advisor en `init` y en `advisor enroll` (control-onboarding › The installation summary states whether
 * the advisor is active or inert): siempre derivada del estado recalculado, nunca fija.
 */
export function levelLine(profile: string, report: AdvisorCapabilityReport): string {
  const text = summaryText(report);
  return `advisor: ${profile} (${text === UNVERIFIED_TEXT ? `inscrito, ${text}` : text})`;
}
