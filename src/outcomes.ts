/**
 * What does not go well with the packages of the catalog, in totals per day: the installations that
 * fail, with a reason of a short list, and the packages that people remove. Never who, never the message
 * of the error, which can hold the name of a folder.
 */
import type { Db } from './db.js';

const day = (d: Date): string => d.toISOString().slice(0, 10);

/** Why an installation failed. The same list as `FAILURE_REASONS` of `@agenteca/core`. */
export const REASONS = [
  'unreachable',
  'not-found',
  'invalid',
  'security',
  'conflict',
  'unsupported',
  'internal',
] as const;
export type Reason = (typeof REASONS)[number];

/** Adds one failure (with a `reason`) or one removal to the total of the day. No tool: it was not known yet. */
export function recordOutcome(
  db: Db,
  packageId: number,
  outcome: { tool?: string | undefined; reason?: Reason | undefined },
  now = new Date(),
): void {
  db.prepare(
    'INSERT INTO package_outcomes (day, package_id, tool, outcome, count) VALUES (?, ?, ?, ?, 1) ON CONFLICT (day, package_id, tool, outcome) DO UPDATE SET count = count + 1',
  ).run(day(now), packageId, outcome.tool ?? '', outcome.reason ?? 'removed');
}

export interface OutcomeReport {
  failures: Array<{ page: string; name: string; tool: string | null; reason: string; count: number }>;
  removals: Array<{ page: string; name: string; tool: string | null; count: number }>;
}

/** The totals since a day, the most frequent first. */
export function outcomeReport(db: Db, first: string): OutcomeReport {
  const rows = (where: string) =>
    db
      .prepare(
        `SELECT '/packages/' || o.package_id AS page, p.name, NULLIF(o.tool, '') AS tool, o.outcome, SUM(o.count) AS count FROM package_outcomes o JOIN packages p ON p.id = o.package_id WHERE o.day >= ? AND o.outcome ${where} 'removed' GROUP BY o.package_id, o.tool, o.outcome ORDER BY count DESC, p.name, tool, o.outcome LIMIT 50`,
      )
      .all(first) as Array<{
      page: string;
      name: string;
      tool: string | null;
      outcome: string;
      count: number;
    }>;
  return {
    failures: rows('<>').map(({ outcome, ...r }) => ({ ...r, reason: outcome })),
    removals: rows('=').map(({ outcome: _, ...r }) => r),
  };
}
