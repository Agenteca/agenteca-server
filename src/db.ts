import Database from 'better-sqlite3';
import { packText } from './texts.js';
import { textHash } from './translation.js';

export type Db = Database.Database;

/** Schema changes, applied in order; exported for the migration tests. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','editor','reader')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('session','api')),
    expires_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE catalogs (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    visibility TEXT NOT NULL CHECK (visibility IN ('public','private')),
    created_at TEXT NOT NULL
  );
  CREATE TABLE catalog_members (
    catalog_id INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('admin','editor','reader')),
    PRIMARY KEY (catalog_id, user_id)
  );
  CREATE TABLE packages (
    id INTEGER PRIMARY KEY,
    catalog_id INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    source TEXT NOT NULL,
    description TEXT,
    license TEXT,
    tools TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '[]',
    native_plugin INTEGER NOT NULL DEFAULT 0,
    latest_version TEXT,
    latest_ref TEXT,
    status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published','pending')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (catalog_id, name)
  );
  CREATE TABLE package_versions (
    id INTEGER PRIMARY KEY,
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    version TEXT NOT NULL,
    ref TEXT NOT NULL,
    commit_sha TEXT,
    tree_sha256 TEXT,
    summary TEXT NOT NULL,
    scan_blocked INTEGER NOT NULL DEFAULT 0,
    findings TEXT NOT NULL DEFAULT '[]',
    indexed_at TEXT NOT NULL,
    UNIQUE (package_id, ref)
  );
  CREATE TABLE package_files (
    id INTEGER PRIMARY KEY,
    version_id INTEGER NOT NULL REFERENCES package_versions(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    content TEXT,
    UNIQUE (version_id, path)
  );
  CREATE INDEX idx_packages_catalog ON packages(catalog_id);
  CREATE INDEX idx_versions_package ON package_versions(package_id);
  `,
  // 2: compatible tools stated by the publisher, kept across refreshes (null: inferred from the package).
  `ALTER TABLE packages ADD COLUMN declared_tools TEXT`,
  // 3: GitHub accounts, packages added by their maintainers, moderation and reports.
  // The packages table is rebuilt to widen the CHECK constraint of its status (SQLite cannot alter it).
  `
  ALTER TABLE users ADD COLUMN github_id INTEGER;
  ALTER TABLE users ADD COLUMN github_login TEXT;
  ALTER TABLE users ADD COLUMN display_name TEXT;
  ALTER TABLE users ADD COLUMN avatar_url TEXT;
  CREATE UNIQUE INDEX idx_users_github ON users(github_id) WHERE github_id IS NOT NULL;

  CREATE TABLE packages_v3 (
    id INTEGER PRIMARY KEY,
    catalog_id INTEGER NOT NULL REFERENCES catalogs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    source TEXT NOT NULL,
    description TEXT,
    custom_description TEXT,
    license TEXT,
    tools TEXT NOT NULL DEFAULT '[]',
    declared_tools TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    native_plugin INTEGER NOT NULL DEFAULT 0,
    latest_version TEXT,
    latest_ref TEXT,
    status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published','pending','blocked','removed')),
    status_reason TEXT,
    owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    featured INTEGER NOT NULL DEFAULT 0,
    refreshed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (catalog_id, name)
  );
  INSERT INTO packages_v3 (id, catalog_id, name, source, description, license, tools, declared_tools, tags,
    native_plugin, latest_version, latest_ref, status, created_at, updated_at, refreshed_at)
    SELECT id, catalog_id, name, source, description, license, tools, declared_tools, tags,
    native_plugin, latest_version, latest_ref, status, created_at, updated_at, updated_at FROM packages;
  DROP TABLE packages;
  ALTER TABLE packages_v3 RENAME TO packages;
  CREATE INDEX idx_packages_catalog ON packages(catalog_id);
  CREATE INDEX idx_packages_owner ON packages(owner_user_id);

  ALTER TABLE package_versions ADD COLUMN readme TEXT;

  CREATE TABLE reports (
    id INTEGER PRIMARY KEY,
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    reason TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','dismissed','actioned')),
    created_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE INDEX idx_reports_status ON reports(status);
  `,
  // 4: GitHub stars and their history (trends), ratings and reviews, collections by profession.
  `
  ALTER TABLE packages ADD COLUMN github_stars INTEGER;
  ALTER TABLE packages ADD COLUMN github_stars_at TEXT;
  CREATE TABLE package_star_history (
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    stars INTEGER NOT NULL,
    PRIMARY KEY (package_id, day)
  );

  CREATE TABLE reviews (
    id INTEGER PRIMARY KEY,
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    body TEXT NOT NULL DEFAULT '',
    version TEXT,
    hidden INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (package_id, user_id)
  );
  CREATE INDEX idx_reviews_package ON reviews(package_id, hidden);
  ALTER TABLE reports ADD COLUMN review_id INTEGER REFERENCES reviews(id) ON DELETE CASCADE;

  CREATE TABLE collections (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    translations TEXT NOT NULL DEFAULT '{}',
    icon TEXT NOT NULL DEFAULT 'sparkles',
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE collection_packages (
    collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (collection_id, package_id)
  );
  CREATE INDEX idx_collection_packages_package ON collection_packages(package_id);
  `,
  // 5: anonymous install counts, one total per package, day and tool (nothing about who installed).
  `
  CREATE TABLE package_installs (
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    tool TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (package_id, day, tool)
  );
  `,
  // 6: ten new tools (ahub 0.4.0). A package whose tools were inferred (none stated by its publisher)
  // was compatible with every tool supported then: it becomes compatible with the new ones too.
  `
  UPDATE packages
    SET tools = '["claude","codex","copilot","cursor","opencode","antigravity","codebuddy","deepseek","gemini","kimi","mistral","qoder","qwen","trae","zcode"]'
    WHERE declared_tools IS NULL AND tools = '["claude","codex","copilot","cursor","opencode"]';
  `,
  // 7: descriptions in the languages of the site. A translation keeps the hash of the text it was
  // made from: once the package changes its description, the stale translation is no longer served.
  `
  CREATE TABLE package_descriptions (
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    locale TEXT NOT NULL,
    text TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (package_id, locale)
  );
  `,
  // 8: Junie, the coding agent of JetBrains (ahub 0.5.0). Packages whose tools were inferred
  // become compatible with it, as in migration 6.
  `
  UPDATE packages
    SET tools = '["claude","codex","copilot","cursor","opencode","antigravity","codebuddy","deepseek","gemini","junie","kimi","mistral","qoder","qwen","trae","zcode"]'
    WHERE declared_tools IS NULL
      AND tools = '["claude","codex","copilot","cursor","opencode","antigravity","codebuddy","deepseek","gemini","kimi","mistral","qoder","qwen","trae","zcode"]';
  `,
  // 9: Examples of requests a package answers ("What you can ask it"), in the languages of the site.
  `
  CREATE TABLE package_examples (
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    locale TEXT NOT NULL,
    position INTEGER NOT NULL,
    text TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (package_id, locale, position)
  );
  `,
  // 10: Clear names of a package ("Create and edit Word documents" for docx), in the languages of the site.
  `
  CREATE TABLE package_titles (
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    locale TEXT NOT NULL,
    text TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (package_id, locale)
  );
  `,
  // 11: Number of the GitHub repository of a package, and of another one found since at its address.
  `
  ALTER TABLE packages ADD COLUMN github_repo_id INTEGER;
  ALTER TABLE packages ADD COLUMN github_repo_other INTEGER;
  `,
  // 12: The text a translation was made from, to tell a change of a few words from another description.
  // A translation already stale keeps null: the text it was made from is gone.
  `
  ALTER TABLE package_descriptions ADD COLUMN source_text TEXT;
  UPDATE package_descriptions SET source_text = (
    SELECT COALESCE(p.custom_description, p.description) FROM packages p
    WHERE p.id = package_id AND text_hash(COALESCE(p.custom_description, p.description)) = source_hash
  );
  `,
  // 13: A collection as a choice: what each package is for there, and whether the collection takes it
  // unless told otherwise. The packages of the collections made before are all taken.
  `
  ALTER TABLE collections ADD COLUMN family TEXT;
  ALTER TABLE collection_packages ADD COLUMN kind TEXT NOT NULL DEFAULT 'task';
  ALTER TABLE collection_packages ADD COLUMN selected INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE collection_packages ADD COLUMN connections INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE collection_packages ADD COLUMN brand TEXT;
  ALTER TABLE collection_packages ADD COLUMN labels TEXT NOT NULL DEFAULT '{}';
  `,
  // 14: Private spaces of companies: the repositories they link, the extensions found in them, their
  // people. Kept apart from the catalogs: no route of the public catalog reads these tables.
  // AUTOINCREMENT: the number of something deleted is never given to something else, which a reading
  // under way or a page left open would take for it.
  `
  CREATE TABLE spaces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE space_members (
    space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('admin','member')),
    joined_at TEXT NOT NULL,
    PRIMARY KEY (space_id, user_id)
  );
  CREATE INDEX idx_space_members_user ON space_members(user_id);
  CREATE TABLE space_invitations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('admin','member')),
    note TEXT,
    login TEXT COLLATE NOCASE,
    created_by INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE space_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    base TEXT NOT NULL,
    path TEXT NOT NULL,
    sealed_key TEXT NOT NULL,
    key_can_write INTEGER,
    key_expires_at TEXT,
    linked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    github_login TEXT,
    new_audience TEXT NOT NULL CHECK (new_audience IN ('admins','teams','everyone')),
    problem TEXT,
    truncated INTEGER NOT NULL DEFAULT 0,
    read_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (space_id, base, path)
  );
  CREATE TABLE space_repositories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id INTEGER NOT NULL REFERENCES space_sources(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    host_id INTEGER,
    web_url TEXT NOT NULL,
    commit_sha TEXT,
    reader INTEGER,
    problem TEXT,
    unread TEXT NOT NULL DEFAULT '[]',
    truncated INTEGER NOT NULL DEFAULT 0,
    read_at TEXT,
    UNIQUE (source_id, path)
  );
  CREATE TABLE space_extensions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repository_id INTEGER NOT NULL REFERENCES space_repositories(id) ON DELETE CASCADE,
    folder TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    license TEXT,
    version TEXT,
    tools TEXT NOT NULL,
    native_plugin INTEGER NOT NULL,
    summary TEXT NOT NULL,
    files TEXT NOT NULL,
    findings TEXT NOT NULL,
    scan_blocked INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    audience TEXT NOT NULL CHECK (audience IN ('admins','teams','everyone')),
    found_at TEXT NOT NULL,
    changed_at TEXT NOT NULL,
    UNIQUE (repository_id, folder)
  );
  CREATE TABLE space_teams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    created_at TEXT NOT NULL,
    UNIQUE (space_id, name),
    UNIQUE (id, space_id)
  );
  -- The space is written again here, so that the database itself refuses in a team someone who is not
  -- in its space, and takes out of the teams whoever leaves the space.
  CREATE TABLE space_team_members (
    team_id INTEGER NOT NULL,
    space_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    PRIMARY KEY (team_id, user_id),
    FOREIGN KEY (team_id, space_id) REFERENCES space_teams(id, space_id) ON DELETE CASCADE,
    FOREIGN KEY (space_id, user_id) REFERENCES space_members(space_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX idx_space_team_members_user ON space_team_members(space_id, user_id);
  CREATE TABLE space_extension_teams (
    extension_id INTEGER NOT NULL REFERENCES space_extensions(id) ON DELETE CASCADE,
    team_id INTEGER NOT NULL REFERENCES space_teams(id) ON DELETE CASCADE,
    PRIMARY KEY (extension_id, team_id)
  );
  CREATE INDEX idx_space_extension_teams_team ON space_extension_teams(team_id);
  CREATE TABLE space_source_teams (
    source_id INTEGER NOT NULL REFERENCES space_sources(id) ON DELETE CASCADE,
    team_id INTEGER NOT NULL REFERENCES space_teams(id) ON DELETE CASCADE,
    PRIMARY KEY (source_id, team_id)
  );
  -- What a link found in a repository was erased, with who saw it. If this source finds the repository
  -- again, its extensions are for the administrators alone until someone decides, whatever the source says.
  CREATE TABLE space_erased_repositories (
    source_id INTEGER NOT NULL REFERENCES space_sources(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    host_id INTEGER,
    PRIMARY KEY (source_id, path)
  );
  CREATE TABLE space_invitation_teams (
    invitation_id INTEGER NOT NULL REFERENCES space_invitations(id) ON DELETE CASCADE,
    team_id INTEGER NOT NULL REFERENCES space_teams(id) ON DELETE CASCADE,
    PRIMARY KEY (invitation_id, team_id)
  );
  `,
  // 15: What a space lets its people install from the public catalog, the same for everyone or not from
  // one team to another (null: like the space), and the extensions it has accepted one by one.
  `
  ALTER TABLE spaces ADD COLUMN public_catalog TEXT NOT NULL DEFAULT 'everything'
    CHECK (public_catalog IN ('everything','accepted','nothing'));
  ALTER TABLE space_teams ADD COLUMN public_catalog TEXT
    CHECK (public_catalog IN ('everything','accepted','nothing'));
  CREATE TABLE space_accepted_packages (
    space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    accepted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    accepted_at TEXT NOT NULL,
    PRIMARY KEY (space_id, package_id)
  );
  `,
  // 16: A server installed by a company: its people come from its directory, all in one space, and a team
  // can be a group of that directory. The groups are those of the last sign-in of each person.
  `
  ALTER TABLE users ADD COLUMN directory_id TEXT;
  ALTER TABLE users ADD COLUMN directory_seen_at TEXT;
  ALTER TABLE users ADD COLUMN directory_until TEXT;
  CREATE UNIQUE INDEX idx_users_directory ON users(directory_id) WHERE directory_id IS NOT NULL;
  ALTER TABLE spaces ADD COLUMN company INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX idx_spaces_company ON spaces(company) WHERE company = 1;
  ALTER TABLE space_teams ADD COLUMN directory_group TEXT;
  CREATE TABLE user_groups (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    PRIMARY KEY (user_id, name)
  );
  `,
  // 17: The text of a file is kept once, compressed, whatever the number of versions that hold it: from one
  // version to the next nearly nothing changes, and the ten versions of a package were ten copies of it.
  // A text goes away with the last file that uses it, however that file is erased.
  `
  CREATE TABLE file_texts (
    id INTEGER PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    content BLOB NOT NULL
  );
  INSERT INTO file_texts (sha256, content)
    SELECT sha256, pack_text(content) FROM package_files
    WHERE id IN (SELECT MIN(id) FROM package_files WHERE content IS NOT NULL GROUP BY sha256);
  CREATE TABLE package_files_v17 (
    id INTEGER PRIMARY KEY,
    version_id INTEGER NOT NULL REFERENCES package_versions(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    text_id INTEGER REFERENCES file_texts(id),
    UNIQUE (version_id, path)
  );
  INSERT INTO package_files_v17 (id, version_id, path, size, sha256, text_id)
    SELECT f.id, f.version_id, f.path, f.size, f.sha256, t.id
    FROM package_files f LEFT JOIN file_texts t ON f.content IS NOT NULL AND t.sha256 = f.sha256;
  DROP TABLE package_files;
  ALTER TABLE package_files_v17 RENAME TO package_files;
  CREATE INDEX idx_files_text ON package_files(text_id);
  CREATE TRIGGER file_text_unused_after_delete AFTER DELETE ON package_files WHEN OLD.text_id IS NOT NULL
  BEGIN
    DELETE FROM file_texts WHERE id = OLD.text_id
      AND NOT EXISTS (SELECT 1 FROM package_files WHERE text_id = OLD.text_id);
  END;
  CREATE TRIGGER file_text_unused_after_update AFTER UPDATE OF text_id ON package_files
    WHEN OLD.text_id IS NOT NULL AND OLD.text_id IS NOT NEW.text_id
  BEGIN
    DELETE FROM file_texts WHERE id = OLD.text_id
      AND NOT EXISTS (SELECT 1 FROM package_files WHERE text_id = OLD.text_id);
  END;
  `,
  // 18: Sign-in with a work account (Google Workspace, Microsoft Entra ID) on a server for everyone. The
  // account of someone is `directory_id`, as in migration 16; `work_company` is the company that manages it.
  // A space can have a door for one company, and an invitation can be for one address. Who was shown out of a
  // space does not come back by its door, not even with a new account: only a hash of who it was is kept.
  `
  ALTER TABLE users ADD COLUMN work_company TEXT;
  ALTER TABLE users ADD COLUMN work_company_name TEXT;
  ALTER TABLE users ADD COLUMN work_email TEXT;
  ALTER TABLE users ADD COLUMN work_email_checked INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE spaces ADD COLUMN door_company TEXT;
  ALTER TABLE spaces ADD COLUMN door_company_name TEXT;
  ALTER TABLE space_members ADD COLUMN door_company TEXT;
  ALTER TABLE space_invitations ADD COLUMN email TEXT COLLATE NOCASE;
  CREATE TABLE space_shown_out (
    space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
    person TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (space_id, person)
  );
  `,
  // 19: What the visitors of the site do, in totals per day (`AGENTECA_VISIT_COUNTS`). `kind`: `visitor`,
  // `page` (`page`), `click` (`name` of the button, on `page`) or `from` (`name` of the site they come from).
  `
  CREATE TABLE site_counts (
    day TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('visitor','page','click','from')),
    name TEXT NOT NULL,
    page TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, kind, name, page)
  ) WITHOUT ROWID;
  `,
  // 20: Two more kinds in the totals of the site: `language` (`name`: two letters, once a day and visitor)
  // and `missed`, the searches that find nothing, without their words. `package_outcomes`: the
  // installations that failed (`outcome`: the reason) and the removals (`removed`); an empty `tool` was not
  // known. `extension_requests`: the words that people choose to send after a search that found nothing.
  `
  CREATE TABLE site_counts_new (
    day TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('visitor','page','click','from','language','missed')),
    name TEXT NOT NULL,
    page TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, kind, name, page)
  ) WITHOUT ROWID;
  INSERT INTO site_counts_new SELECT day, kind, name, page, count FROM site_counts;
  DROP TABLE site_counts;
  ALTER TABLE site_counts_new RENAME TO site_counts;
  CREATE TABLE package_outcomes (
    day TEXT NOT NULL,
    package_id INTEGER NOT NULL REFERENCES packages(id) ON DELETE CASCADE,
    tool TEXT NOT NULL,
    outcome TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, package_id, tool, outcome)
  ) WITHOUT ROWID;
  CREATE INDEX package_outcomes_package ON package_outcomes (package_id);
  CREATE TABLE extension_requests (
    day TEXT NOT NULL,
    words TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, words)
  ) WITHOUT ROWID;
  `,
  // 21: The other assistants, `agent-skills` (ahub 0.18.0): they get what DeepSeek Harness gets, the skills,
  // and the agents and commands turned into skills. Declared tools stay as their author wrote them.
  `
  UPDATE packages SET tools = json_insert(tools, '$[#]', 'agent-skills')
    WHERE declared_tools IS NULL AND EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'deepseek');
  UPDATE space_extensions SET tools = json_insert(tools, '$[#]', 'agent-skills')
    WHERE EXISTS (SELECT 1 FROM json_each(tools) WHERE value = 'deepseek');
  `,
  // 22: A package taken down for the safety of the people who have it: since when they are told (`ahub audit`).
  'ALTER TABLE packages ADD COLUMN withdrawn_at TEXT',

  // 23: The applications that take the skills of a package as ZIP files, once an editor has looked at them.
  "ALTER TABLE packages ADD COLUMN chat_apps TEXT NOT NULL DEFAULT '[]'",

  // 24: What people would like their assistant to help with (`wishes.ts`). `same`: the sentence without its
  // capitals, so that it is there once. `packages`: JSON array, the answer. Nothing says who wrote it.
  `
  CREATE TABLE wishes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    words TEXT NOT NULL,
    same TEXT NOT NULL UNIQUE,
    language TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','shown')),
    packages TEXT NOT NULL DEFAULT '[]',
    votes INTEGER NOT NULL DEFAULT 1,
    day TEXT NOT NULL,
    answered_day TEXT
  );
  `,
];

/**
 * Makes the file as small as what it holds, when a migration has left more than a quarter of it empty.
 * It needs room for a second copy: without it, the file keeps its size and the empty part serves later.
 */
