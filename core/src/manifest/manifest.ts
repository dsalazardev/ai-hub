import fs from 'node:fs/promises';
import { replaceOwned } from '../writes/replace.js';
import { existsSync } from 'node:fs';
import { PACKAGE_NAME } from '../package-info.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { profileNameProblem, profiles } from '../control/profiles.js';
import { PROJECT_RULE_MESSAGES, validateProject } from '../control/tracker.js';
import { parse } from 'yaml';
import { ENGINE_COUNTS, ENGINE_SKILLS_DIR, loadEngine, type EngineManifest } from '../engine/engine.js';
import { frontmatterString, splitFrontmatter } from '../frontmatter.js';
import { validateAgentHeader } from '../agents/header.js';
import { validateAreas, type AreaSpec } from '../engine/scopes.js';
import { findPresetAsset, resolvePreset, type ResolvedPreset } from '../presets/resolve.js';
import type { PresetDangerPattern } from '../presets/schema.js';
import { ENGINE_RULES_DIR, normalizeRuleId, type SelectionMode } from '../catalog.js';
import { validateProjectSpeckit, type ProjectSpeckit } from '../speckit/settings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, '..', '..', 'schema', 'manifest.schema.json');
const ENGINE_AGENTS = path.join(__dirname, '..', '..', 'agents');

export const MANIFEST_FILE = 'manifest.yaml';
export const INVENTORY_RELATIVE = 'core/manifest.json';
export { ENGINE_COUNTS };

/**
 * Despacho desde issues (issue-driven-orchestration D1): opt-in por proyecto. `since` (ISO 8601) separa las issues
 * que se despachan solas de las que necesitan `--adopt`; `everyMinutes` es la cadencia del job (por defecto la del
 * poll) y `maxRounds` el tope de rondas de aclaración (por defecto el del motor, que nunca se supera).
 */
/** Proveedor de aislamiento de las ejecuciones despachadas (issue-driven-orchestration D18). */
export interface IsolationProviderConfig {
  provider: 'docker';
  image: string;
  /** Modo de red; 'host' se rechaza al verificar. Por defecto, 'bridge'. */
  network?: string;
  egress?: string[];
  /** Nombres (nunca valores) de las variables que entran: la credencial del modelo. */
  env?: string[];
  /** Montajes de solo lectura del runtime; el espacio de trabajo lo monta el adaptador. */
  mounts?: Array<{ source: string; target: string; mode?: 'ro' | 'rw' }>;
  profile?: string;
}

export interface DispatchConfig {
  enabled: boolean;
  since?: string;
  everyMinutes?: number;
  maxRounds?: number;
  isolation?: IsolationProviderConfig;
}

export interface ProjectManifest {
  version: 2;
  project: { id: string; name: string };
  preset: { id: string; version: number; source: 'package' };
  stack: { languages: string[]; frontend?: string; backend?: string; packageManager?: string; [key: string]: string | string[] | undefined };
  commands: Record<string, string>;
  paths: { source: string[]; tests: string[]; docs: string[]; areas?: AreaSpec[] };
  targets: string[];
  policy: {
    trunk: 'auto' | 'closed' | 'open';
    guardMode: 'shadow' | 'enforce';
    worktrees: boolean;
    optOuts: string[];
    dangerPatterns?: PresetDangerPattern[];
    /** Solo restrictivo (A2): nunca por encima de `loop.converge.max_rounds` del motor. */
    maxRounds?: number;
    /** Solo restrictivo (E4): nunca por encima de `policy_limits.wip` del motor. */
    wip?: number;
    requireEars?: boolean;
    requireTraceability?: boolean;
    runs?: { keep?: number };
    /** Convivencia temporal con la metodología anterior (E1 F2). */
    legacy?: { openspec: 'archive'; until: string };
  };
  skills: { source: string; publish: string[]; selection?: SelectionMode };
  agents: { source: string; publish: string[]; selection?: SelectionMode };
  rules: { source: string; publish: string[]; selection?: SelectionMode };
  catalog?: { version: string; hash: string };
  mcp?: { source: string };
  speckit?: ProjectSpeckit;
  /** Tracker opcional (PD-1): nombres de variables y la ruta del proyecto (no secreta), jamás credenciales. */
  tracker?: { kind: 'gitlab' | 'github'; urlEnv: string; tokenEnv: string; project?: string };
  /** Runner de harnesses (R-092): orden de prioridad y límite de tiempo; por defecto claude, codex, opencode. */
  runner?: { order?: Array<'claude' | 'codex' | 'opencode'>; timeoutMinutes?: number };
  /** Plano de control (hermes-control): aprobadores de Discord, TTL y política de expiración. */
  /** Entrega (R-068, R-069): opt-in; sin el bloque, `apply` no crea ramas ni worktrees. */
  delivery?: { branchPrefix?: string; base?: string };
  control?: { profile?: string; approvers?: string[]; channelId?: string; ttlHours?: number; expire?: 'block' | 'notify'; pollMinutes?: number; pollJob?: string; labels?: { mode?: 'withhold' | 'unprotected' }; dispatch?: DispatchConfig };
  /**
   * Advisor (named-hermes-profiles): nombre del perfil, canal y capacidades declaradas (installation-context-and-advisor-write
   * D7: solo `issue_create` e `issue_note`); los usuarios permitidos viven en el `.env` del perfil.
   */
  advisor?: { profile?: string; channelId?: string; capabilities?: Array<'issue_create' | 'issue_note'> };
  /** Modelo por destino y tier (A3); sin correspondencia, el host hereda el de la sesión. */
  agentModels?: Record<string, Record<string, string>>;
  /** Región reservada en el AGENTS.md raíz y en el de cada área (E2). */
  agentsMd?: boolean;
  /** Memoria de agente (M-26): ignorada por defecto; `versioned` la deja fuera de los ignores. */
  agentMemory?: 'versioned' | 'ignored';
}

