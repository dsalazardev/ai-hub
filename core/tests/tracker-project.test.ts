import { describe, expect, it } from 'vitest';
import {
  GitlabTracker,
  GithubTracker,
  projectProblem,
  projectSegment,
  resolveProject,
  TRACKER_DESCRIPTORS,
  validateProject,
  type ProjectRule,
} from '../src/control/tracker.js';

/** tracker-project-path 1.2: validación del proyecto (D2) y resolvedor único (D1). */

const GITLAB = TRACKER_DESCRIPTORS.gitlab;
const GITHUB = TRACKER_DESCRIPTORS.github;

function rule(kind: 'gitlab' | 'github', input: string): ProjectRule | null {
  const result = validateProject(kind, input);
  return result.ok ? null : result.rule;
}

function gitlabManifest(project?: string) {
  return { tracker: { kind: 'gitlab' as const, urlEnv: 'GITLAB_URL', tokenEnv: 'GITLAB_TOKEN', ...(project ? { project } : {}) } };
}

describe('validateProject: GitLab (reglas citadas de docs.gitlab.com)', () => {
  it('acepta subgrupos y guarda la forma cruda', () => {
    expect(validateProject('gitlab', 'grupo/sub.grupo/proyecto_v2')).toEqual({ ok: true, raw: 'grupo/sub.grupo/proyecto_v2', id: false });
  });

  it('decodifica %2F y guarda la ruta cruda', () => {
    expect(validateProject('gitlab', ' grupo%2Fproyecto ')).toEqual({ ok: true, raw: 'grupo/proyecto', id: false });
  });

  it('decodifica cualquier %XX: %20 se vuelve espacio y lo rechaza la regla de caracteres', () => {
    expect(rule('gitlab', 'grupo%20x/proyecto')).toBe('segment_characters');
  });

  it('rechaza un escape mal formado', () => {
    expect(rule('gitlab', 'grupo%2/proyecto')).toBe('bad_escape');
    expect(rule('gitlab', 'grupo%ZZ/proyecto')).toBe('bad_escape');
  });

  it('acepta un id numérico como vía de escape', () => {
    expect(validateProject('gitlab', '4512')).toEqual({ ok: true, raw: '4512', id: true });
  });

  it.each<[string, ProjectRule]>([
    ['https://gitlab.example.com/grupo/proyecto', 'scheme_or_host'],
    ['/grupo/proyecto', 'leading_or_trailing_slash'],
    ['grupo/proyecto/', 'leading_or_trailing_slash'],
    ['grupo/proyecto.git', 'git_or_atom_suffix'],
    ['grupo/proyecto.atom', 'git_or_atom_suffix'],
    ['grupo//proyecto', 'empty_segment'],
    ['-grupo/proyecto', 'segment_characters'],
    ['grupo/pro--yecto', 'segment_characters'],
    ['grupo/proyecto_', 'segment_characters'],
    ['proyecto', 'single_segment'],
  ])('rechaza %s con la regla %s', (input, expected) => {
    expect(rule('gitlab', input)).toBe(expected);
  });
});

describe('validateProject: GitHub (permisivo: reglas no verificadas)', () => {
  it('acepta owner/repo', () => {
    expect(validateProject('github', 'octo/hello-world')).toEqual({ ok: true, raw: 'octo/hello-world', id: false });
  });

  it('rechaza lo que no puede ser owner/repo', () => {
    expect(rule('github', 'org/team/repo')).toBe('owner_repo');
    expect(rule('github', '12345')).toBe('owner_repo');
  });

  it('acepta sin conexión formas que GitHub podría rechazar', () => {
    expect(rule('github', 'my.org/repo_name-1')).toBeNull();
    expect(rule('github', 'org/-repo')).toBeNull();
  });
});

