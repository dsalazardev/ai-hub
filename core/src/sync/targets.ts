import type { AgentFormat } from '../agents/header.js';

/** Destinos por defecto de `init` y del asistente (los cinco históricos). */
export const TOOL_IDS = ['claude', 'opencode', 'pi', 'cursor', 'copilot'] as const;
/** Todos los destinos que el motor sabe proyectar; `codex` es opt-in (R-089): se declara en `targets`. */
export const ALL_TOOL_IDS = [...TOOL_IDS, 'codex'] as const;
/**
 * Destinos que ofrece el menú de `init` (advisor-shared-token-and-codex-init D7, vía a): los cinco por defecto más
 * `codex`, que aparece siempre desmarcado y con sus límites. `TOOL_IDS` sigue siendo la lista por defecto.
 */
export const SELECTABLE_TOOL_IDS: readonly ToolId[] = [...TOOL_IDS, 'codex'];
/** Límites de Codex que se nombran donde se ofrece (menú, `doctor`, pre-prompt). */
export const CODEX_LIMITS = 'sin hooks ni Spec Kit; instrucciones en AGENTS.md';

export type ToolId = (typeof ALL_TOOL_IDS)[number];

export type SkillShape = 'dir' | 'file';
export type RuleShape = 'md' | 'mdc' | 'instructions';
export type HookKind = 'markdown' | 'cursor-mdc' | 'copilot-instructions';
/**
 * Hooks ejecutables del host (G-01): `settings-json` mezcla entradas gestionadas en el JSON de
 * ajustes del usuario (nunca lo sobrescribe); `plugin` genera un archivo propio; `none` = el host
 * no admite hooks y queda la regla en prosa (doctor lo declara).
 */
export type HookFormat = 'settings-json' | 'plugin' | 'none';

/**
 * Integración de Spec Kit que sirve a un destino. `commandsDir` es donde Spec Kit escribe
 * sus comandos y delimita el espacio de nombres reservado `speckit-*` / `speckit.*`.
 * `skill-dir` escribe `<dir>/speckit-plan/SKILL.md`; `command-file` escribe `<dir>/speckit.plan.md`.
 */
export interface SpeckitTarget {
  integration: string;
  separator: '-' | '.';
  commandsDir: string;
  layout: 'skill-dir' | 'command-file';
}

export interface ToolTargets {
  skills: string;
  agents: string | null;
  /** `null`: el destino lee las instrucciones de la región gestionada del `AGENTS.md` raíz (Codex). */
  rules: string | null;
  /** Regla en prosa del preflight; `null` si el destino no la recibe como archivo propio. */
  hook: string | null;
  skillShape: SkillShape;
  ruleShape: RuleShape;
  hookKind: HookKind;
  hookFormat: HookFormat;
  /** Archivo del hook ejecutable; `null` con `hookFormat: none`. */
  hookPath: string | null;
  /** Cabecera de agentes del host (A3); `null`: el destino no recibe agentes. */
  agentFormat: AgentFormat | null;
  /** `null`: el destino no recibe Spec Kit (Copilot). */
  speckit: SpeckitTarget | null;
}

/**
 * Declarative destination table. Adding a tool means adding one row and one id
 * in engine.yaml `targets`; renderers never branch on a tool name.
 */
export const TARGETS: Record<ToolId, ToolTargets> = {
  claude: {
    skills: '.claude/skills',
    agents: '.claude/agents',
    rules: '.claude/rules',
    hook: '.claude/rules/preflight.md',
    skillShape: 'dir',
    ruleShape: 'md',
    hookKind: 'markdown',
    hookFormat: 'settings-json',
    hookPath: '.claude/settings.json',
    agentFormat: {
      path: '.claude/agents',
      extension: '.md',
      style: 'tool-list',
      names: { read: ['Read'], search: ['Grep', 'Glob'], edit: ['Edit', 'Write'], shell: ['Bash'], web: ['WebFetch', 'WebSearch'], delegate: ['Task'] },
      turnsKey: 'maxTurns',
      includeName: true,
      fixed: {},
      passthrough: ['color', 'memory'],
    },
    speckit: { integration: 'claude', separator: '-', commandsDir: '.claude/skills', layout: 'skill-dir' },
  },
  opencode: {
    skills: '.opencode/skills',
    agents: '.opencode/agents',
    rules: '.opencode/rules',
    hook: '.opencode/rules/preflight.md',
    skillShape: 'dir',
    ruleShape: 'md',
    hookKind: 'markdown',
    hookFormat: 'plugin',
    hookPath: '.opencode/plugins/ai-hub.js',
    agentFormat: {
      path: '.opencode/agents',
      extension: '.md',
      style: 'deny-permissions',
      names: { read: ['read'], search: ['glob', 'grep'], edit: ['edit'], shell: ['shell'], web: ['webfetch', 'websearch'], delegate: ['subagent'] },
      turnsKey: 'steps',
      includeName: false,
      fixed: { mode: 'subagent' },
      passthrough: [],
    },
    speckit: { integration: 'opencode', separator: '.', commandsDir: '.opencode/commands', layout: 'command-file' },
  },
  pi: {
    skills: '.pi/skills',
    // El núcleo de Pi no tiene subagentes (A3): sin destino de agentes; doctor lo declara.
    agents: null,
    rules: '.pi/prompts',
    hook: '.pi/prompts/preflight.md',
    skillShape: 'dir',
    ruleShape: 'md',
    hookKind: 'markdown',
    hookFormat: 'none',
    hookPath: null,
    agentFormat: null,
    speckit: { integration: 'pi', separator: '.', commandsDir: '.pi/prompts', layout: 'command-file' },
  },
  cursor: {
    skills: '.cursor/rules',
    agents: '.cursor/agents',
    rules: '.cursor/rules',
    hook: '.cursor/rules/preflight.mdc',
    skillShape: 'file',
    ruleShape: 'mdc',
    hookKind: 'cursor-mdc',
    hookFormat: 'none',
    hookPath: null,
    agentFormat: {
      path: '.cursor/agents',
      extension: '.md',
      style: 'readonly',
      names: { read: [], search: [], edit: [], shell: [], web: [], delegate: [] },
      turnsKey: null,
      includeName: true,
      fixed: {},
      passthrough: [],
    },
    speckit: { integration: 'cursor-agent', separator: '-', commandsDir: '.cursor/skills', layout: 'skill-dir' },
  },
  copilot: {
    skills: '.github/skills',
    agents: '.github/agents',
    rules: '.github/instructions',
    hook: '.github/instructions/preflight.instructions.md',
    skillShape: 'dir',
    ruleShape: 'instructions',
    hookKind: 'copilot-instructions',
    hookFormat: 'none',
    hookPath: null,
    agentFormat: {
      path: '.github/agents',
      extension: '.agent.md',
      style: 'tool-list',
      names: { read: ['read'], search: ['search'], edit: ['edit'], shell: ['execute'], web: ['web'], delegate: ['agent'] },
      turnsKey: null,
      includeName: true,
      fixed: {},
      passthrough: [],
    },
    speckit: null,
  },
  // Codex (R-089, 1.8): skills en `.agents/skills`, agentes TOML en `.codex/agents`, instrucciones en la región
  // gestionada del AGENTS.md raíz. Hooks solo con formato verificado para la versión (4.81): hoy ninguno.
  // Sin integración de Spec Kit declarada (no verificada): sus comandos se ejecutan en otro destino o por la CLI.
  codex: {
    skills: '.agents/skills',
    agents: '.codex/agents',
    rules: null,
    hook: null,
    skillShape: 'dir',
    ruleShape: 'md',
    hookKind: 'markdown',
    hookFormat: 'none',
    hookPath: null,
    agentFormat: {
      path: '.codex/agents',
      extension: '.toml',
      style: 'unenforced',
      names: { read: [], search: [], edit: [], shell: [], web: [], delegate: [] },
      turnsKey: null,
      includeName: true,
      fixed: {},
      passthrough: [],
    },
    speckit: null,
  },
};

