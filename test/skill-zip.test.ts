import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { zip } from '../src/skill-zip.js';
import { cleanupTmp, commit, gitRepo, harness, type Harness, tmpDir } from './helpers.js';

afterAll(cleanupTmp);

const skill = (name: string, more = '') =>
  `---\nname: ${name}\ndescription: Writes a clear letter.\n${more}---\n\nWrite simply.\n`;
const MIT =
  'MIT License\n\nCopyright (c) 2026 Someone\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.\n';
const good = (version = '1.0.0'): Record<string, string> => ({
  'apm.yml': `name: letters\nversion: ${version}\ndescription: Letters\nlicense: MIT\n`,
  '.apm/skills/letter/SKILL.md': skill('letter'),
  '.apm/skills/letter/LICENSE': MIT,
  '.apm/skills/letter/scripts/check.sh': '#!/bin/sh\necho "é"\n',
  '.apm/skills/letter/empty.txt': '',
});

const SOURCE = 'github.com/acme/letters';
async function added(files: Record<string, string>): Promise<{ h: Harness; id: number; repo: string }> {
  const repo = await gitRepo(files, 'v1.0.0');
  const h = await harness({ [SOURCE]: `file://${repo}` }, undefined, { webUrl: 'https://site.test' });
  const r = await h.call('POST', '/api/v1/packages', {
    token: h.tokens.admin,
    body: { name: 'letters', source: SOURCE },
  });
  expect(r.status).toBe(201);
  return { h, id: r.body.package.id as number, repo };
}
const choose = (h: Harness, id: number, apps: string[], token?: string) =>
  h.call('PUT', `/api/v1/packages/${id}/chat-apps`, { ...(token ? { token } : {}), body: { apps } });

/** What another program finds in the archive. */
function unzipped(dir: string, file: string): Record<string, string> {
  const script =
    'import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({i.filename:[z.read(i).decode(),oct(i.external_attr>>16)] for i in z.infolist()}))';
  const out = JSON.parse(
    execFileSync('python3', ['-I', '-c', script, file], { cwd: dir, encoding: 'utf8' }),
  ) as Record<string, [string, string]>;
  return Object.fromEntries(Object.entries(out).map(([k, [text, mode]]) => [`${k} ${mode}`, text]));
}

