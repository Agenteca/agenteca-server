import { describe, expect, it } from 'vitest';
import { badgeSvg, packageBadge } from '../src/badge.js';
import { qualityOf } from '../src/quality.js';

describe('badge', () => {
  it('says how many tools a package installs into, and its rating', () => {
    expect(packageBadge(16, { average: 4.5, count: 2 })).toEqual({
      label: 'Agenteca',
      message: '16 tools · ★ 4.5',
      color: '#5646ff',
    });
    expect(packageBadge(1, { average: null, count: 0 }).message).toBe('1 tool');
    expect(packageBadge(0, { average: null, count: 0 })).toMatchObject({
      message: 'no tool yet',
      color: '#6b6f85',
    });
  });

  it('is an SVG whose texts are escaped and whose width follows them', () => {
    const short = badgeSvg({ label: 'A', message: 'b', color: '#000' });
    const long = badgeSvg({ label: 'Agenteca', message: '16 tools · ★ 4.5', color: '#5646ff' });
    const width = (svg: string) => Number(/width="(\d+)"/.exec(svg)![1]);
    expect(width(long)).toBeGreaterThan(width(short));
    const escaped = badgeSvg({ label: '<x>', message: '"&', color: '#000' });
    expect(escaped).not.toContain('<x>');
    expect(escaped).toContain('&lt;x&gt;: &quot;&amp;');
  });
});

describe('quality', () => {
  it('meets every check for a clean, tagged, documented package for every tool', () => {
    const q = qualityOf({
      scan: 'clean',
      tagged: true,
      description: 'Reviews a pull request and lists the problems it finds, by severity.',
      license: 'MIT',
      readme: true,
      tools: 16,
      allTools: 16,
    });
    expect(q).toMatchObject({ passed: 6, total: 6 });
  });

  it('tells partial from missing', () => {
    const q = qualityOf({
      scan: 'warnings',
      tagged: false,
      description: 'Short.',
      license: null,
      readme: false,
      tools: 3,
      allTools: 16,
    });
    expect(Object.fromEntries(q.checks.map((c) => [c.id, c.status]))).toEqual({
      scan: 'partial',
      versions: 'missing',
      description: 'partial',
      license: 'missing',
      readme: 'missing',
      tools: 'partial',
    });
    expect(q.passed).toBe(0);
  });
});
