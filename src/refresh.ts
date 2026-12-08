import type { Db, PackageRow } from './db.js';
import type { GitHubStars } from './github.js';
import { indexPackage, type IndexerOptions } from './indexer.js';
import { refreshStars } from './stats.js';

export interface RefreshReport {
  refreshed: number;
  failed: Array<{ name: string; message: string }>;
}

/**
 * Reads again every published or blocked package, oldest refresh first, one at a time: new
 * version tags become new versions, checked by the security scan like the first one. Removed
 * and pending packages are left alone.
 */
export async function refreshAll(db: Db, opts: IndexerOptions = {}, limit = 500): Promise<RefreshReport> {
  const rows = db
    .prepare(
      "SELECT * FROM packages WHERE status IN ('published','blocked') ORDER BY COALESCE(refreshed_at, '') LIMIT ?",
    )
    .all(limit) as PackageRow[];
  const report: RefreshReport = { refreshed: 0, failed: [] };
  for (const pkg of rows) {
    try {
      await indexPackage(db, pkg.catalog_id, pkg.source, { name: pkg.name }, opts);
      report.refreshed++;
    } catch (e) {
      // The package stays as it was; the next round tries again.
      db.prepare('UPDATE packages SET refreshed_at = ? WHERE id = ?').run(new Date().toISOString(), pkg.id);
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
  const timer = setInterval(
    () =>
      exclusive(async () => {
        const r = await refreshAll(db, opts);
        log(
          JSON.stringify({
            refresh: { refreshed: r.refreshed, failed: r.failed.length, at: new Date().toISOString() },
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