export class ManifestError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`manifiesto inválido:\n${errors.map((error) => `  - ${error}`).join('\n')}`);
    this.name = 'ManifestError';
    this.errors = errors;
  }
}

let validateFn: ReturnType<Ajv['compile']> | null = null;

async function validator(): Promise<ReturnType<Ajv['compile']>> {
  if (validateFn) {
    return validateFn;
  }
  const schema = JSON.parse(await fs.readFile(SCHEMA_PATH, 'utf8')) as object;
  const ajv = new Ajv({ allErrors: true });
  validateFn = ajv.compile(schema);
  return validateFn;
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

/**
 * Una skill publicada ausente de `.ai-hub/` es restaurable si el motor puede volver a
 * materializarla: catálogo del motor (`materializeCatalog`/`materializeSkill`) o preset
 * (`materializePreset`). Es la misma vía que usa `materializeSelection`.
 */
async function restorableSkill(id: string, preset: ResolvedPreset): Promise<boolean> {
  return preset.skills.includes(id) || (await exists(path.join(ENGINE_SKILLS_DIR, id)));
}

/**
 * Una regla publicada ausente de `.ai-hub/` es restaurable si el motor puede volver a
 * materializarla: rúbricas universales del motor (`materializeUniversalRules`), reglas del
 * preset (`materializePreset`) o la cadena del preset (`core.md`). Es la misma vía que usa
 * `materializeSelection`.
 */
async function restorableRule(id: string, preset: ResolvedPreset): Promise<boolean> {
  const normalized = normalizeRuleId(id);
  if (preset.rules.some((rule) => normalizeRuleId(rule) === normalized)) {
    return true;
  }
  if (await exists(path.join(ENGINE_RULES_DIR, `${normalized}.md`))) {
    return true;
  }
  return (await findPresetAsset(preset.chain, `rules/${normalized}.md`)) !== null;
}

async function validateCatalogFile(
  file: string,
  errors: string[],
): Promise<Record<string, unknown> | null> {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  if (text === null) {
    errors.push(`no se puede leer ${file}`);
    return null;
  }
  try {
    const { data } = splitFrontmatter(text, file);
    frontmatterString(data, 'name', file);
    frontmatterString(data, 'description', file);
    return data;
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return null;
  }
}

export async function readManifestFile(root: string): Promise<unknown> {
  const file = path.join(root, MANIFEST_FILE);
  const raw = await fs.readFile(file, 'utf8').catch(() => {
    throw new ManifestError([`no se encuentra ${MANIFEST_FILE} en ${root}`]);
  });
  try {
    return parse(raw) as unknown;
  } catch (error) {
    throw new ManifestError([`${MANIFEST_FILE} no es YAML válido: ${(error as Error).message}`]);
  }
}

export interface LoadedManifest {
  manifest: ProjectManifest;
  engine: EngineManifest;
  preset: ResolvedPreset;
}

export async function loadManifest(root: string): Promise<ProjectManifest> {
  return (await loadManifestContext(root)).manifest;
}

/**
 * Modos de validación de activos de `.ai-hub/`. El default `'strict'` exige que toda fuente
 * publicada exista (comportamiento histórico de doctor/list/sync/add/context). El modo
 * `'tolerant'` —sólo lo piden install/repair para autorreparar— tolera una fuente ausente
 * únicamente si el motor puede restaurarla del catálogo; un id ausente de `.ai-hub/` y del
 * catálogo produce el mismo `ManifestError` en ambos modos, y el frontmatter de las fuentes
 * presentes se valida siempre.
 */
export interface ManifestValidationOptions {
  assets?: 'strict' | 'tolerant';
}

export async function loadManifestContext(
  root: string,
  options: ManifestValidationOptions = {},
): Promise<LoadedManifest> {
  return validateManifestData(await readManifestFile(root), root, options);
}

/** `tracker.project` con su regla (D2), o null si no hay proyecto que validar. */
function trackerProjectError(data: unknown): string | null {
  const tracker = typeof data === 'object' && data !== null ? (data as { tracker?: unknown }).tracker : undefined;
  if (typeof tracker !== 'object' || tracker === null) {
    return null;
  }
  const { kind, project } = tracker as { kind?: unknown; project?: unknown };
  if ((kind !== 'gitlab' && kind !== 'github') || typeof project !== 'string') {
    return null;
  }
  const result = validateProject(kind, project);
  return result.ok ? null : `tracker.project: ${result.rule} (${PROJECT_RULE_MESSAGES[result.rule]})`;
}

/** Capacidades que el manifiesto puede declarar; `repo_read` y `execution_request` se rechazan por nombre. */
const DECLARABLE_ADVISOR_CAPABILITIES = ['issue_create', 'issue_note'];
const ISOLATION_ONLY_CAPABILITIES = ['repo_read', 'execution_request'];

function advisorCapabilitiesError(data: unknown): string | null {
  const advisor = typeof data === 'object' && data !== null ? (data as { advisor?: unknown }).advisor : undefined;
  const list = typeof advisor === 'object' && advisor !== null ? (advisor as { capabilities?: unknown }).capabilities : undefined;
  if (list === undefined) {
    return null;
  }
  if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
    return 'advisor.capabilities: debe ser una lista de nombres (issue_create, issue_note)';
  }
  for (const item of list as string[]) {
    if (ISOLATION_ONLY_CAPABILITIES.includes(item)) {
      return `advisor.capabilities: ${item} no se puede declarar: sigue desactivada hasta la verificación de aislamiento (2.3/2.8); solo issue_create e issue_note`;
    }
    if (!DECLARABLE_ADVISOR_CAPABILITIES.includes(item)) {
      return `advisor.capabilities: ${item} no es una capacidad del advisor; solo issue_create e issue_note`;
    }
  }
  if (new Set(list).size !== list.length) {
    return 'advisor.capabilities: hay valores repetidos';
  }
  return null;
}