function shrink(db: Db): void {
  const pages = (name: string): number => db.pragma(name, { simple: true }) as number;
  if (pages('freelist_count') * 4 < pages('page_count')) return;
  try {
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (e) {
    if (!(e instanceof Database.SqliteError)) throw e;
    process.stderr.write(`the database could not be made smaller, which does no harm: ${e.message}\n`);
  }
}

/** Opens the database (file or `:memory:`) and applies the missing migrations. */
export function openDb(file: string): Db {
  const db = new Database(file);
  // Used by migration 12.
  db.function('text_hash', { deterministic: true }, (text) =>
    typeof text === 'string' ? textHash(text) : null,
  );
  // Used by migration 17.
  db.function('pack_text', { deterministic: true }, (text) =>
    typeof text === 'string' ? packText(text) : null,
  );
  db.pragma('journal_mode = WAL');
  // Off while migrating: a table rebuild drops and renames a table that others reference
  // (procedure recommended by SQLite). The references are checked before switching it back on.
  db.pragma('foreign_keys = OFF');
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
  );
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as {
    v: number;
  };
  for (let i = row.v; i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[i]!);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        i + 1,
        new Date().toISOString(),
      );
    })();
  }
  if (row.v < MIGRATIONS.length) shrink(db);
  const broken = db.pragma('foreign_key_check') as unknown[];
  if (broken.length > 0) throw new Error(`database references are inconsistent: ${JSON.stringify(broken)}`);
  db.pragma('foreign_keys = ON');
  return db;
}

