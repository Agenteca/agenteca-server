import { git } from '@agenteca/core';
import { rename } from 'node:fs/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { Readings, refreshAll } from '../src/index.js';
import { cleanupTmp, commit, demoPackage, gitRepo, harness } from './helpers.js';

afterAll(cleanupTmp);

/** A server with one package, whose dates of reading are set back before each round. */
async function setup(tag?: string) {
  const repo = await gitRepo(demoPackage('1.0.0'), tag);
  const h = await harness({ 'github.com/acme/demo-pack': repo });
  const added = await h.call('POST', '/api/v1/packages', {
    token: h.tokens.editor,
    body: { source: 'acme/demo-pack' },
  });
  const id: number = added.body.package.id;
  const readings = new Readings();
  /** One round; whether the package was read again, and whether it is noted as seen. */
  const round = async (known: Readings | undefined = readings) => {
    h.db.prepare("UPDATE package_versions SET indexed_at = 'before'").run();
    h.db.prepare("UPDATE packages SET refreshed_at = 'before'").run();
    const { failed, ...report } = await refreshAll(h.db, h.indexer, undefined, undefined, known);
    const read = h.db.prepare("SELECT COUNT(*) FROM package_versions WHERE indexed_at <> 'before'").pluck();
    const seen = h.db.prepare("SELECT COUNT(*) FROM packages WHERE refreshed_at <> 'before'").pluck();
    expect(seen.get()).toBe(1);
    expect((read.get() as number) > 0).toBe(report.refreshed === 1);
    return { ...report, failed: failed.length };
  };
  const shown = async () => (await h.call('GET', `/api/v1/packages/${id}`)).body;
  return { repo, h, id, readings, round, shown };
}
const READ = { refreshed: 1, unchanged: 0, failed: 0 };
const LEFT = { refreshed: 0, unchanged: 1, failed: 0 };

describe('a round of the automatic refresh', () => {
  it('leaves a package alone while its repository does not change', async () => {
    const { repo, h, readings, round, shown } = await setup('v1.0.0');
    // A server that has just started has read nothing yet.
    expect(await round()).toEqual(READ);
    expect(await round()).toEqual(LEFT);
    // Only the date of the round is written.
    const written = h.db.prepare('SELECT total_changes()').pluck();
    const before = written.get() as number;
    await refreshAll(h.db, h.indexer, undefined, undefined, readings);
    expect((written.get() as number) - before).toBe(1);

    await commit(repo, demoPackage('1.1.0'), 'v1.1.0');
    expect(await round()).toEqual(READ);
    expect((await shown()).latestVersion).toBe('1.1.0');
    expect(await round()).toEqual(LEFT);
  });

  it('sees a branch that moves, and a tag that is moved or removed', async () => {
    const branch = await setup();
    await branch.round();
    expect(await branch.round()).toEqual(LEFT);
    await commit(branch.repo, {
      'apm.yml': demoPackage('1.0.0')['apm.yml']!.replace('Relecture', 'Lecture'),
    });
    expect(await branch.round()).toEqual(READ);
    expect((await branch.shown()).description).toContain('Lecture');

    const { repo, round, shown } = await setup('v1.0.0');
    await commit(repo, demoPackage('1.1.0'), 'v1.1.0');
    await round();
    expect(await round()).toEqual(LEFT);
    await git(['tag', '-f', 'v1.1.0', 'v1.0.0'], { cwd: repo });
    expect(await round()).toEqual(READ);
    await git(['tag', '-d', 'v1.1.0'], { cwd: repo });
    expect(await round()).toEqual(READ);
    expect((await shown()).latestVersion).toBe('1.0.0');
  });

  it('reads again after a decision about the package, a restart, and once a week in any case', async () => {
    const { h, id, readings, round } = await setup('v1.0.0');
    await round();
    expect(await round()).toEqual(LEFT);
    await h.call('PATCH', `/api/v1/packages/${id}`, { token: h.tokens.admin, body: { tools: ['claude'] } });
    expect(await round()).toEqual(READ);
    expect(await round()).toEqual(LEFT);
    // Hidden because its address led elsewhere, then back: the reading is what publishes it.
    h.db.prepare("UPDATE packages SET status = 'blocked', status_reason = 'moved'").run();
    expect(await round()).toEqual(READ);
    expect(h.db.prepare('SELECT status, status_reason FROM packages').get()).toEqual({
      status: 'published',
      status_reason: null,
    });
    expect(await round()).toEqual(LEFT);
    expect(await round(new Readings())).toEqual(READ);

    let read = 0;
    for (let i = 0; i < 28; i++) read += (await round()).refreshed;
    expect(read).toBe(1);
    expect(readings.round).toBeGreaterThan(28);
  });

  it('says that a repository does not answer, and reads it again when it is back', async () => {
    const { repo, round } = await setup('v1.0.0');
    await round();
    await rename(repo, `${repo}-away`);
    expect(await round()).toEqual({ refreshed: 0, unchanged: 0, failed: 1 });
    await rename(`${repo}-away`, repo);
    expect(await round()).toEqual(READ);
    expect(await round()).toEqual(LEFT);
  });
});
