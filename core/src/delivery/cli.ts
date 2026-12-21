import path from 'node:path';
import type { CliContext, ParsedArgs } from '../cli/types.js';
import { readRegistry } from '../control/dispatch-registry.js';
import { defaultTrackerFetch, trackerFromHarness, type TrackerFetch } from '../control/tracker.js';
import { loadManifestContext } from '../manifest/manifest.js';
import { git, readAssociations } from './association.js';
import { openChangeRequest } from './change-request.js';

/**
 * `ai-hub delivery open <iid>` (issue-driven-orchestration D11): el único camino de push de la ejecución despachada.
 * Empuja la rama de la asociación de la issue sin forzar (un rechazo es `push_rejected`, sin reintento forzado) y
 * después abre o reencuentra la petición de cambio en draft. Corre como proceso aparte: lo invoca el despachador tras
 * un cierre aceptado, o el propietario. Ningún agente, harness, `control apply` ni `control deliver` llega aquí; nunca
 * aprueba ni fusiona. La última línea de la salida es un JSON `{ok, reason, changeRequest}` que el despachador lee.
 */
export const DELIVERY_USAGE = 'uso: ai-hub delivery open <iid>';

export interface DeliveryDeps {
  trackerFetch?: TrackerFetch;
  /** Push inyectable (pruebas con doble de git); por defecto `git push origin refs/heads/<rama>`. */
  push?: (worktree: string, branch: string) => { ok: boolean; detail: string };
}

let deps: DeliveryDeps = {};
export function setDeliveryDeps(next: DeliveryDeps): void {
  deps = next;
}

/** Push sin `--force` ni `+refspec`: si el remoto avanzó, git lo rechaza y no se reintenta. */
export function pushWithoutForce(worktree: string, branch: string): { ok: boolean; detail: string } {
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-')) {
    return { ok: false, detail: `rama no válida: ${branch}` };
  }
  const result = git(worktree, ['push', '--porcelain', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
  return { ok: result.ok, detail: result.ok ? 'push aceptado' : (result.err.split('\n').find((line) => /rejected|error|fatal/i.test(line)) ?? 'push rechazado') };
}

/**
 * Rama base válida para la petición de cambio: un nombre de rama, nunca un SHA, `HEAD` ni una ruta con `..`. Sin ella la
 * entrega falla cerrada antes del push (el tracker espera una rama como destino, no un commit).
 */
export function deliveryBase(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const base = value.trim();
  const valid =
    /^[A-Za-z0-9._/-]+$/.test(base) &&
    !base.startsWith('-') &&
    !base.startsWith('/') &&
    !base.endsWith('/') &&
    !base.endsWith('.lock') &&
    !base.includes('..') &&
    !base.includes('//') &&
    base !== 'HEAD' &&
    !/^[0-9a-f]{7,64}$/.test(base);
  return valid ? base : null;
}

function result(ctx: CliContext, ok: boolean, reason: string | null, changeRequest: number | null): number {
  ctx.io.out(JSON.stringify({ ok, reason, changeRequest }));
  return ok ? 0 : 1;
}

export async function cmdDelivery(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [sub, raw] = args.positionals;
  const iid = Number.parseInt(raw ?? '', 10);
  if (sub !== 'open' || !Number.isInteger(iid) || !/^\d+$/.test(raw ?? '')) {
    ctx.io.err(DELIVERY_USAGE);
    return 2;
  }
  const manifest = (await loadManifestContext(ctx.root)).manifest;
  const association = Object.values(await readAssociations(ctx.root)).find((item) => item.iid === iid);
  if (association === undefined) {
    ctx.io.err(`#${iid}: sin asociación de entrega; no se empuja nada`);
    return result(ctx, false, 'association_missing', null);
  }
  const base = deliveryBase(manifest.delivery?.base);
  if (base === null) {
    ctx.io.err(`#${iid}: delivery_base_missing (configuration): manifest.delivery.base no declara una rama válida; no se empuja nada ni se abre el draft`);
    return result(ctx, false, 'delivery_base_missing', null);
  }
  const worktree = path.resolve(ctx.root, association.worktree);
  const pushed = (deps.push ?? pushWithoutForce)(worktree, association.branch);
  if (!pushed.ok) {
    ctx.io.err(`#${iid}: push_rejected: ${pushed.detail}; integra la rama remota a mano (sin forzar) y vuelve a intentarlo`);
    return result(ctx, false, 'push_rejected', null);
  }
  const registry = await readRegistry(ctx.root);
  const entry = registry.ok ? registry.entries.get(iid) : undefined;
  const closings = Object.entries(entry?.closings ?? {}).map(([round, closing]) => `ronda ${round}: ${closing.state} (run ${closing.run})`);
  try {
    const tracker = await trackerFromHarness(ctx.root, manifest, deps.trackerFetch ?? defaultTrackerFetch);
    const issue = await tracker.issue(iid);
    const opened = await openChangeRequest(ctx.root, tracker, {
      iid,
      title: issue.title,
      target: base,
      summary: `Entrega de la issue #${iid} desde la rama ${association.branch}. La revisión y el merge son humanos.`,
      testEvidence: closings.length > 0 ? closings.join('; ') : 'cierres registrados por el despachador',
      issueUrl: `#${iid}`,
    });
    ctx.io.err(`#${iid}: ${tracker.changeRequestName.short} ${tracker.changeRequestName.ref}${opened.iid} ${opened.created ? 'abierto en draft' : 'ya existía'}; ${opened.reason}`);
    return result(ctx, true, null, opened.iid);
  } catch (error) {
    ctx.io.err(`#${iid}: change_request_failed: ${(error as Error).message}`);
    return result(ctx, false, 'change_request_failed', null);
  }
}
