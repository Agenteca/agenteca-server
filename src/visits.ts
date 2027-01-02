/**
 * What the visitors of the site do, in totals per day: how many they are, the pages they see, the
 * buttons they use, the sites they come from, the language of their browser, and how many searches find
 * nothing. Nothing about a person is stored, nothing is written on
 * their computer, and no line says what one visitor did: there are only totals.
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { Db } from './db.js';
import { forgetOldWishes } from './wishes.js';
import { outcomeReport, type OutcomeReport } from './outcomes.js';
import { requestReport } from './requests.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Two years, as the privacy page of the site says. */
const KEPT_DAYS = 730;
/** One year for the words that people chose to send. */
const REQUESTS_KEPT_DAYS = 365;

const day = (d: Date): string => d.toISOString().slice(0, 10);

/** The buttons and links that are counted. A page sends the name, never what was typed or read. */
export const CLICKS = [
  'account',
  'assistant-directory',
  'copy',
  'download-linux',
  'download-windows',
  'github',
  'install',
  'open-app',
  'open-vscode',
  'other-site',
  'search',
  'select',
  'share',
  'store-jetbrains',
  'store-vscode',
] as const;
export type Click = (typeof CLICKS)[number];

/** The pages that have the same address for everyone. The private spaces count as one page. */
const PAGES = new Set([
  '/',
  '/collections',
  '/compatibility',
  '/download',
  '/guide',
  '/legal',
  '/mcp',
  '/privacy',
  '/publish',
  '/requests',
  '/selection',
  '/skills/claude',
  '/skills/gemini',
  '/spaces',
  '/support',
  '/tech',
  '/terms',
]);

/**
 * The page that is counted for an address of the site; nothing for the pages of an account, those of a
 * space beyond the first one, and the addresses that do not exist. `listed` gives the number of a public
 * package, from its number or its name: its visits are counted under the number whichever the address has.
 */
export function countedPage(
  db: Db,
  address: string,
  listed: (asked: number | string) => number | undefined,
): string | undefined {
  const page = address.length > 1 ? address.replace(/\/+$/, '') : address;
  if (PAGES.has(page)) return page;
  const asked = /^\/packages\/([a-z0-9][a-z0-9._-]{0,99})$/.exec(page)?.[1];
  if (asked) {
    const id = listed(/^\d+$/.test(asked) ? Number(asked) : asked);
    return id === undefined ? undefined : `/packages/${id}`;
  }
  const slug = /^\/collections\/([a-z0-9-]{1,64})$/.exec(page)?.[1];
  if (slug) return db.prepare('SELECT 1 FROM collections WHERE slug = ?').get(slug) ? page : undefined;
  return /^\/authors\/[^/]{1,200}$/.test(page) ? '/authors' : undefined;
}

/** The site a visitor comes from: its name alone, not the page. */
export function siteName(host: string | undefined): string | undefined {
  const name = host?.toLowerCase().replace(/^www\./, '');
  return name && name.length <= 80 && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name) ? name : undefined;
}

const languages = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
/** The two letters of a language that exists; its region is left out. */
export function languageOf(tag: string | undefined): string | undefined {
  const code = /^[a-z]{2}(?=$|-)/i.exec(tag ?? '')?.[0].toLowerCase();
  return code && languages.of(code) ? code : undefined;
}

/** Programs that read the site by themselves, and say so. */
const PROGRAMS = /bot\b|bot[/;]|crawl|spider|slurp|headless|lighthouse|preview|monitor|python|curl|wget/i;
export const isProgram = (agent: string | undefined): boolean => !agent || PROGRAMS.test(agent);

/**
 * Tells a visitor who comes for the first time today, and stops one who sends too much. Everything
 * stays in memory and is forgotten at the end of the day; visitors are only known by a keyed hash whose
 * key changes every day, so neither their address nor their browser is ever kept.
 */
export class VisitGuard {
  private today = '';
  private key = randomBytes(32);
  private readonly sent = new Map<string, number>();

  constructor(
    private readonly perVisitorPerDay = 500,
    /** Beyond this many visitors in a day, the new ones are not counted (flood). */
    private readonly maxVisitors = 200_000,
  ) {}

