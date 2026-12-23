import type { Db, PackageRow } from './db.js';
import { GitHubError, type GitHubRepository, type GitHubStars } from './github.js';
import { parseSource } from './indexer.js';

/**
 * An address on GitHub can change hands: once an author has renamed or deleted a repository, anyone
 * can create another one there. GitHub gives each repository a number that never changes and is never
 * used again: the one of the repository that was added is kept, and compared at each reading.
 */
export const REPOSITORY_CHANGED = 'its address on GitHub now leads to another repository than the one added';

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

/** Whether the repository now at the address of a package is another one than the one added. */
export const isAnotherRepository = (pkg: PackageRow, seen: number | undefined): boolean =>
  seen === undefined
    ? pkg.github_repo_other !== null
    : pkg.github_repo_id !== null && pkg.github_repo_id !== seen;

const closeReports = (db: Db, packageId: number, status: 'dismissed' | 'actioned', now: string): void => {
  db.prepare(
    "UPDATE reports SET status = ?, closed_at = ? WHERE package_id = ? AND reason = 'repository' AND status = 'open'",
  ).run(status, now, packageId);
};

/**
 * Compares the repository now at the address of a package with the one that was added, and keeps its
 * number the first time. When it is another one, answers false and hides the package: its install
 * command leads there. The moderators find a report about it.
 */
export function checkRepository(
  db: Db,
  packageId: number,
  seen: number | undefined,
  now = new Date().toISOString(),
): boolean {
  return db.transaction((): boolean => {
    const pkg = db.prepare('SELECT * FROM packages WHERE id = ?').get(packageId) as PackageRow;
    if (!isAnotherRepository(pkg, seen)) {
      if (seen !== undefined && (pkg.github_repo_id === null || pkg.github_repo_other !== null)) {
        // First reading, or the repository is back at its address: the next reading publishes it.
        db.prepare('UPDATE packages SET github_repo_id = ?, github_repo_other = NULL WHERE id = ?').run(
          seen,
          packageId,
        );
        closeReports(db, packageId, 'dismissed', now);
      }
      return true;
    }
    db.prepare(
      "UPDATE packages SET status = 'blocked', status_reason = ?, updated_at = ? WHERE id = ? AND status IN ('published','blocked') AND status_reason IS NOT ?",
    ).run(REPOSITORY_CHANGED, now, packageId, REPOSITORY_CHANGED);
    if (seen !== undefined && pkg.github_repo_other !== seen) {
      db.prepare('UPDATE packages SET github_repo_other = ? WHERE id = ?').run(seen, packageId);
      closeReports(db, packageId, 'dismissed', now);
      db.prepare(
        "INSERT INTO reports (package_id, user_id, reason, details, created_at) VALUES (?, NULL, 'repository', ?, ?)",
      ).run(packageId, `${pkg.source}: ${pkg.github_repo_id} → ${seen}`, now);
    }
    return false;
  })();
}

/** Someone entitled to it confirms that the package now comes from the repository at this address. */
export function acceptRepository(db: Db, packageId: number, seen: number): void {
  db.transaction(() => {
    db.prepare('UPDATE packages SET github_repo_id = ?, github_repo_other = NULL WHERE id = ?').run(
      seen,
      packageId,
    );
    closeReports(db, packageId, 'actioned', new Date().toISOString());
  })();
}

/** Asks GitHub once per repository, for several packages; once it refuses to answer, asks no more. */
export class RepositoryReader {
  private readonly known = new Map<string, GitHubRepository | undefined>();
  private refusal: GitHubError | undefined;

  constructor(private readonly github: GitHubStars | undefined) {}

  /** The repository of a source; undefined when it is not on GitHub, or no longer shown there. */
  async read(source: string): Promise<GitHubRepository | undefined> {
    const at = this.github && repositoryOf(source, this.github.host);
    if (!at) return undefined;
    const key = `${at.owner}/${at.repo}`.toLowerCase();
    if (!this.known.has(key)) {
      if (this.refusal) throw this.refusal;
      try {
        this.known.set(key, await this.github!.read(at.owner, at.repo));
      } catch (e) {
        if (e instanceof GitHubError) this.refusal = e;
        throw e;
      }
    }
    return this.known.get(key);
  }
}
