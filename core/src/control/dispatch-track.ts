import type { Track } from './dispatch-registry.js';

/**
 * Validación determinista de la pista tras el cierre de una autoría (issue-driven-orchestration D3). Acepta la pista
 * solo si la declaración (marcador o `track:` de `triage.md`) y las rutas confirmadas coinciden, con el artefacto
 * obligatorio de la pista y un único slug. No se adivina: ni por palabras clave ni por el agente sin plantilla. Puro.
 */

export type TrackRefusal = 'track_undeclared' | 'track_ambiguous' | 'track_mismatch' | 'feature_ambiguous' | 'slug_ambiguous' | 'slug_preexisting' | 'artifact_missing';

/** Artefacto obligatorio de cada pista con slug (D3): sin él, `artifact_missing`. */
export const REQUIRED_ARTIFACTS: Record<'feature' | 'bug' | 'assessment', readonly string[]> = {
  feature: ['spec.md', 'plan.md', 'tasks.md'],
  bug: ['assessment.md'],
  assessment: ['decision.md'],
};

const TRACK_BASE: Record<'feature' | 'bug' | 'assessment', string> = { feature: 'specs', bug: '.specify/bugs', assessment: '.specify/assessments' };

export type TrackVerdict =
  | { ok: true; track: Track; subject: string | null }
  | { ok: false; reason: TrackRefusal; detail: string };

/** Carpeta de una feature de Spec Kit: `NNN-slug` (tres dígitos y un slug en minúsculas). */
export const FEATURE_SLUG = /^[0-9]{3}-[a-z0-9][a-z0-9-]*$/;

export const TRACK_MARKER = /ai-hub:track=(feature|bug|constitution|assessment)\b/;

/** Pista declarada por el marcador del cuerpo de la issue, o `null`. */
export function markerTrack(body: string): Track | null {
  return (TRACK_MARKER.exec(body)?.[1] as Track | undefined) ?? null;
}

/** Pista de la línea `track:` de `triage.md`, o `null`. */
export function triageTrack(text: string | null): Track | null {
  if (text === null) {
    return null;
  }
  const match = /^\s*track:\s*(feature|bug|constitution|assessment)\s*$/im.exec(text);
  return (match?.[1] as Track | undefined) ?? null;
}

export function triagePath(iid: number): string {
  return `.ai-hub/work/issue-${iid}/triage.md`;
}

function trackOf(file: string): { track: Track; slug: string | null } | null {
  let match = /^specs\/([^/]+)\//.exec(file);
  if (match) {
    return { track: 'feature', slug: match[1] };
  }
  match = /^\.specify\/bugs\/([^/]+)\//.exec(file);
  if (match) {
    return { track: 'bug', slug: match[1] };
  }
  if (file === '.specify/memory/constitution.md') {
    return { track: 'constitution', slug: null };
  }
  match = /^\.specify\/assessments\/([^/]+)\//.exec(file);
  if (match) {
    return { track: 'assessment', slug: match[1] };
  }
  return null;
}

/**
 * @param declared pista del marcador, si la issue lo tiene
 * @param triage contenido de `triage.md` en la rama (o `null`)
 * @param paths rutas confirmadas por el run (base..cabeza)
 * @param tree rutas presentes en la rama tras el run (para el artefacto obligatorio)
 * @param baseTree rutas de la base de la asociación: un slug que ya existía ahí no es nuevo y se rechaza
 *   (`slug_preexisting`), aunque el run solo cambie uno de sus archivos
 */
export function validateTrack(input: { declared: Track | null; triage: string | null; paths: readonly string[]; tree: readonly string[]; baseTree?: readonly string[] }): TrackVerdict {
  const declared = input.declared ?? triageTrack(input.triage);
  if (declared === null) {
    return { ok: false, reason: 'track_undeclared', detail: 'ni marcador ai-hub:track= ni track: en triage.md' };
  }
  const owned = input.paths.map((file) => ({ file, owner: trackOf(file) })).filter((item) => item.owner !== null);
  const tracks = [...new Set(owned.map((item) => item.owner?.track))];
  if (tracks.length > 1) {
    const sample = tracks.map((track) => owned.find((item) => item.owner?.track === track)?.file).join(', ');
    return { ok: false, reason: 'track_ambiguous', detail: `rutas de dos pistas: ${sample}` };
  }
  if (tracks.length === 1 && tracks[0] !== declared) {
    return { ok: false, reason: 'track_mismatch', detail: `declarada ${declared}, rutas de ${tracks[0]}` };
  }
  const slugs = [...new Set(owned.map((item) => item.owner?.slug).filter((slug): slug is string => slug !== null && slug !== undefined))];
  if (declared === 'feature' || declared === 'bug' || declared === 'assessment') {
    const base = TRACK_BASE[declared];
    if (slugs.length > 1) {
      return declared === 'feature'
        ? { ok: false, reason: 'feature_ambiguous', detail: `${slugs.length} features: ${slugs.join(', ')}` }
        : { ok: false, reason: 'slug_ambiguous', detail: `${slugs.length} slugs: ${slugs.join(', ')}` };
    }
    if (slugs.length === 0) {
      return declared === 'feature'
        ? { ok: false, reason: 'feature_ambiguous', detail: 'ninguna specs/<NNN-slug>/ confirmada' }
        : { ok: false, reason: 'artifact_missing', detail: `ningún ${base}/<slug>/ confirmado` };
    }
    const slug = slugs[0];
    if (declared === 'feature' && !FEATURE_SLUG.test(slug)) {
      return { ok: false, reason: 'feature_ambiguous', detail: `specs/${slug} no tiene la forma NNN-slug` };
    }
    if ((input.baseTree ?? []).some((file) => file.startsWith(`${base}/${slug}/`))) {
      return { ok: false, reason: 'slug_preexisting', detail: `${base}/${slug} ya existía en la base de la issue; la ronda tiene que crear uno nuevo` };
    }
    const missing = REQUIRED_ARTIFACTS[declared].filter((file) => !input.tree.includes(`${base}/${slug}/${file}`));
    return missing.length > 0
      ? { ok: false, reason: 'artifact_missing', detail: `${base}/${slug} sin ${missing.join(', ')}` }
      : { ok: true, track: declared, subject: slug };
  }
  if (!input.paths.includes('.specify/memory/constitution.md')) {
    return { ok: false, reason: 'artifact_missing', detail: 'sin .specify/memory/constitution.md' };
  }
  return { ok: true, track: 'constitution', subject: null };
}
