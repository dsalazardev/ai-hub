import type { ProjectManifest } from '../manifest/manifest.js';
import { DECLARE_TRACKER_ACTION } from '../cli/integrations.js';
import { controlSettings } from './ledger.js';
import { labelPermit } from './label-policy.js';
import type { HermesCli } from './hermes.js';
import { resolveListener } from './listener.js';
import { probeWebhook, type ProbeResult } from './webhook-config.js';
import { DEFAULT_CONTROL_PROFILE, LEGACY_HOST_NAMES, profiles } from './profiles.js';
import { findingLine, scanPollScripts } from './orphans.js';

export interface ControlCheck {
  id: 'control';
  ok: boolean;
  detail: string;
}

export interface ControlWebhookCheck {
  id: 'control:webhook';
  ok: boolean;
  detail: string;
}

export interface ControlWebhookInput {
  /** Hogar de Hermes (`hermesHome`). */
  home: string;
  /** Sonda del puerto; por defecto `GET /health` real. */
  probe?: (port: number) => Promise<ProbeResult>;
  profile?: string;
  /** Ruta de GitLab de este proyecto (named-hermes-profiles D3); sin ella, la heredada. */
  route?: string;
  /** CLI de Hermes ya resuelto; sin él solo cuentan los archivos y el puerto. */
  cli?: HermesCli | null;
}

/**
 * Check `control:webhook` de `doctor` (webhook-operativo 4.3): distingue «declarado» de «escuchando». El dueño del
 * listener, el bloque y el puerto salen de `resolveListener`, el mismo resolvedor del enrolamiento y de
 * `control enroll --check` (fabrica-verificable §D1). Sin bloque, el webhook es opcional y no falla: el tick es el
 * camino principal.
 */
export async function checkControlWebhook(input: ControlWebhookInput): Promise<ControlWebhookCheck> {
  const profile = input.profile ?? DEFAULT_CONTROL_PROFILE;
  const view = await resolveListener({
    cli: input.cli ?? null,
    home: input.home,
    profile,
    route: input.route ?? LEGACY_HOST_NAMES.route,
    probe: input.probe ?? ((port: number) => probeWebhook(port)),
    crossCheckList: false,
  });
  const block = view.block;
  if (block.kind === 'malformed') {
    return { id: 'control:webhook', ok: false, detail: `${view.paths.config} ${block.problem}` };
  }
  if (block.kind !== 'enabled') {
    return { id: 'control:webhook', ok: true, detail: 'no configurado (opcional: el tick es el camino principal de ingesta)' };
  }
  const health = view.health === 'not-probed' ? await (input.probe ?? ((port: number) => probeWebhook(port)))(block.port) : view.health;
  if (health === 'listening') {
    return { id: 'control:webhook', ok: true, detail: `habilitado y escuchando en 127.0.0.1:${block.port} (perfil ${view.owner})` };
  }
  if (health === 'foreign') {
    return { id: 'control:webhook', ok: false, detail: `el puerto ${block.port} está ocupado por otro proceso (perfil ${view.owner}); libéralo o cambia platforms.webhook.extra.port` };
  }
  return { id: 'control:webhook', ok: false, detail: `declarado en ${view.paths.config} pero no escucha en 127.0.0.1:${block.port}; reinicia con ${view.restartText}` };
}

/**
 * Check `control` de `doctor` (hermes-control 4.4): sin `manifest.control` informa "no configurado" sin
 * degradar; con él, resume aprobadores, caducidad y sondeo. Nunca lee credenciales.
 */
export function checkControl(manifest: ProjectManifest | null): ControlCheck {
  const settings = manifest ? controlSettings(manifest) : null;
  if (settings === null) {
    return { id: 'control', ok: true, detail: 'no configurado (manifest.control es opcional)' };
  }
  if (!manifest?.tracker) {
    return { id: 'control', ok: false, detail: `manifest.control necesita manifest.tracker (GitLab) · con las claves en .ai-hub/.env: ${DECLARE_TRACKER_ACTION}` };
  }
  const summary = `ttl ${settings.ttlHours} h · expire ${settings.expire} · sondeo cada ${settings.pollMinutes} min`;
  if (settings.approvers.length === 0) {
    return { id: 'control', ok: true, detail: `aviso: approvers vacío, las aprobaciones están desactivadas · ${summary}` };
  }
  return { id: 'control', ok: true, detail: `${settings.approvers.length} aprobador(es) en Discord · ${summary}` };
}

export interface ControlLabelsCheck {
  id: 'control:labels';
  ok: boolean;
  detail: string;
}

/**
 * Capacidad de escritura de etiquetas (R-004, R-111): `doctor` dice si los movimientos se retienen o se
 * escriben sin garantía. Nunca presenta una escritura sin garantía como protegida.
 */
export function checkControlLabels(manifest: ProjectManifest | null): ControlLabelsCheck | null {
  if (!manifest || controlSettings(manifest) === null) {
    return null;
  }
  const permit = labelPermit(manifest);
  if (permit.kind === 'protected') {
    return { id: 'control:labels', ok: true, detail: `actualización condicional de etiquetas disponible (${permit.capability.evidence})` };
  }
  if (permit.kind === 'unprotected') {
    return {
      id: 'control:labels',
      ok: true,
      detail:
        'aviso: label_update_unprotected · modo unprotected (opt-in): las etiquetas se escriben sin garantía atómica remota; el lock solo coordina a este host, no la interfaz web, otros hosts ni clientes externos; no cumple #1-C6',
    };
  }
  return {
    id: 'control:labels',
    ok: true,
    detail: 'aviso: label_update_unprotected · el tracker no ofrece actualización condicional verificada: aprobaciones, apply --preapproved y expire con block no mueven etiquetas (retención por defecto)',
  };
}