  /** `new`: first time today; `known`: already counted; undefined: not to be counted. */
  accept(address: string, agent: string, now = new Date()): 'new' | 'known' | undefined {
    const d = day(now);
    if (d !== this.today) {
      this.today = d;
      this.key = randomBytes(32);
      this.sent.clear();
    }
    const who = createHmac('sha256', this.key).update(`${address}\n${agent}`).digest('base64url');
    const n = this.sent.get(who) ?? 0;
    if (n >= this.perVisitorPerDay || (n === 0 && this.sent.size >= this.maxVisitors)) return undefined;
    this.sent.set(who, n + 1);
    return n === 0 ? 'new' : 'known';
  }
}

type Kind = 'visitor' | 'page' | 'click' | 'from' | 'language' | 'missed';
/** Sites counted in a day: beyond, someone is inventing them. */
const SITES_PER_DAY = 300;

function add(db: Db, today: string, kind: Kind, name = '', page = ''): void {
  db.prepare(
    'INSERT INTO site_counts (day, kind, name, page, count) VALUES (?, ?, ?, ?, 1) ON CONFLICT (day, kind, name, page) DO UPDATE SET count = count + 1',
  ).run(today, kind, name, page);
}

/**
 * Erases the totals that are too old. Called for the first page of each visitor, and at each round of the
 * catalog: the words of a request leave in time even when nobody comes.
 */
export function forgetOldCounts(db: Db, now = new Date()): void {
  const before = (days: number): string => day(new Date(now.getTime() - days * DAY_MS));
  for (const table of ['site_counts', 'package_outcomes'])
    db.prepare(`DELETE FROM ${table} WHERE day < ?`).run(before(KEPT_DAYS));
  db.prepare('DELETE FROM extension_requests WHERE day < ?').run(before(REQUESTS_KEPT_DAYS));
  forgetOldWishes(db, now);
}

/** Adds what a page has sent to the totals of the day. */
export function recordVisit(
  db: Db,
  visit: {
    page: string;
    click?: Click | undefined;
    from?: string | undefined;
    /** The page shows a search that found nothing, or nothing that has all its words. */
    missed?: boolean | undefined;
    language?: string | undefined;
    first: boolean;
  },
  now = new Date(),
): void {
  const today = day(now);
  db.transaction(() => {
    if (visit.first) {
      add(db, today, 'visitor');
      if (visit.language) add(db, today, 'language', visit.language);
      forgetOldCounts(db, now);
    }
    if (visit.click) return add(db, today, 'click', visit.click, visit.page);
    add(db, today, 'page', '', visit.page);
    if (visit.missed) add(db, today, 'missed');
    if (!visit.from) return;
    const known = db
      .prepare("SELECT COUNT(*) AS n, SUM(name = ?) AS seen FROM site_counts WHERE day = ? AND kind = 'from'")
      .get(visit.from, today) as { n: number; seen: number | null };
    if (known.seen || known.n < SITES_PER_DAY) add(db, today, 'from', visit.from);
  })();
}

export interface VisitReport extends OutcomeReport {
  /** One line per day, the oldest first, also for the days without a visit. */
  days: Array<{
    day: string;
    visitors: number;
    pages: number;
    clicks: number;
    installs: number;
    missed: number;
    /** The steps from the site to an install: the home page, the pages of extensions, the buttons that install. */
    home: number;
    extensions: number;
    installClicks: number;
  }>;
  pages: Array<{ page: string; name: string | null; count: number }>;
  clicks: Array<{ click: string; count: number }>;
  /** Where the buttons that install were used. */
  installClicks: Array<{ page: string; name: string | null; count: number }>;
  from: Array<{ site: string; count: number }>;
  languages: Array<{ language: string; count: number }>;
  /** What people asked for after a search that found nothing. */
  requests: Array<{ words: string; count: number; lastDay: string }>;
  installs: Array<{ page: string; name: string | null; count: number }>;
  tools: Array<{ tool: string; count: number }>;
  accounts: { total: number; recent: number };
  spaces: { total: number; recent: number };
}

/** The buttons that lead to an install. */
const INSTALLS = "name IN ('install', 'open-app', 'open-vscode')";