export async function validateManifestData(
  data: unknown,
  root: string = process.cwd(),
  options: ManifestValidationOptions = {},
): Promise<LoadedManifest> {
  if (typeof data === 'object' && data !== null && 'speckit' in data) {
    // Los campos del motor se explican antes del schema, que solo diría "additional property".
    const record = data as { speckit: unknown; targets?: unknown };
    const targets = Array.isArray(record.targets)
      ? record.targets.filter((item): item is string => typeof item === 'string')
      : [];
    const block = record.speckit;
    const speckitErrors = validateProjectSpeckit(block, targets, await loadEngine());
    if (speckitErrors.length > 0) {
      throw new ManifestError(speckitErrors);
    }
  }
  // tracker-project-path D2: las reglas por tipo de tracker se explican antes del schema, que solo diría "must match pattern".
  const projectError = trackerProjectError(data);
  if (projectError !== null) {
    throw new ManifestError([projectError]);
  }
  // installation-context-and-advisor-write D7: las capacidades no declarables se nombran antes del schema.
  const capabilityError = advisorCapabilitiesError(data);
  if (capabilityError !== null) {
    throw new ManifestError([capabilityError]);
  }
  const validate = await validator();
  if (!validate(data)) {
    throw new ManifestError(
      (validate.errors ?? []).map((error) => {
        const params = error.params as Record<string, unknown>;
        const property =
          typeof params.additionalProperty === 'string' ? ` "${params.additionalProperty}"` : '';
        return `${error.instancePath || '(root)'}${property} ${error.message ?? 'inválido'}`;
      }),
    );
  }
  const manifest = data as ProjectManifest;
  const engine = await loadEngine();
  let preset: ResolvedPreset;
  try {
    preset = await resolvePreset(manifest.preset.id);
  } catch (error) {
    throw new ManifestError([(error as Error).message]);
  }
  if (preset.version !== manifest.preset.version) {
    throw new ManifestError([
      `preset.version ${manifest.preset.version} no coincide con la versión ${preset.version} de "${preset.id}"`,
    ]);
  }
  const errors: string[] = [];
  errors.push(...validateAreas(manifest.paths.areas, 'manifest.yaml'));
  // named-hermes-profiles (host-profiles › A profile name is validated): reglas que JSON Schema no expresa.
  if (manifest.control?.profile !== undefined || manifest.advisor?.profile !== undefined) {
    const names = profiles(manifest);
    for (const [field, name, other] of [
      ['control.profile', names.control, undefined],
      ['advisor.profile', names.advisor, names.control],
    ] as const) {
      const problem = profileNameProblem(name, other);
      if (problem !== null) {
        errors.push(`${field}: ${problem}`);
      }
    }
  }
  // issue-driven-orchestration D1: lo que el schema no expresa del bloque de despacho.
  const dispatch = manifest.control?.dispatch;
  if (dispatch?.since !== undefined && Number.isNaN(Date.parse(dispatch.since))) {
    errors.push(`control.dispatch.since "${dispatch.since}" no es una fecha válida (ISO 8601 en UTC)`);
  }
  if (dispatch?.maxRounds !== undefined && dispatch.maxRounds > engine.loop.converge.max_rounds) {
    errors.push(
      `control.dispatch.maxRounds ${dispatch.maxRounds} supera el límite del motor (loop.converge.max_rounds = ${engine.loop.converge.max_rounds}); el proyecto solo puede bajarlo`,
    );
  }
  if (dispatch?.enabled === true && dispatch.since === undefined) {
    errors.push('control.dispatch.since es obligatorio con enabled: true (ai-hub control dispatch --enable lo registra)');
  }
  const wip = manifest.policy.wip;
  if (wip !== undefined && wip > engine.policy_limits.wip) {
    errors.push(`policy.wip ${wip} supera el límite del motor (policy_limits.wip = ${engine.policy_limits.wip}); el proyecto solo puede bajarlo`);
  }
  const maxRounds = manifest.policy.maxRounds;
  if (maxRounds !== undefined && maxRounds > engine.loop.converge.max_rounds) {
    errors.push(
      `policy.maxRounds ${maxRounds} supera el límite del motor (loop.converge.max_rounds = ${engine.loop.converge.max_rounds}); el proyecto solo puede bajarlo`,
    );
  }
  for (const target of manifest.targets) {
    if (!engine.targets.includes(target)) {
      errors.push(`targets "${target}" no existe en el motor`);
    }
  }
  const tolerantAssets = options.assets === 'tolerant';
  const skillFiles = new Set<string>();
  for (const skill of manifest.skills.publish) {
    const file = path.join(root, manifest.skills.source, skill, 'SKILL.md');
    skillFiles.add(file);
    if (!(await exists(file))) {
      if (!tolerantAssets || !(await restorableSkill(skill, preset))) {
        errors.push(`skills.publish "${skill}" no existe en ${manifest.skills.source}`);
      }
    }
  }
  for (const file of skillFiles) {
    if (await exists(file)) {
      await validateCatalogFile(file, errors);
    }
  }
  const roleIds = new Set(engine.roles.map((role) => role.id));
  for (const agent of manifest.agents.publish) {
    const projectFile = path.join(root, manifest.agents.source, `${agent}.md`);
    const engineFile = path.join(ENGINE_AGENTS, `${agent}.md`);
    const file = (await exists(projectFile))
      ? projectFile
      : (await exists(engineFile))
        ? engineFile
        : null;
    if (file === null) {
      errors.push(`agents.publish "${agent}" no existe en ${manifest.agents.source} ni en el motor`);
      continue;
    }
    const frontmatter = await validateCatalogFile(file, errors);
    if (frontmatter !== null) {
      errors.push(...validateAgentHeader(frontmatter, `agents.publish "${agent}"`));
    }
    if (frontmatter !== null && 'role' in frontmatter) {
      const role = frontmatter.role;
      if (typeof role !== 'string' || !roleIds.has(role)) {
        errors.push(
          `agents.publish "${agent}" declara el rol desconocido "${String(role)}"`,
        );
      }
    }
  }
  for (const rule of manifest.rules.publish) {
    const file = path.join(root, manifest.rules.source, `${rule}.md`);
    if (!(await exists(file))) {
      if (!tolerantAssets || !(await restorableRule(rule, preset))) {
        errors.push(`rules.publish "${rule}" no existe en ${manifest.rules.source}`);
      }
    }
  }
  if (manifest.mcp && !(await exists(path.join(root, manifest.mcp.source)))) {
    const projectMcp = path.join(root, '.ai-hub', path.basename(manifest.mcp.source));
    if (!(await exists(projectMcp))) {
      errors.push(`mcp.source "${manifest.mcp.source}" no existe`);
    }
  }
  if (errors.length > 0) {
    throw new ManifestError(errors);
  }
  return { manifest, engine, preset };
}

