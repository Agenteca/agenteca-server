// Quality checklist of a package, shown to its maintainer: what makes it easy to trust and to
// install. Each check is objective and something the maintainer can act on. There is no ranking
// between packages: the list says what to improve, not who is ahead.

export type QualityStatus = 'ok' | 'partial' | 'missing';

export interface QualityCheck {
  id: 'scan' | 'versions' | 'description' | 'license' | 'readme' | 'tools';
  status: QualityStatus;
}

export interface Quality {
  /** Checks fully met. */
  passed: number;
  total: number;
  checks: QualityCheck[];
}

export interface QualityInput {
  scan: 'clean' | 'warnings' | 'blocked';
  /** The latest version comes from a version tag, not from a branch. */
  tagged: boolean;
  description: string | null;
  license: string | null;
  readme: boolean;
  tools: number;
  allTools: number;
}

/** A description shorter than this says too little to choose a package from. */
export const DESCRIPTION_MIN = 40;

export function qualityOf(p: QualityInput): Quality {
  const checks: QualityCheck[] = [
    { id: 'scan', status: p.scan === 'clean' ? 'ok' : p.scan === 'warnings' ? 'partial' : 'missing' },
    { id: 'versions', status: p.tagged ? 'ok' : 'missing' },
    {
      id: 'description',
      status:
        (p.description?.trim().length ?? 0) >= DESCRIPTION_MIN
          ? 'ok'
          : p.description?.trim()
            ? 'partial'
            : 'missing',
    },
    { id: 'license', status: p.license ? 'ok' : 'missing' },
    { id: 'readme', status: p.readme ? 'ok' : 'missing' },
    { id: 'tools', status: p.tools >= p.allTools ? 'ok' : p.tools > 0 ? 'partial' : 'missing' },
  ];
  return { passed: checks.filter((c) => c.status === 'ok').length, total: checks.length, checks };
}