export function isToolId(value: string): value is ToolId {
  return (ALL_TOOL_IDS as readonly string[]).includes(value);
}

/**
 * Presencia e instrucciones por destino (design D7). El probe sólo pregunta por el
 * binario (`<probeCommand> --version` vía ctx.exec); el login JAMÁS se verifica ni
 * se lee auth: el hint se imprime y las credenciales viven en las herramientas.
 */
export interface ToolHints {
  probeCommand: string;
  installHint: string;
  loginHint: string;
}

export const TOOL_HINTS: Record<ToolId, ToolHints> = {
  claude: {
    probeCommand: 'claude',
    installHint: 'npm install -g @anthropic-ai/claude-code',
    loginHint: 'arranca claude y sigue el login',
  },
  opencode: {
    probeCommand: 'opencode',
    installHint: 'npm install -g opencode-ai',
    loginHint: 'opencode auth login',
  },
  pi: {
    probeCommand: 'pi',
    installHint: 'instala el agente Pi siguiendo la documentación de tu distribución',
    loginHint: 'haz login en tu agente Pi como indique su documentación',
  },
  cursor: {
    probeCommand: 'cursor-agent',
    installHint: 'instala Cursor CLI (cursor-agent) siguiendo la documentación de Cursor',
    loginHint: 'cursor-agent login (usa la sesión de tu instalación de Cursor)',
  },
  copilot: {
    probeCommand: 'gh',
    installHint: 'instala GitHub CLI y luego gh extension install github/gh-copilot',
    loginHint: 'gh auth login',
  },
  codex: {
    probeCommand: 'codex',
    installHint: 'instala Codex CLI siguiendo la documentación de OpenAI',
    loginHint: 'codex login (codex login status comprueba la sesión sin mostrar secretos)',
  },
};

export function assertToolIds(values: string[]): ToolId[] {
  const invalid = values.filter((value) => !isToolId(value));
  if (invalid.length > 0) {
    throw new Error(`destinos desconocidos: ${invalid.join(', ')}. Válidos: ${ALL_TOOL_IDS.join(', ')}`);
  }
  return values as ToolId[];
}

export function agentTargets(tools: ToolId[]): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const tool of tools) {
    const target = TARGETS[tool].agents;
    if (target !== null) {
      entries.push([tool, target]);
    }
  }
  return Object.fromEntries(entries);
}

export function ruleTargets(tools: ToolId[]): Record<string, string> {
  return Object.fromEntries(tools.flatMap((tool) => (TARGETS[tool].rules === null ? [] : [[tool, TARGETS[tool].rules as string]])));
}

export function skillTargets(tools: ToolId[]): string[] {
  return [...new Set(tools.map((tool) => TARGETS[tool].skills))];
}

/**
 * Formatos de hooks de Codex verificados por rango de versión (R-089, 4.81). Solo se proyectan hooks cuando su
 * formato se verificó con el ejecutable real en un rango soportado (evidencia citada). Hoy no hay ninguno: Codex
 * no está instalado en el taller y el experimento (2.6) no está autorizado, así que no se escribe ningún hook y
 * `doctor` declara que Codex no tiene hooks.
 */
export interface CodexHookFormat {
  range: string;
  evidence: string;
  path: string;
  render: (command: string) => string;
}

export const CODEX_HOOK_FORMATS: readonly CodexHookFormat[] = [];