describe('a skill as a ZIP file', () => {
  it('is offered only once an editor has chosen it', async () => {
    const { h, id } = await added(good());
    const version = `/api/v1/packages/${id}/versions/1.0.0`;
    const file = `${version}/skills/letter.zip?app=claude-app`;
    expect((await h.call('GET', version)).body.chatApps).toEqual([]);
    expect((await h.call('GET', file)).status).toBe(404);

    expect((await choose(h, id, ['claude-app'])).status).toBe(401);
    expect((await choose(h, id, ['claude-app'], h.tokens.reader)).status).toBe(403);
    expect((await choose(h, id, ['word'], h.tokens.admin)).status).toBe(400);
    const saved = await choose(h, id, ['gemini-app', 'claude-app'], h.tokens.admin);
    expect(saved.body).toEqual({ apps: ['claude-app', 'gemini-app'] });
    expect((await h.call('GET', version)).body.chatApps).toEqual([
      { app: 'claude-app', skills: ['letter'] },
      { app: 'gemini-app', skills: ['letter'] },
    ]);
    const listed = async () => (await h.call('GET', '/api/v1/packages')).body.items[0].fileFor;
    expect(await listed()).toEqual(['claude-app', 'gemini-app']);
    // The list of one application, with the name of each file.
    const forApp = async (app: string) => (await h.call('GET', `/api/v1/packages?fileFor=${app}`)).body;
    expect((await forApp('claude-app')).items[0].fileSkills).toEqual(['letter']);
    await choose(h, id, ['claude-app'], h.tokens.admin);
    expect((await forApp('claude-app')).total).toBe(1);
    expect((await forApp('gemini-app')).items).toEqual([]);
    expect((await h.call('GET', '/api/v1/packages?fileFor=word')).status).toBe(400);
    expect((await h.call('GET', file)).status).toBe(200);
    expect((await h.call('GET', `${version}/skills/other.zip?app=claude-app`)).status).toBe(404);
    expect((await h.call('GET', `${version}/skills/letter.zip?app=word`)).status).toBe(400);
    expect((await h.call('GET', `${version}/skills/..%2Fletter.zip?app=claude-app`)).status).toBe(400);

    await choose(h, id, [], h.tokens.admin);
    expect((await h.call('GET', version)).body.chatApps).toEqual([]);
    expect(await listed()).toEqual([]);
    expect((await forApp('claude-app')).items).toEqual([]);
    expect((await h.call('GET', '/api/v1/packages')).body.items[0]).not.toHaveProperty('fileSkills');
    expect((await h.call('GET', file)).status).toBe(404);
  });

  it('holds the files of the author, where each application expects them', async () => {
    const { h, id } = await added(good());
    await choose(h, id, ['claude-app', 'gemini-app'], h.tokens.admin);
    const dir = await tmpDir();
    const read = async (app: string) => {
      const [file, type] =
        app === 'claude-app'
          ? ['letter.skill', 'application/vnd.anthropic.skill']
          : ['letter.zip', 'application/zip'];
      const r = await h.raw('GET', `/api/v1/packages/${id}/versions/1.0.0/skills/${file}?app=${app}`);
      expect(r.headers.get('content-type')).toBe(type);
      expect(r.headers.get('content-disposition')).toBe(`attachment; filename="${file}"`);
      await writeFile(path.join(dir, `${app}.zip`), Buffer.from(await r.arrayBuffer()));
      return unzipped(dir, `${app}.zip`);
    };
    const claude = await read('claude-app');
    expect(Object.keys(claude).sort()).toEqual([
      'letter/LICENSE 0o100644',
      'letter/SKILL.md 0o100644',
      'letter/SOURCE.txt 0o100644',
      'letter/empty.txt 0o100644',
      'letter/scripts/check.sh 0o100755',
    ]);
    expect(claude['letter/SKILL.md 0o100644']).toBe(skill('letter'));
    expect(claude['letter/scripts/check.sh 0o100755']).toBe('#!/bin/sh\necho "é"\n');
    expect(claude['letter/empty.txt 0o100644']).toBe('');
    const source = claude['letter/SOURCE.txt 0o100644']!;
    expect(source).toContain('Repository: https://github.com/acme/letters\n');
    expect(source).toContain('License: MIT\n');
    expect(source).toContain(`Page: https://site.test/packages/${id}\n`);
    expect(Object.keys(await read('gemini-app')).sort()).toEqual([
      'LICENSE.txt 0o100644',
      'SKILL.md 0o100644',
      'SOURCE.txt 0o100644',
      'empty.txt 0o100644',
      'scripts/check.sh 0o100755',
    ]);
  });

  it.each([
    ['version: 2\n', 'metadata:\n  version: "2"\n', 'version'],
    [
      'metadata:\n    team: writing\nversion: 1.0.0\nauthor: Ann\n',
      'metadata:\n    version: "1.0.0"\n    author: "Ann"\n    team: writing\n',
      'version, author',
    ],
  ])('moves what only informs under metadata, for Claude alone: %j', async (written, given, names) => {
    const files = { ...good(), '.apm/skills/letter/SKILL.md': skill('letter', written) };
    const { h, id } = await added(files);
    expect((await choose(h, id, ['claude-app', 'gemini-app'], h.tokens.admin)).status).toBe(200);
    const dir = await tmpDir();
    const read = async (app: string) => {
      const r = await h.raw('GET', `/api/v1/packages/${id}/versions/1.0.0/skills/letter.zip?app=${app}`);
      await writeFile(path.join(dir, `${app}.zip`), Buffer.from(await r.arrayBuffer()));
      return unzipped(dir, `${app}.zip`);
    };
    const claude = await read('claude-app');
    const notice = `changed: "Agenteca moved ${names} here, for the Claude app"\n`;
    const text = claude['letter/SKILL.md 0o100644']!;
    expect(text).toContain(notice);
    expect(text.replace(new RegExp(` +${notice}`), '')).toBe(skill('letter', given));
    expect(claude['letter/SOURCE.txt 0o100644']).toContain(
      `One change, in the header of SKILL.md: ${names} `,
    );
    const gemini = await read('gemini-app');
    expect(gemini['SKILL.md 0o100644']).toBe(files['.apm/skills/letter/SKILL.md']);
    expect(gemini['SOURCE.txt 0o100644']).toContain('without any change');
  });

  it.each(['version: [1, 2]\n', 'metadata: { a: b }\nversion: 1\n', 'metadata:\n  version: 1\nversion: 2\n'])(
    'leaves alone a header that it cannot change for sure: %j',
    async (written) => {
      const { h, id } = await added({
        ...good(),
        '.apm/skills/letter/SKILL.md': skill('letter', written),
      });
      const r = await choose(h, id, ['claude-app'], h.tokens.admin);
      expect(r.body.error.message).toMatch(/"version"/);
    },
  );

  const refused: Array<[string, string, (f: Record<string, string>) => void, RegExp]> = [
    [
      'something else than skills',
      'claude-app',
      (f) => (f['.apm/agents/a.agent.md'] = '---\ndescription: A\n---\n\nA\n'),
      /agents/,
    ],
    [
      'a field that the specification does not know',
      'claude-app',
      (f) => (f['.apm/skills/letter/SKILL.md'] = skill('letter', 'hidden: true\n')),
      /"hidden"/,
    ],
    [
      'a description with < or >',
      'claude-app',
      (f) => (f['.apm/skills/letter/SKILL.md'] = skill('letter').replace('clear', '<b>clear</b>')),
      /< or >/,
    ],
    [
      'a name that Claude keeps for itself',
      'claude-app',
      (f) => {
        delete f['.apm/skills/letter/SKILL.md'];
        f['.apm/skills/claude-letter/SKILL.md'] = skill('claude-letter');
      },
      /claude-letter|folder/,
    ],
    [
      'a file that Gemini does not take',
      'gemini-app',
      (f) => (f['.apm/skills/letter/a.ts'] = 'export {};\n'),
      /a\.ts/,
    ],
    [
      'a file that the catalog does not keep',
      'claude-app',
      (f) => (f['.apm/skills/letter/font.ttf'] = '\u0000\u0001binary\u0000'),
      /font\.ttf/,
    ],
    [
      'no license',
      'claude-app',
      (f) => {
        f['apm.yml'] = 'name: letters\nversion: 1.0.0\ndescription: Letters\n';
        delete f['.apm/skills/letter/LICENSE'];
      },
      /license/,
    ],
    [
      'too many skills',
      'claude-app',
      (f) => {
        for (const n of ['a', 'b', 'c', 'd', 'e']) f[`.apm/skills/${n}/SKILL.md`] = skill(n);
      },
      /more than 5/,
    ],
  ];
  it.each(refused)('is refused with %s', async (_what, app, change, why) => {
    const files = good();
    change(files);
    const { h, id } = await added(files);
    const r = await choose(h, id, [app], h.tokens.admin);
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(why);
  });

  it('is withdrawn by itself when a new version no longer follows the rules', async () => {
    const { h, id, repo } = await added(good());
    await choose(h, id, ['claude-app', 'gemini-app'], h.tokens.admin);
    await commit(
      repo,
      { ...good('1.1.0'), '.apm/skills/letter/SKILL.md': skill('letter', 'hidden: true\n') },
      'v1.1.0',
    );
    await h.call('POST', `/api/v1/packages/${id}/refresh`, { token: h.tokens.admin });
    const of = async (v: string) =>
      (await h.call('GET', `/api/v1/packages/${id}/versions/${v}`)).body.chatApps;
    expect((await of('1.0.0')).map((a: { app: string }) => a.app)).toEqual(['claude-app', 'gemini-app']);
    expect((await of('1.1.0')).map((a: { app: string }) => a.app)).toEqual(['gemini-app']);
    const file = (v: string) => `/api/v1/packages/${id}/versions/${v}/skills/letter.zip?app=claude-app`;
    expect((await h.call('GET', file('1.1.0'))).status).toBe(404);
  });

  it('is no longer given once the package is taken down', async () => {
    const { h, id } = await added(good());
    await choose(h, id, ['claude-app'], h.tokens.admin);
    await h.call('POST', `/api/v1/packages/${id}/remove`, { token: h.tokens.admin, body: { reason: 'x' } });
    const file = `/api/v1/packages/${id}/versions/1.0.0/skills/letter.zip?app=claude-app`;
    expect((await h.call('GET', file)).status).toBe(404);
    expect((await h.call('GET', file, { token: h.tokens.admin })).status).toBe(404);
  });

  it('always gives the same bytes for the same files', () => {
    const files = [{ name: 'a/é.txt', data: Buffer.from('x'.repeat(5000)) }];
    expect(zip(files).equals(zip(files))).toBe(true);
  });
});
