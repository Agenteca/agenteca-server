/**
 * Popularity signals of the packages: GitHub stars (read with the credentials of the server),
 * ratings left by signed-in accounts, and the trend that combines both over the last days.
 */
import type { Db, PackageRow } from './db.js';
import { GitHubError, type GitHubStars } from './github.js';
import { parseSource } from './indexer.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days of star history kept: enough for the trend, which looks one week back. */
const HISTORY_DAYS = 90;
const TREND_STAR_DAYS = 7;
const TREND_REVIEW_DAYS = 14;
/** A recent review weighs as much as this many new stars in the trend. */
const TREND_REVIEW_WEIGHT = 3;

const day = (d: Date): string => d.toISOString().slice(0, 10);

/** Stores the stars of a package and today's point of its history. */
export function recordStars(db: Db, packageId: number, stars: number, now = new Date()): void {
  db.prepare('UPDATE packages SET github_stars = ?, github_stars_at = ? WHERE id = ?').run(
    stars,
    now.toISOString(),
    packageId,
  );
  db.prepare(
    'INSERT INTO package_star_history (package_id, day, stars) VALUES (?, ?, ?) ON CONFLICT (package_id, day) DO UPDATE SET stars = excluded.stars',
  ).run(packageId, day(now), stars);
}

/** Owner and name of the repository of a source, when it is hosted on `host`. */
export function repositoryOf(source: string, host: string): { owner: string; repo: string } | undefined {
  try {
    const { ref } = parseSource(source);
    if (ref.host === host && ref.owner && ref.repo) return { owner: ref.owner, repo: ref.repo };
  } catch {
    // not a git source
  }
  return undefined;
}

export interface StarsReport {
  updated: number;
  /** Packages outside GitHub, or whose repository GitHub no longer shows. */
  skipped: number;
  /** GitHub refused more requests (rate limit) or was unreachable: the next round resumes. */
  interrupted: boolean;
}

/**
 * Reads again the stars of the listed packages, least recently checked first. Packages of the
 * same repository (subfolders) share one request.
 */
export async function refreshStars(
  db: Db,
  stars: GitHubStars,
  limit = 500,
  now: () => Date = () => new Date(),
): Promise<StarsReport> {
  const rows = db
    .prepare(
      "SELECT * FROM packages WHERE status IN ('published','blocked','pending') ORDER BY COALESCE(github_stars_at, ''), id LIMIT ?",
    )
    .all(limit) as PackageRow[];
  const report: StarsReport = { updated: 0, skipped: 0, interrupted: false };
  const known = new Map<string, number | undefined>();
  for (const pkg of rows) {
    const repo = repositoryOf(pkg.source, stars.host);
    if (!repo) {
      report.skipped++;
      continue;
    }
    const key = `${repo.owner}/${repo.repo}`.toLowerCase();
    if (!known.has(key)) {
      try {
        known.set(key, await stars.count(repo.owner, repo.repo));
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        report.interrupted = true;
        break;
      }
    }
    const count = known.get(key);
    if (count === undefined) {
      db.prepare('UPDATE packages SET github_stars = NULL, github_stars_at = ? WHERE id = ?').run(
        now().toISOString(),
        pkg.id,
      );
      report.skipped++;
      continue;
    }
    recordStars(db, pkg.id, count, now());
    report.updated++;
  }
  db.prepare('DELETE FROM package_star_history WHERE day < ?').run(
    day(new Date(now().getTime() - HISTORY_DAYS * DAY_MS)),
  );
  return report;
}

export interface RatingSummary {
  /** Mean of the visible ratings, one decimal; null without any rating. */
  average: number | null;
  count: number;
}

const summary = (sum: number, count: number): RatingSummary => ({
  average: count === 0 ? null : Math.round((sum / count) * 10) / 10,
  count,
});

/** Visible ratings of one package. */
export function ratingOf(db: Db, packageId: number): RatingSummary {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(rating), 0) AS s FROM reviews WHERE package_id = ? AND hidden = 0',
    )
    .get(packageId) as { n: number; s: number };
  return summary(row.s, row.n);
}

/** Visible ratings of every package that has some, for the listings. */
export function ratingsByPackage(db: Db): Map<number, RatingSummary> {
  const rows = db
    .prepare(
      'SELECT package_id AS id, COUNT(*) AS n, SUM(rating) AS s FROM reviews WHERE hidden = 0 GROUP BY package_id',
    )
    .all() as Array<{ id: number; n: number; s: number }>;
  return new Map(rows.map((r) => [r.id, summary(r.s, r.n)]));
}

/**
 * Ranking by rating that does not let a single 5-star review win: each mean is pulled towards
 * 3.5 as if it had two more ratings of that value. Unrated packages come last.
 */
export function ratingScore(r: RatingSummary | undefined): number {
  if (!r || r.count === 0 || r.average === null) return -1;
  return (r.average * r.count + 3.5 * 2) / (r.count + 2);
}

/**
 * Trend of each package: stars gained over the last week (compared with the history point of a
 * week ago, or with the first point when the package is newer) plus the recent reviews. Only
 * packages with a positive trend appear.
 */
export function trendScores(db: Db, now = new Date()): Map<number, number> {
  const scores = new Map<number, number>();
  const weekAgo = day(new Date(now.getTime() - TREND_STAR_DAYS * DAY_MS));
  const history = db
    .prepare(
      'SELECT h.package_id AS id, h.day, h.stars, p.github_stars AS current FROM package_star_history h JOIN packages p ON p.id = h.package_id WHERE h.day >= ? ORDER BY h.package_id, h.day',
    )
    .all(day(new Date(now.getTime() - 30 * DAY_MS))) as Array<{
    id: number;
    day: string;
    stars: number;
    current: number | null;
  }>;
  const base = new Map<number, { stars: number; current: number | null }>();
  for (const h of history) {
    // The last point on or before a week ago; failing that, the oldest point.
    const seen = base.get(h.id);
    if (!seen || h.day <= weekAgo) base.set(h.id, { stars: h.stars, current: h.current });
  }
  for (const [id, b] of base) {
    const gain = (b.current ?? b.stars) - b.stars;
    if (gain > 0) scores.set(id, gain);
  }
  const reviews = db
    .prepare(
      'SELECT package_id AS id, COUNT(*) AS n FROM reviews WHERE hidden = 0 AND created_at >= ? GROUP BY package_id',
    )
    .all(new Date(now.getTime() - TREND_REVIEW_DAYS * DAY_MS).toISOString()) as Array<{
    id: number;
    n: number;
  }>;
  for (const r of reviews) scores.set(r.id, (scores.get(r.id) ?? 0) + TREND_REVIEW_WEIGHT * r.n);
  return scores;
}