/**
 * Check `control:scripts` (named-hermes-profiles 4.1): scripts de poll gestionados en los perfiles configurados. Un
 * script desactualizado de ESTE proyecto falla (su poll apunta a otra raíz); uno huérfano de otro proyecto se informa
 * con su limpieza manual sin fallar. Solo lectura; sin scripts gestionados no hay check.
 */
export interface ControlScriptsCheck {
  id: 'control:scripts';
  ok: boolean;
  detail: string;
}

export async function checkControlScripts(input: { home: string; root: string; manifest: ProjectManifest }): Promise<ControlScriptsCheck | null> {
  const names = profiles(input.manifest);
  const findings = await scanPollScripts(input.home, [names.control, names.advisor], input.root, input.manifest.project.id);
  if (findings.length === 0) {
    return null;
  }
  const notes = findings.map(findingLine).filter((line): line is string => line !== null);
  const stale = findings.some((finding) => finding.kind === 'stale');
  return { id: 'control:scripts', ok: !stale, detail: notes.length > 0 ? notes.join('; ') : `scripts de poll al día (${findings.length})` };
}

export interface ControlDispatchCheck {
  id: 'control:dispatch';
  ok: boolean;
  detail: string;
}

/** Dobles inyectables del descubrimiento y del proveedor (pruebas); por defecto, los del host. */
export interface ControlDispatchDeps {
  discovery?: import('../runner/discovery.js').DiscoveryDeps;
  provider?: import('../runner/isolation.js').ProviderHost;
}

/**
 * Despacho y aislamiento (issue-driven-orchestration 9.3, D18). Informa `dispatch: disabled` o `enabled since` con el
 * job, el harness con escritura elegible (o el motivo por harness) y la verificación del proveedor: versiones del
 * proveedor y del harness, digest de la imagen y piezas de configuración frente a `isolation.json`. Solo consultas
 * de lectura (versión, digest); nunca ejecuta sondas, no lee valores secretos ni llama al tracker. `null` cuando el
 * proyecto no declara `manifest.control`.
 */
export async function checkControlDispatch(root: string, manifest: ProjectManifest | null, deps: ControlDispatchDeps = {}): Promise<ControlDispatchCheck | null> {
  if (manifest === null || manifest.control === undefined) {
    return null;
  }
  const dispatch = manifest.control.dispatch;
  // 9.3: con manifest.control declarado, el despacho apagado se informa siempre (también sin bloque dispatch).
  if (dispatch === undefined || dispatch.enabled !== true) {
    return {
      id: 'control:dispatch',
      ok: true,
      detail: `dispatch: disabled (${dispatch === undefined ? 'control.dispatch ausente' : 'control.dispatch.enabled = false'}); no hay reclamos, peticiones ni lanzamientos · se activa con ai-hub control dispatch --enable`,
    };
  }
  const { labelPermit } = await import('./label-policy.js');
  if (labelPermit(manifest).kind === 'withheld') {
    return {
      id: 'control:dispatch',
      ok: false,
      detail: 'dispatch: label_update_unprotected — el despacho está activado pero control.labels.mode no es unprotected, así que no reclama, no pide ni lanza nada. Acción: declara control.labels.mode: unprotected o ejecuta ai-hub control dispatch --disable',
    };
  }
  const { ISOLATION_ACTION, dockerHost, isolationStatus } = await import('../runner/isolation.js');
  const { dispatchHarnessSelection, dispatchJobName } = await import('./dispatch.js');
  const { hostDiscoveryDeps } = await import('../runner/host.js');
  const { HARNESS_DECLARATIONS } = await import('../runner/discovery.js');
  const job = dispatchJobName(profiles(manifest).control, manifest.project.id);
  const selection = await dispatchHarnessSelection(manifest, deps.discovery ?? hostDiscoveryDeps());
  if (selection.selected === null) {
    const reasons = selection.skipped.map((item) => `${item.id} (${item.reason})`).join('; ');
    return { id: 'control:dispatch', ok: false, detail: `dispatch: no eligible writing harness — ${reasons || 'ninguno declarado'}` };
  }
  const harnessId = selection.selected.id;
  const binary = HARNESS_DECLARATIONS.find((item) => item.id === harnessId)?.binary ?? harnessId;
  const status = await isolationStatus(root, manifest, deps.provider ?? dockerHost(), { id: harnessId, binary });
  if (!status.verified) {
    return { id: 'control:dispatch', ok: false, detail: `dispatch: isolation_unverified (${status.pieces.join(', ')}): ${status.detail}; la verificación la hace ${ISOLATION_ACTION}, doctor no ejecuta sondas` };
  }
  const record = status.record;
  return {
    id: 'control:dispatch',
    ok: true,
    detail: `dispatch: enabled since ${dispatch.since ?? '-'} · job ${job} · harness ${record.harness} ${record.harnessVersion} · proveedor ${record.provider} ${record.providerVersion} verificado · configHash ${record.configHash.slice(0, 12)}`,
  };
}
