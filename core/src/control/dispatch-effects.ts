/**
 * Efectos de las peticiones despachadas (issue-driven-orchestration D6). Vocabulario cerrado, tabla normativa de
 * efectos exactos por plantilla (las plantillas, las peticiones, los hashes y la comprobación posterior usan el mismo
 * conjunto) y la comprobación de rutas confirmadas contra `write:` y `deny:`. Las concesiones manuales conservan sus
 * efectos libres: este módulo solo se aplica a las peticiones del despacho. Puro.
 */

export const DISPATCH_TEMPLATES = [
  'triage-authoring.md',
  'feature-authoring.md',
  'bug-assess.md',
  'constitution-authoring.md',
  'assessment.md',
  'bug-fix.md',
  'feature-implementation.md',
] as const;
export type DispatchTemplate = (typeof DISPATCH_TEMPLATES)[number];

/** Etapa de ejecución de cada plantilla: la que nombra la petición. */
export const TEMPLATE_STAGE: Record<DispatchTemplate, 'authoring' | 'bug-fix' | 'implementation'> = {
  'triage-authoring.md': 'authoring',
  'feature-authoring.md': 'authoring',
  'bug-assess.md': 'authoring',
  'constitution-authoring.md': 'authoring',
  'assessment.md': 'authoring',
  'bug-fix.md': 'bug-fix',
  'feature-implementation.md': 'implementation',
};

const BASE = ['read:workspace', 'git:commit'];

/** D6: efectos exactos por plantilla (fuente normativa). */
export const TEMPLATE_EFFECTS: Record<DispatchTemplate, readonly string[]> = {
  'triage-authoring.md': [...BASE, 'write:specs/**', 'write:.specify/**', 'write:.ai-hub/work/**'],
  'feature-authoring.md': [...BASE, 'write:specs/**', 'write:.ai-hub/work/**'],
  'bug-assess.md': [...BASE, 'write:.specify/bugs/**', 'write:.ai-hub/work/**'],
  'constitution-authoring.md': [...BASE, 'write:.specify/memory/constitution.md', 'write:.ai-hub/work/**'],
  'assessment.md': [...BASE, 'write:.specify/assessments/**', 'write:.ai-hub/work/**'],
  'bug-fix.md': [...BASE, 'write:workspace', 'deny:specs/**', 'deny:.specify/memory/**', 'deny:.specify/assessments/**'],
  'feature-implementation.md': [...BASE, 'write:workspace', 'deny:specs/*/spec.md', 'deny:specs/*/plan.md', 'deny:.specify/memory/**'],
};

/** Plantilla de autoría por pista declarada con `ai-hub:track=<pista>` (D3, D8). */
export const TRACK_AUTHORING: Record<'feature' | 'bug' | 'constitution' | 'assessment', DispatchTemplate> = {
  feature: 'feature-authoring.md',
  bug: 'bug-assess.md',
  constitution: 'constitution-authoring.md',
  assessment: 'assessment.md',
};

export const TRIAGE_TEMPLATE: DispatchTemplate = 'triage-authoring.md';

/** Glob relativo del vocabulario: segmentos sin `..`, sin raíz absoluta ni separadores de Windows. */
const GLOB = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9_.*/-]+$/;

/** `effects_invalid`: el primer efecto fuera del vocabulario cerrado, o `null` si todos son válidos. */
export function invalidEffect(effects: readonly string[]): string | null {
  for (const effect of effects) {
    if (effect === 'read:workspace' || effect === 'write:workspace' || effect === 'git:commit') {
      continue;
    }
    const match = /^(write|deny):(.+)$/.exec(effect);
    if (match === null || !GLOB.test(match[2])) {
      return effect;
    }
  }
  return null;
}

/** `**` casa con cualquier tramo (también vacío o con `/`); `*` con cualquier texto sin `/`. */
export function globMatch(glob: string, file: string): boolean {
  let pattern = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') {
      const slash = glob[index + 2] === '/';
      pattern += slash ? '(?:.*/)?' : '.*';
      index += slash ? 2 : 1;
    } else if (char === '*') {
      pattern += '[^/]*';
    } else {
      pattern += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`).test(file);
}

/**
 * D9: rutas confirmadas que ningún `write:` permite o que un `deny:` prohíbe (`scope_violation`). `write:workspace`
 * permite todo el espacio salvo los `deny:`.
 */
export function scopeViolations(paths: readonly string[], effects: readonly string[]): string[] {
  const writes = effects.filter((effect) => effect.startsWith('write:')).map((effect) => effect.slice('write:'.length));
  const denies = effects.filter((effect) => effect.startsWith('deny:')).map((effect) => effect.slice('deny:'.length));
  return paths.filter((file) => {
    if (denies.some((glob) => globMatch(glob, file))) {
      return true;
    }
    return !writes.some((glob) => glob === 'workspace' || globMatch(glob, file));
  });
}
