import { afterAll, describe, expect, it } from 'vitest';
import { inspectSource } from '../src/indexer.js';
import { cleanupTmp, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);

describe('repositories outside GitHub', () => {
  it('finds a package in a subgroup, and keeps an address that says where the repository ends', async () => {
    const repo = await gitRepo({
      'skills/pdf/SKILL.md': '---\nname: pdf\ndescription: Reads PDF files.\n---\n\nRead it.\n',
    });
    const { indexer } = await harness({ 'gitlab.com/acme/team/tools': repo });
    for (const source of [
      'gitlab.com/acme/team/tools/skills/pdf',
      'https://gitlab.com/acme/team/tools.git/skills/pdf',
    ]) {
      const insp = await inspectSource(source, indexer);
      expect(insp.source).toBe('gitlab.com/acme/team/tools.git/skills/pdf');
      expect(insp.name).toBe('pdf');
    }
  });
});