/** The totals of the last days, for the administrators. */
export function visitReport(db: Db, days: number, now = new Date()): VisitReport {
  const first = day(new Date(now.getTime() - (days - 1) * DAY_MS));
  const all = <T>(sql: string, ...values: unknown[]): T[] => db.prepare(sql).all(...values) as T[];
  const perDay = new Map<string, VisitReport['days'][number]>();
  for (let i = 0; i < days; i++) {
    const d = day(new Date(now.getTime() - (days - 1 - i) * DAY_MS));
    perDay.set(d, {
      day: d,
      visitors: 0,
      pages: 0,
      clicks: 0,
      installs: 0,
      missed: 0,
      home: 0,
      extensions: 0,
      installClicks: 0,
    });
  }
  const column = { visitor: 'visitors', page: 'pages', click: 'clicks', missed: 'missed' } as const;
  for (const r of all<{ day: string; kind: keyof typeof column; n: number }>(
    "SELECT day, kind, SUM(count) AS n FROM site_counts WHERE day >= ? AND kind IN ('visitor','page','click','missed') GROUP BY day, kind",
    first,
  )) {
    const line = perDay.get(r.day);
    if (line) line[column[r.kind]] = r.n;
  }
  for (const { day: d, ...steps } of all<{
    day: string;
    home: number;
    extensions: number;
    installClicks: number;
  }>(
    `SELECT day, COALESCE(SUM(CASE WHEN kind = 'page' AND page = '/' THEN count END), 0) AS home,
       COALESCE(SUM(CASE WHEN kind = 'page' AND page LIKE '/packages/%' THEN count END), 0) AS extensions,
       COALESCE(SUM(CASE WHEN kind = 'click' AND ${INSTALLS} THEN count END), 0) AS installClicks
     FROM site_counts WHERE day >= ? GROUP BY day`,
    first,
  )) {
    const line = perDay.get(d);
    if (line) Object.assign(line, steps);
  }
  for (const r of all<{ day: string; n: number }>(
    'SELECT day, SUM(count) AS n FROM package_installs WHERE day >= ? GROUP BY day',
    first,
  )) {
    const line = perDay.get(r.day);
    if (line) line.installs = r.n;
  }
  const nameOf = db.prepare('SELECT name FROM packages WHERE id = ?');
  const named = (rows: Array<{ page: string; count: number }>) =>
    rows.map(({ page, count }) => {
      const id = /^\/packages\/(\d+)$/.exec(page)?.[1];
      const known = id ? (nameOf.get(Number(id)) as { name: string } | undefined) : undefined;
      return { page, name: known?.name ?? null, count };
    });
  const total = (table: 'users' | 'spaces'): { total: number; recent: number } =>
    db
      .prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(created_at >= ?), 0) AS recent FROM ${table}`)
      .get(first) as { total: number; recent: number };
  return {
    days: [...perDay.values()],
    pages: named(
      all(
        "SELECT page, SUM(count) AS count FROM site_counts WHERE day >= ? AND kind = 'page' GROUP BY page ORDER BY count DESC, page LIMIT 30",
        first,
      ),
    ),
    clicks: all(
      "SELECT name AS click, SUM(count) AS count FROM site_counts WHERE day >= ? AND kind = 'click' GROUP BY name ORDER BY count DESC, name",
      first,
    ),
    installClicks: named(
      all(
        `SELECT page, SUM(count) AS count FROM site_counts WHERE day >= ? AND kind = 'click' AND ${INSTALLS} GROUP BY page ORDER BY count DESC, page LIMIT 20`,
        first,
      ),
    ),
    from: all(
      "SELECT name AS site, SUM(count) AS count FROM site_counts WHERE day >= ? AND kind = 'from' GROUP BY name ORDER BY count DESC, name LIMIT 30",
      first,
    ),
    languages: all(
      "SELECT name AS language, SUM(count) AS count FROM site_counts WHERE day >= ? AND kind = 'language' GROUP BY name ORDER BY count DESC, name LIMIT 30",
      first,
    ),
    requests: requestReport(db, first),
    ...outcomeReport(db, first),
    installs: named(
      all(
        "SELECT '/packages/' || package_id AS page, SUM(count) AS count FROM package_installs WHERE day >= ? GROUP BY package_id ORDER BY count DESC, package_id LIMIT 20",
        first,
      ),
    ),
    tools: all(
      'SELECT tool, SUM(count) AS count FROM package_installs WHERE day >= ? GROUP BY tool ORDER BY count DESC, tool',
      first,
    ),
    accounts: total('users'),
    spaces: total('spaces'),
  };
}
