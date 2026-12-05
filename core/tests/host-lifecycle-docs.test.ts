import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';

/** named-hermes-profiles 1.3 (host-profiles › Retiring is part of the installation): tabla artefacto → comando. */

const CORE = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFile(path.join(CORE, file), 'utf8');

const COMMANDS = [
  'ai-hub control unenroll --yes',
  'ai-hub control unenroll --yes --legacy',
  'ai-hub control unenroll --yes --delete-profile control',
  'ai-hub control unenroll --yes --delete-profile advisor',
];

describe('retiro de lo que AI-Hub escribe en el host (1.3)', () => {
  it('README y SECURITY listan cada artefacto del host con su comando de retiro y la limpieza manual del huérfano', async () => {
    for (const [file, heading] of [
      ['README.md', '### Retiro de lo que AI-Hub escribe en el host'],
      ['SECURITY.md', '### Retiring what the package writes on the host'],
    ] as const) {
      const text = await read(file);
      const section = text.slice(text.indexOf(heading), text.indexOf('\n### ', text.indexOf(heading) + heading.length));
      expect(section, file).toContain(heading);
      for (const command of COMMANDS) {
        expect(section, `${file}: ${command}`).toContain(command);
      }
      expect(section).toContain('hermes -p <');
      expect(section).toContain('cron pause <job>');
      expect(section).toContain('cron remove <job>');
      expect(section).toMatch(/0\.23\.4/);
      expect(section).toContain('ai-hub purge');
    }
  });

  it('AGENTS.md §9 resume el retiro y remite a la tabla del README', async () => {
    const agents = await fs.readFile(path.join(CORE, '..', 'AGENTS.md'), 'utf8');
    const section = agents.slice(agents.indexOf('## 9.'), agents.indexOf('## 10.'));
    expect(section).toContain('**Retiro del host.**');
    expect(section).toContain('ai-hub control unenroll --yes');
    expect(section).toContain('--delete-profile control|advisor');
    expect(section).toContain('cron pause <job>');
    expect(section).toContain('core/README.md');
  });
});