export interface CatalogRow {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  visibility: 'public' | 'private';
  created_at: string;
}

export interface PackageRow {
  id: number;
  catalog_id: number;
  name: string;
  source: string;
  description: string | null;
  license: string | null;
  tools: string;
  /** Tools stated by the publisher (JSON array), or null when they are inferred from the package. */
  declared_tools: string | null;
  /** Description written by the maintainer, shown instead of the one of the manifest. */
  custom_description: string | null;
  tags: string;
  native_plugin: number;
  latest_version: string | null;
  latest_ref: string | null;
  status: PackageStatus;
  /** Why the package was removed by a moderator, or blocked by the scan. */
  status_reason: string | null;
  /** Since when the people who installed it are advised to remove it; null when nothing is said to them. */
  withdrawn_at: string | null;
  /** Applications chosen by an editor that take its skills as ZIP files (JSON array, `ChatApp`). */
  chat_apps: string;
  /** Account that added the package (null for packages added before accounts existed, or deleted accounts). */
  owner_user_id: number | null;
  featured: number;
  refreshed_at: string | null;
  /** Stars of the GitHub repository at the last check (null: not on GitHub, or not checked yet). */
  github_stars: number | null;
  github_stars_at: string | null;
  /** Number GitHub gave to the repository that was added (null: not on GitHub, or not known yet). */
  github_repo_id: number | null;
  /** Number of the repository found since at the same address, when it is another one. */
  github_repo_other: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * `published`: visible to everyone who can read the catalog. `pending`: waiting for a validation
 * (premium publication workflow). `blocked`: no version passes the security scan. `removed`: taken
 * down by a moderator. Only the latter three are hidden from readers.
 */
export type PackageStatus = 'published' | 'pending' | 'blocked' | 'removed';

export interface ReportRow {
  id: number;
  package_id: number;
  user_id: number | null;
  reason: string;
  details: string;
  status: 'open' | 'dismissed' | 'actioned';
  created_at: string;
  closed_at: string | null;
  /** Set when the report is about a review of the package rather than the package itself. */
  review_id: number | null;
}

export interface ReviewRow {
  id: number;
  package_id: number;
  user_id: number;
  rating: number;
  body: string;
  /** Latest version of the package when the review was written. */
  version: string | null;
  /** Hidden by a moderator: only its author and the moderators still see it. */
  hidden: number;
  created_at: string;
  updated_at: string;
}

export interface CollectionRow {
  id: number;
  slug: string;
  title: string;
  description: string;
  /** JSON object: language code → { title, description }. */
  translations: string;
  icon: string;
  position: number;
  /** Group of professions it belongs to, when it has one. */
  family: string | null;
  created_at: string;
  updated_at: string;
}

/** A package in a collection. */
export interface CollectionPackageRow {
  collection_id: number;
  package_id: number;
  position: number;
  kind: 'task' | 'app';
  /** 1: installed with the collection; 0: only offered. */
  selected: number;
  /** 0: installed from the collection without the online services it would connect by itself. */
  connections: number;
  /** Name of the software, for an `app`. */
  brand: string | null;
  /** JSON object: language code → the task in a few words, or what the software is for. */
  labels: string;
}

export interface VersionRow {
  id: number;
  package_id: number;
  version: string;
  ref: string;
  commit_sha: string | null;
  tree_sha256: string | null;
  summary: string;
  scan_blocked: number;
  findings: string;
  indexed_at: string;
  readme: string | null;
}

export interface FileRow {
  id: number;
  version_id: number;
  path: string;
  size: number;
  /** Of its text; of its path and size when it has none (binary or too large). */
  sha256: string;
  /** Its text, in `file_texts`. */
  text_id: number | null;
}

/** A file with its text, compressed: see `unpackText`. */
export interface FileTextRow extends FileRow {
  content: Buffer | null;
}

export interface UserRow {
  id: number;
  /** For a GitHub account, its GitHub no-reply address: Agenteca never asks for a real address. */
  email: string;
  /** `!github` for an account that signs in with GitHub only, `!directory` with that of its company. */
  password_hash: string;
  role: 'admin' | 'editor' | 'reader';
  created_at: string;
  github_id: number | null;
  github_login: string | null;
  display_name: string | null;
  avatar_url: string | null;
  /** Who it is in the directory of their company, and when it last recognised the person… */
  directory_id: string | null;
  directory_seen_at: string | null;
  /** …and until when what it said is taken as true: nothing opens to this account after that. */
  directory_until: string | null;
  /** For a work account of Google or Microsoft, the company that manages it (`google:acme.com`)… */
  work_company: string | null;
  /** …in words, to show only. */
  work_company_name: string | null;
  /** Its address, as the directory gives it: to show, and to recognise someone only when `checked` is 1. */
  work_email: string | null;
  work_email_checked: number;
}

/** Private space of a company. */
export interface SpaceRow {
  id: number;
  slug: string;
  name: string;
  /** What its people can install from the public catalog, unless one of their teams has its own rule. */
  public_catalog: CatalogRule;
  created_by: number | null;
  created_at: string;
  /** 1: the space of the company that installed this server, whose people come from its directory. */
  company: number;
  /** The company whose people join by themselves (`google:acme.com`), and its name; null: nobody does. */
  door_company: string | null;
  door_company_name: string | null;
}

/** What people can install from the public catalog: all of it, what their space has accepted, or nothing. */
export type CatalogRule = 'everything' | 'accepted' | 'nothing';

/** `admin`: links repositories, chooses what is shown, invites. `member`: sees what is shown. */
export type SpaceRole = 'admin' | 'member';

/** Who sees an extension of a space: its administrators only, some of its teams too, or everyone in it. */
export type SpaceAudience = 'admins' | 'teams' | 'everyone';

export interface SpaceInvitationRow {
  id: number;
  space_id: number;
  /** Only the hash of the link is kept: it is shown once, when it is made. */
  token_hash: string;
  role: SpaceRole;
  /** Who it is for, in the words of the person who made it. */
  note: string | null;
  /** GitHub login of the only person who can use it; without it nor `email`, whoever has the link can. */
  login: string | null;
  /** Address of the work account of the only person who can use it. */
  email: string | null;
  created_by: number | null;
  created_at: string;
  expires_at: string;
}

/** A repository, or a group of repositories, that a space reads. */
export interface SpaceSourceRow {
  id: number;
  space_id: number;
  kind: 'github' | 'gitlab' | 'bitbucket' | 'bitbucket-server';
  base: string;
  path: string;
  /** Reading key, or what stands for it on GitHub (`GitHubLink`), encrypted (see `SecretBox`). */
  sealed_key: string;
  /** Null when the host does not say. */
  key_can_write: number | null;
  key_expires_at: string | null;
  /** Who linked it. GitHub is read only for as long as this person manages the space. */
  linked_by: number | null;
  /** Their GitHub login, for GitHub only. */
  github_login: string | null;
  /** Who sees at once the extensions found from now on (`teams`: those of `space_source_teams`). */
  new_audience: SpaceAudience;
  /** Why the last reading failed (`SourceProblem`). */
  problem: string | null;
  truncated: number;
  read_at: string | null;
  created_at: string;
}

export interface SpaceRepositoryRow {
  id: number;
  source_id: number;
  path: string;
  /** Its number on GitHub, which stays when its name changes. */
  host_id: number | null;
  web_url: string;
  /** Commit read last. */
  commit_sha: string | null;
  /** Version of the reading rules used: another one reads the same commit again. */
  reader: number | null;
  problem: string | null;
  /** JSON array: folders that look like an extension and could not be read. */
  unread: string;
  truncated: number;
  read_at: string | null;
}

export interface SpaceExtensionRow {
  id: number;
  repository_id: number;
  folder: string;
  name: string;
  description: string | null;
  license: string | null;
  version: string | null;
  tools: string;
  native_plugin: number;
  summary: string;
  files: string;
  findings: string;
  scan_blocked: number;
  fingerprint: string;
  /** `teams`: those of `space_extension_teams`. Always `admins` when the security scan blocks it. */
  audience: SpaceAudience;
  found_at: string;
  changed_at: string;
}
