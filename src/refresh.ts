import type { Db, PackageRow } from './db.js';
import { GitHubError, type GitHubStars } from './github.js';
import { indexPackage, type IndexerOptions, remoteState } from './indexer.js';
import { checkRepository, REPOSITORY_CHANGED, RepositoryReader } from './repository.js';
import { refreshStars } from './stats.js';
import { forgetOldCounts } from './visits.js';

export interface RefreshReport {
  /** Read again. */
  refreshed: number;
  /** Left as they are: their repository has not changed since their last reading. */
  unchanged: number;
  failed: Array<{ name: string; message: string }>;
}

/** Rounds after which a package is read again even though its repository has not changed: a week. */
const ROUNDS = 28;

/**
 * What the rounds have read, for the next ones. In memory only: a server that has just started may have
 * other rules (a new version of the security scan), so it reads everything once.
 */
export class Readings {
  round = 0;
  readonly read = new Map<number, string>();

  /** Whether the turn of this package has come, changed or not. Each round has its share of them. */
  isDue(id: number): boolean {
    return (this.round + id) % ROUNDS === 0;
  }
}

/**
 * Reads again every published or blocked package, oldest refresh first, one at a time: new
 * version tags become new versions, checked by the security scan like the first one. Removed
 * and pending packages are left alone. With `github`, a package whose address now leads to another
 * repository is hidden instead of being read (see `checkRepository`). With `readings`, a package whose
 * repository has not changed since the last round is not read: nearly all of them, every time.
 */
export async function refreshAll(
  db: Db,
  opts: IndexerOptions = {},
  limit = 500,
  github?: GitHubStars,
  readings?: Readings,
): Promise<RefreshReport> {
  const rows = db
    .prepare(
      "SELECT * FROM packages WHERE status IN ('published','blocked') ORDER BY COALESCE(refreshed_at, '') LIMIT ?",
    )
    .all(limit) as PackageRow[];
  const report: RefreshReport = { refreshed: 0, unchanged: 0, failed: [] };
  if (readings) readings.round++;
  const touch = (id: number) =>
    db.prepare('UPDATE packages SET refreshed_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  const reader = new RepositoryReader(github);
  const sameRepository = async (pkg: PackageRow): Promise<boolean> => {
    let seen: number | undefined;
    try {
      seen = (await reader.read(pkg.source))?.id;
    } catch (e) {
      // A repository whose number is not known yet is read without comparing.
      if (!(e instanceof GitHubError) || pkg.github_repo_id !== null) throw e;
    }
    return checkRepository(db, pkg.id, seen);
  };
  const asked = new Map<string, Promise<string>>();
  // The repository, and what the moderators or the publisher decided about the package.
  const stateOf = (id: number, remote: string): string => {
    const now = db.prepare('SELECT * FROM packages WHERE id = ?').get(id) as PackageRow;
    return JSON.stringify([remote, now.name, now.source, now.status, now.status_reason, now.declared_tools]);
  };
  for (const pkg of rows) {
    try {
      if (!(await sameRepository(pkg))) throw new Error(REPOSITORY_CHANGED);
      // Asked before the reading: what arrives in the meantime is for the next round. Unanswered, the
      // reading says why.
      const remote = readings && (await remoteState(pkg.source, opts, asked).catch(() => undefined));
      if (remote && !readings.isDue(pkg.id) && readings.read.get(pkg.id) === stateOf(pkg.id, remote)) {
        touch(pkg.id);
        report.unchanged++;
        continue;
      }
      readings?.read.delete(pkg.id);
      await indexPackage(db, pkg.catalog_id, pkg.source, { name: pkg.name }, opts);
      if (remote) readings.read.set(pkg.id, stateOf(pkg.id, remote));
      report.refreshed++;
    } catch (e) {
      // The next round tries again, first with those GitHub did not answer about.
      if (!(e instanceof GitHubError)) touch(pkg.id);
      report.failed.push({ name: pkg.name, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return report;
}

/**
 * Runs `refreshAll` every `intervalMs`, then reads the GitHub stars again when `stars` is given
 * (also shortly after starting, so that a new server shows them). Returns a function that stops
 * it. Rounds never overlap.
 */
export function startRefreshLoop(
  db: Db,
  opts: IndexerOptions,
  intervalMs: number,
  log: (line: string) => void = (l) => process.stdout.write(`${l}\n`),
  stars?: GitHubStars,
  firstStarsAfterMs = 30_000,
): () => void {
  let running = false;
  const readings = new Readings();
  const exclusive = (job: () => Promise<void>): void => {
    if (running) return;
    running = true;
    job()
      .catch((e: unknown) =>
        log(JSON.stringify({ refreshError: e instanceof Error ? e.message : String(e) })),
      )
      .finally(() => {
        running = false;
      });
  };
  const starsRound = async (): Promise<void> => {
    if (!stars) return;
    const s = await refreshStars(db, stars);
    log(JSON.stringify({ stars: { ...s, at: new Date().toISOString() } }));
  };
  forgetOldCounts(db);
  const timer = setInterval(
    () =>
      exclusive(async () => {
        forgetOldCounts(db);
        const start = Date.now();
        const r = await refreshAll(db, opts, undefined, stars, readings);
        log(
          JSON.stringify({
            refresh: {
              refreshed: r.refreshed,
              unchanged: r.unchanged,
              failed: r.failed.length,
              seconds: Math.round((Date.now() - start) / 1000),
              at: new Date().toISOString(),
            },
          }),
        );
        for (const f of r.failed) log(JSON.stringify({ refreshFailed: f }));
        await starsRound();
      }),
    intervalMs,
  );
  timer.unref();
  const first = stars ? setTimeout(() => exclusive(starsRound), firstStarsAfterMs) : undefined;
  first?.unref();
  return () => {
    clearInterval(timer);
    if (first) clearTimeout(first);
  };
}
