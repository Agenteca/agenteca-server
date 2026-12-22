import { afterAll, describe, expect, it } from 'vitest';
import { detectLicense, inspectSource } from '../src/index.js';
import { cleanupTmp, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);

const APACHE = `
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/
   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION
`;
const MIT = `MIT License

Copyright (c) 2026 Acme

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction.

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
`;
const PROPRIETARY = '© 2026 Acme. All rights reserved. Use is subject to the Acme terms.\n';
const skill = (name: string) => `---\nname: ${name}\ndescription: Does ${name}.\n---\n\nDo it.\n`;

describe('license of a package that does not declare one', () => {
  it('recognizes the common license texts, and nothing else', () => {
    expect(detectLicense(APACHE)).toBe('Apache-2.0');
    expect(detectLicense(MIT)).toBe('MIT');
    expect(detectLicense('GNU AFFERO GENERAL PUBLIC LICENSE\n   Version 3, 19 November 2007')).toBe(
      'AGPL-3.0',
    );
    expect(
      detectLicense(
        'Redistribution and use in source and binary forms ... Neither the name of the copyright holder',
      ),
    ).toBe('BSD-3-Clause');
    expect(detectLicense(PROPRIETARY)).toBeNull();
    // The MIT grant without its notice condition (MIT-0) is not reported as MIT.
    expect(
      detectLicense('Permission is hereby granted, free of charge, to any person obtaining a copy'),
    ).toBeNull();
  });

  it('reads the license file of the folder, then the one of the repository', async () => {
    const repo = await gitRepo({
      LICENSE: MIT,
      'skills/pdf/SKILL.md': skill('pdf'),
      'skills/pdf/LICENSE.txt': APACHE,
      'skills/plain/SKILL.md': skill('plain'),
      'skills/closed/SKILL.md': skill('closed'),
      'skills/closed/LICENSE.txt': PROPRIETARY,
    });
    const { indexer } = await harness({ 'github.com/acme/skills': repo });
    const license = async (folder: string) =>
      (await inspectSource(`github.com/acme/skills/skills/${folder}`, indexer)).license;
    expect(await license('pdf')).toBe('Apache-2.0');
    expect(await license('plain')).toBe('MIT');
    // A folder with its own license that is not recognized does not take the repository's.
    expect(await license('closed')).toBeNull();
  });

  it('keeps the license declared by the package', async () => {
    const repo = await gitRepo({
      LICENSE: MIT,
      'apm.yml': 'name: declared\nversion: 1.0.0\nlicense: Apache-2.0\n',
      '.apm/skills/one/SKILL.md': skill('one'),
    });
    const { indexer } = await harness({ 'github.com/acme/declared': repo });
    expect((await inspectSource('github.com/acme/declared', indexer)).license).toBe('Apache-2.0');
  });
});

describe('tools a package is listed for', () => {
  it('leaves out the tools for which it installs nothing', async () => {
    const { toolsFromSummary } = await import('../src/index.js');
    expect(toolsFromSummary({})).toContain('deepseek');
    expect(toolsFromSummary({ deployableTargets: ['claude', 'codex'] })).toEqual(['claude', 'codex']);
    expect(
      toolsFromSummary({ declaredTargets: ['claude', 'cursor'], deployableTargets: ['claude'] }),
    ).toEqual(['claude']);
    expect(toolsFromSummary({ deployableTargets: [] })).toEqual([]);
  });

  it('reads them from the package itself when indexing it', async () => {
    // A hook alone: DeepSeek Harness reads only skills.
    const repo = await gitRepo({
      'apm.yml': 'name: only-hook\nversion: 1.0.0\n',
      '.apm/hooks/notify.json': JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo fin' }] }] },
      }),
    });
    const { indexer } = await harness({ 'github.com/acme/only-hook': repo });
    const insp = await inspectSource('github.com/acme/only-hook', indexer);
    expect(insp.inferredTools).toContain('claude');
    expect(insp.inferredTools).not.toContain('deepseek');
  });
});