describe('resolveProject: una sola fuente de verdad', () => {
  it('solo manifiesto: resuelve con el segmento codificado', () => {
    expect(resolveProject(gitlabManifest('grp/sub/demo'), {}, GITLAB)).toEqual({
      state: 'resolved',
      raw: 'grp/sub/demo',
      source: 'manifest',
      segment: 'grp%2Fsub%2Fdemo',
    });
  });

  it('solo la variable heredada: resuelve y nombra la fuente', () => {
    expect(resolveProject(gitlabManifest(), { GITLAB_PROJECT_PATH: 'grp/demo' }, GITLAB)).toMatchObject({
      state: 'resolved',
      source: 'legacy',
      segment: 'grp%2Fdemo',
    });
  });

  it('el mismo proyecto crudo y codificado no es conflicto', () => {
    expect(resolveProject(gitlabManifest('grp/demo'), { GITLAB_PROJECT_PATH: 'grp%2Fdemo' }, GITLAB)).toEqual({
      state: 'resolved',
      raw: 'grp/demo',
      source: 'both',
      segment: 'grp%2Fdemo',
    });
  });

  it('proyectos distintos fallan cerrado nombrando las dos fuentes sin valores', () => {
    const resolution = resolveProject(gitlabManifest('grp/demo'), { GITLAB_PROJECT_PATH: 'grp/other' }, GITLAB);
    expect(resolution).toEqual({
      state: 'conflict',
      sources: ['manifest.tracker.project', '.ai-hub/.env › GITLAB_PROJECT_PATH'],
      caseOnly: false,
    });
    if (resolution.state !== 'conflict') {
      throw new Error('se esperaba conflicto');
    }
    const message = projectProblem(resolution, GITLAB);
    expect(message).not.toContain('grp/demo');
    expect(message).not.toContain('grp/other');
  });

  it('una diferencia solo de mayúsculas es conflicto y sugiere --verify', () => {
    const resolution = resolveProject(gitlabManifest('Grupo/Proyecto'), { GITLAB_PROJECT_PATH: 'grupo/proyecto' }, GITLAB);
    expect(resolution).toMatchObject({ state: 'conflict', caseOnly: true });
    if (resolution.state !== 'conflict') {
      throw new Error('se esperaba conflicto');
    }
    expect(projectProblem(resolution, GITLAB)).toContain('--verify');
  });

  it('una ruta frente a un id es conflicto', () => {
    expect(resolveProject(gitlabManifest('grp/demo'), { GITLAB_PROJECT_PATH: '4512' }, GITLAB)).toMatchObject({
      state: 'conflict',
      caseOnly: false,
    });
  });

  it('un id resuelve sin codificar', () => {
    expect(resolveProject(gitlabManifest('4512'), {}, GITLAB)).toMatchObject({ state: 'resolved', segment: '4512' });
  });

  it('nada declarado: missing con la acción set-project', () => {
    const resolution = resolveProject(gitlabManifest(), {}, GITLAB);
    expect(resolution).toEqual({ state: 'missing' });
    if (resolution.state !== 'missing') {
      throw new Error('se esperaba missing');
    }
    expect(projectProblem(resolution, GITLAB)).toContain('ai-hub tracker set-project <ruta>');
  });

  it('un valor heredado inválido es invalid con su fuente y regla', () => {
    expect(resolveProject(gitlabManifest(), { GITLAB_PROJECT_PATH: 'grupo' }, GITLAB)).toEqual({
      state: 'invalid',
      source: '.ai-hub/.env › GITLAB_PROJECT_PATH',
      rule: 'single_segment',
    });
  });

  it('el GITHUB_REPOSITORY del entorno del proceso nunca es fuente', () => {
    const previous = process.env.GITHUB_REPOSITORY;
    process.env.GITHUB_REPOSITORY = 'ci/other';
    try {
      const manifest = { tracker: { kind: 'github' as const, urlEnv: 'GITHUB_API_URL', tokenEnv: 'GITHUB_TOKEN' } };
      expect(resolveProject(manifest, {}, GITHUB)).toEqual({ state: 'missing' });
    } finally {
      if (previous === undefined) {
        delete process.env.GITHUB_REPOSITORY;
      } else {
        process.env.GITHUB_REPOSITORY = previous;
      }
    }
  });

  it('GitHub resuelve owner/repo sin codificar', () => {
    const manifest = { tracker: { kind: 'github' as const, urlEnv: 'GITHUB_API_URL', tokenEnv: 'GITHUB_TOKEN', project: 'octo/demo' } };
    expect(resolveProject(manifest, {}, GITHUB)).toMatchObject({ state: 'resolved', segment: 'octo/demo' });
  });
});

describe('codificación de URL (tracker-integration › Every tracker URL carries the encoded project)', () => {
  it('projectSegment es idempotente sobre una ruta ya codificada', () => {
    expect(projectSegment('grp/demo')).toBe('grp%2Fdemo');
    expect(projectSegment('grp%2Fdemo')).toBe('grp%2Fdemo');
  });

  it('issueUrl recibe el segmento y no lo codifica de nuevo', () => {
    const resolution = resolveProject(gitlabManifest('grp/demo'), {}, GITLAB);
    if (resolution.state !== 'resolved') {
      throw new Error('se esperaba resolved');
    }
    expect(GITLAB.issueUrl('https://gitlab.test/', resolution.segment, 7)).toBe('https://gitlab.test/api/v4/projects/grp%2Fdemo/issues/7');
  });

  it('los clientes conservan la identidad cruda', () => {
    const noFetch = async () => {
      throw new Error('sin red');
    };
    expect(new GitlabTracker('https://gitlab.test', 'grp/demo', 'x', noFetch).projectPath).toBe('grp/demo');
    expect(new GithubTracker('https://api.github.test', 'octo/demo', 'x', noFetch).projectPath).toBe('octo/demo');
  });
});