export function inventoryPath(root: string): string {
  // En el checkout del motor el inventario vive en core/ porque ese es el paquete que se publica.
  // En un proyecto consumidor pertenece a .ai-hub/, junto al arnes instalado.
  const engineMarker = path.join(root, 'core', 'src', 'paths.ts');
  return existsSync(engineMarker)
    ? path.join(root, INVENTORY_RELATIVE)
    : path.join(root, '.ai-hub', 'manifest.json');
}

export interface ManifestInventory {
  version: 2;
  generatedBy: string;
  project: { id: string; name: string };
  preset: { id: string; version: number };
  engine: { roles: number; commands: number; labels: number };
  roles: string[];
  commands: Array<{ id: string; lane: string; role: string; speckit: string }>;
  labels: string[];
  targets: string[];
  selection?: { skills: SelectionMode; agents: SelectionMode; rules: SelectionMode };
  catalog?: { version: string; hash: string } | null;
  agents: string[];
  skills: string[];
  rules: string[];
  counts: {
    roles: number;
    commands: number;
    labels: number;
    targets: number;
    agents: number;
    skills: number;
    rules: number;
  };
}

export function buildInventory(manifest: ProjectManifest, engine: EngineManifest): ManifestInventory {
  const roles = engine.roles.map((role) => role.id).sort();
  const commands = [...engine.commands]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((command) => ({ id: command.id, lane: command.lane, role: command.role, speckit: command.speckit }));
  const labels = [...engine.labels].sort();
  const skills = [...new Set(manifest.skills.publish)].sort();
  const agents = [...manifest.agents.publish].sort();
  const rules = [...manifest.rules.publish].sort();
  return {
    version: 2,
    generatedBy: PACKAGE_NAME,
    project: manifest.project,
    preset: { id: manifest.preset.id, version: manifest.preset.version },
    engine: { roles: engine.roles.length, commands: engine.commands.length, labels: engine.labels.length },
    roles,
    commands,
    labels,
    targets: [...manifest.targets].sort(),
    ...(manifest.skills.selection !== undefined ||
    manifest.agents.selection !== undefined ||
    manifest.rules.selection !== undefined
      ? {
          selection: {
            skills: manifest.skills.selection ?? 'preset',
            agents: manifest.agents.selection ?? 'preset',
            rules: manifest.rules.selection ?? 'preset',
          },
        }
      : {}),
    ...(manifest.catalog !== undefined ? { catalog: manifest.catalog } : {}),
    agents,
    skills,
    rules,
    counts: {
      roles: roles.length,
      commands: commands.length,
      labels: labels.length,
      targets: manifest.targets.length,
      agents: agents.length,
      skills: skills.length,
      rules: rules.length,
    },
  };
}

export function serializeInventory(inventory: ManifestInventory): string {
  return `${JSON.stringify(inventory, null, 2)}\n`;
}

export async function writeInventory(root: string): Promise<ManifestInventory> {
  const { manifest, engine } = await loadManifestContext(root);
  const inventory = buildInventory(manifest, engine);
  const file = inventoryPath(root);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await replaceOwned({ root, file, module: 'manifest/manifest.ts', content: serializeInventory(inventory) });
  return inventory;
}

export async function checkInventory(
  root: string,
): Promise<{ ok: boolean; expected: string; actual: string | null }> {
  const { manifest, engine } = await loadManifestContext(root);
  const expected = serializeInventory(buildInventory(manifest, engine));
  const actual = await fs.readFile(inventoryPath(root), 'utf8').catch(() => null);
  return { ok: actual === expected, expected, actual };
}
