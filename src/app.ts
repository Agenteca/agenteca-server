import { createHash } from 'node:crypto';
import { type Catalog, exportMarketplace, type MarketplaceFormat } from '@agenteca/core';
import { handleMcpRequest } from './mcp.js';
import { OPENCODE_HUB_SKILL } from './opencode-skill.js';
import { badgeSvg, packageBadge } from './badge.js';
import { qualityOf } from './quality.js';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { Memory } from './memory.js';
import {
  correct,
  isPartial,
  keeper,
  type Match,
  matchAll,
  parseQuery,
  type ReadyDoc,
  readyDoc,
  SearchIndex,
  weigh,
} from './search.js';
import { ChatAppSchema, chatAppRefusal, chatAppsOf, skillZip } from './skill-zip.js';
import { unpackText } from './texts.js';
import { network, Throttle } from './throttle.js';
import { stillTranslates, textHash, type TranslatedFrom } from './translation.js';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import {
  bearerToken,
  createUser,
  hashToken,
  issueToken,
  toUser,
  upsertGitHubUser,
  userFromToken,
  verifyPassword,
} from './auth.js';
import type {
  CatalogRow,
  CollectionPackageRow,
  CollectionRow,
  Db,
  FileRow,
  FileTextRow,
  PackageRow,
  ReportRow,
  ReviewRow,
  UserRow,
  VersionRow,
} from './db.js';
import {
  type Action,
  type AuditEvent,
  type CatalogRef,
  defaultExtensions,
  type Role,
  type ServerExtensions,
  type User,
} from './extensions.js';
import {
  GitHubClient,
  GitHubError,
  type GitHubOptions,
  type GitHubRepo,
  type GitHubRepository,
  type GitHubStars,
  GITHUB_TOKEN_TTL_MS,
  GitHubTokenStore,
  RateLimiter,
  SessionMemory,
} from './github.js';
import {
  IndexError,
  indexPackage,
  type IndexerOptions,
  inspectSource,
  type Inspection,
  parseSource,
  toolsFromSummary,
  writeIndex,
  mostRecentFirst,
} from './indexer.js';
import {
  DailyGuard,
  installsByPackage,
  installsOf,
  ratingOf,
  ratingScore,
  ratingsByPackage,
  type RatingSummary,
  recordInstall,
  recordStars,
  trendScores,
} from './stats.js';
import {
  acceptRepository,
  checkRepository,
  isAnotherRepository,
  REPOSITORY_CHANGED,
  repositoryOf,
  RepositoryReader,
} from './repository.js';
import {
  type CompanyOptions,
  companyProvider,
  DEVICE_CLIENT,
  devicePlaces,
  DeviceSignIns,
  GRANT_PREFIX,
  mountCompany,
  mountDevices,
  openToStrangers,
  signInComputer,
} from './company/index.js';
import { mountWork, providerOf, WORK_PROVIDERS, type WorkOptions } from './work/index.js';
import {
  CLICKS,
  countedPage,
  isProgram,
  languageOf,
  recordVisit,
  siteName,
  VisitGuard,
  visitReport,
} from './visits.js';
import { REASONS, type Reason, recordOutcome } from './outcomes.js';
import { recordRequest, REQUEST_LENGTH, requestedWords } from './requests.js';
import {
  allWishes,
  eraseWish,
  recordWish,
  shownWishes,
  showWish,
  supportWish,
  WISH_LENGTH,
  WISH_MIN,
  type WishRow,
  wishWords,
} from './wishes.js';
import { HttpError } from './http-error.js';
import {
  hasSpaces,
  leaveSpaces,
  mountSpaces,
  type SpacesContext,
  type SpacesOptions,
} from './spaces/routes.js';
import {
  ContentCountsSchema,
  ContentsSchema,
  isInstalled,
  type Env,
  errors,
  FindingSchema,
  json,
  OwnerSchema,
  RoleSchema,
  security,
  ToolSchema,
  namedTools,
} from './schemas.js';

export const API_VERSION = '0.2.0';

const FILES_WITH_TEXT =
  'SELECT f.*, t.content FROM package_files f LEFT JOIN file_texts t ON t.id = f.text_id';

export interface AppOptions {
  db: Db;
  extensions?: ServerExtensions;
  indexer?: IndexerOptions;
  /** Public address of the server, used in the OpenAPI documentation. */
  publicUrl?: string;
  /** Sign-in with GitHub. Without it, only local accounts exist and only editors add packages. */
  github?: GitHubOptions;
  /** Public address of the web site: package objects then carry a `webUrl`. */
  webUrl?: string;
  /** Domain-verification token of the OpenAI plugin directory, served at `/.well-known/openai-apps-challenge`. */
  openaiAppsChallenge?: string;
  /** Reads the GitHub stars of a package when it is added or refreshed. */
  stars?: GitHubStars;
  /** Private spaces of companies. Without it, this server has none. */
  spaces?: SpacesOptions;
  /** For the server that a company installs for itself: nothing opens without its directory. */
  company?: CompanyOptions;
  /** Sign-in with the accounts that companies have at Google or Microsoft, for the private spaces. */
  work?: WorkOptions;
  /**
   * Network address of the caller of a request. Install reports use it in memory only, to count
   * one computer once a day; it is never written. Absent: every caller shares one address.
   */
  callerAddress?: (c: Context) => string | undefined;
  /**
   * Network address of a request that came through the public proxy; undefined for the others (the web
   * site next to the server, the health check), which are never slowed down. Kept in memory only.
   */
  visitorAddress?: (c: Context) => string | undefined;
  /** Counts the visits of the site, in totals per day (`src/visits.ts`). Never on the server of a company. */
  visitCounts?: boolean;
  limits?: {
    /** Packages a maintainer (not an editor) can add per day. */
    submissionsPerDay?: number;
    /** Repository reads (previews, additions, refreshes) a maintainer can ask for per hour. */
    attemptsPerHour?: number;
    reportsPerDay?: number;
    /** Attempts to sign in from one address in fifteen minutes; twice as many for one account. */
    signInsPerQuarterHour?: number;
    /** Reviews written or edited per account and per day. */
    reviewsPerDay?: number;
    /** Installs one computer can report per day (each package and tool counts once a day). */
    installsPerCallerPerDay?: number;
    /** Requests one address can send per minute, a quarter of them at once; 0: no limit. */
    requestsPerMinute?: number;
  };
}

// --- Schemas ---------------------------------------------------------------

/** Tools that have a native marketplace format Agenteca can export. */
const MarketplaceFormatSchema = z.enum(['claude', 'codex', 'copilot', 'cursor']).openapi('MarketplaceFormat');
const UserSchema = z
  .object({
    id: z.number().int(),
    email: z.string().openapi({
      description:
        'For a GitHub account, its GitHub no-reply address; for a work account, the one its company gives.',
    }),
    role: RoleSchema,
    login: z
      .string()
      .nullable()
      .openapi({ description: 'GitHub login, for an account that signs in with GitHub.' }),
    name: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    work: z
      .object({ provider: z.enum(WORK_PROVIDERS), company: z.string() })
      .nullable()
      .openapi({
        description:
          'For a work account of Google or Microsoft: the company that manages it, in words. It serves in the private spaces only.',
      }),
  })
  .openapi('User');
const PackageStatusSchema = z.enum(['published', 'pending', 'blocked', 'removed']).openapi('PackageStatus', {
  description:
    '`published`: visible to everyone. `pending`: waiting for a validation. `blocked`: no version passes the security scan. `removed`: taken down by a moderator. Only maintainers and editors see the last three.',
});
const CatalogSchema = z
  .object({
    slug: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    visibility: z.enum(['public', 'private']),
    packageCount: z.number().int(),
  })
  .openapi('Catalog');
const RatingSchema = z
  .object({
    average: z
      .number()
      .nullable()
      .openapi({ description: 'Mean of the visible ratings (1 to 5), one decimal.' }),
    count: z.number().int(),
  })
  .openapi('Rating');
const ChoiceKind = z.enum(['task', 'app']).openapi({
  description: '`task`: something to have done. `app`: the software to connect to.',
});
const ChoiceSchema = z
  .object({
    kind: ChoiceKind,
    label: z.string().nullable().openapi({
      description:
        'The task in a few words, or what the software is for, in the language asked for with `lang`, English otherwise.',
    }),
    brand: z.string().nullable().openapi({ description: 'Name of the software, for an `app`.' }),
    selected: z.boolean().openapi({ description: 'Installed with the collection; the others are offered.' }),
    connections: z.boolean().openapi({
      description:
        'False: to install from the collection without the online services the package would connect by itself.',
    }),
  })
  .openapi('CollectionChoice', { description: 'Place of a package in the collection asked for.' });
const PackageSchema = z
  .object({
    id: z.number().int(),
    catalog: z.string(),
    name: z.string(),
    title: z.string().nullable().openapi({
      description:
        'Clear name of the package ("Create and edit Word documents" for docx) in the language asked for with `lang`, English otherwise; null when it has none.',
    }),
    source: z.string().openapi({
      description:
        'Reference that "ahub add" can install (OpenAPM form), pinned to the latest version when it is tagged.',
    }),
    repository: z.string().openapi({ description: 'Reference of the repository, without a version.' }),
    description: z.string().nullable().openapi({
      description:
        'In the language asked for with `lang` when the catalog has a translation, else as published.',
    }),
    descriptionLanguage: z.string().nullable().openapi({
      description:
        'Language of `description` when it is a translation (`fr`, `es`…); null for the published text.',
    }),
    originalDescription: z.string().nullable().openapi({
      description: 'The description as published, when `description` is a translation.',
    }),
    license: z.string().nullable().openapi({ description: 'SPDX identifier declared by the package.' }),
    tools: z.array(ToolSchema),
    tags: z.array(z.string()),
    nativePlugin: z
      .boolean()
      .openapi({ description: 'The repository also has the layout of a native plugin.' }),
    latestVersion: z.string().nullable(),
    status: PackageStatusSchema,
    statusReason: z.string().nullable(),
    repositoryChanged: z.boolean().openapi({
      description:
        'The address on GitHub now leads to another repository than the one added: the package is hidden until the first one is back or an editor accepts the other.',
    }),
    scan: z.enum(['clean', 'warnings', 'blocked']).openapi({
      description: 'Result of the security scan for the latest version.',
    }),
    contents: ContentCountsSchema.openapi({ description: 'What the latest version contains.' }),
    fileFor: z.array(ChatAppSchema).openapi({
      description:
        'The applications where a person adds its skills by hand, from a file: `chatApps` of the latest version, in short.',
    }),
    fileSkills: z.array(z.string()).optional().openapi({
      description:
        'With `fileFor`: the names of these skills. Each one is a file at `/packages/{id}/versions/{latestVersion}/skills/{file}`.',
    }),
    owner: OwnerSchema.nullable().openapi({ description: 'Account that added the package.' }),
    featured: z.boolean(),
    stars: z.number().int().nullable().openapi({
      description:
        'Stars of the GitHub repository at the last check (null outside GitHub, or not checked yet).',
    }),
    rating: RatingSchema.openapi({ description: 'Ratings left by Agenteca accounts.' }),
    installs: z.number().int().openapi({
      description:
        'Installs reported by ahub: an anonymous total, counting one computer once a day per package and tool.',
    }),
    installCommand: z.string(),
    examples: z.array(z.string()).optional().openapi({
      description:
        'Examples of requests the package answers, in the language asked for with `lang` (English otherwise). In a list, the first one only.',
    }),
    webUrl: z.string().optional().openapi({ description: 'Page of the package on the web site.' }),
    createdAt: z.string(),
    updatedAt: z
      .string()
      .openapi({ description: 'When its author last changed it, or a maintainer its entry in the catalog.' }),
    choice: ChoiceSchema.optional().openapi({ description: 'Only in the list of a collection.' }),
  })
  .openapi('Package');
const QualitySchema = z
  .object({
    passed: z.number().int().openapi({ description: 'Checks fully met.' }),
    total: z.number().int(),
    checks: z.array(
      z.object({
        id: z.enum(['scan', 'versions', 'description', 'license', 'readme', 'tools']).openapi({
          description:
            'scan: the security scan of the latest version raises nothing; versions: it comes from a version tag; description: at least 40 characters; license: declared or found; readme: the package has one; tools: it installs something into every supported tool.',
        }),
        status: z.enum(['ok', 'partial', 'missing']),
      }),
    ),
  })
  .openapi('Quality', {
    description: 'What makes a package easy to trust and to install, shown to its maintainer. Not a ranking.',
  });
const VersionSchema = z
  .object({
    version: z.string(),
    ref: z.string(),
    commit: z.string().nullable(),
    treeSha256: z.string().nullable(),
    scanBlocked: z.boolean(),
    findingCount: z.number().int(),
    indexedAt: z.string(),
  })
  .openapi('Version');
const VersionDetailSchema = VersionSchema.extend({
  contents: ContentsSchema,
  files: z.array(
    z.object({ path: z.string(), size: z.number().int(), sha256: z.string(), hasContent: z.boolean() }),
  ),
  findings: z.array(FindingSchema),
  chatApps: z.array(z.object({ app: ChatAppSchema, skills: z.array(z.string()) })).openapi({
    description:
      'Applications that take its skills as ZIP files, and the name of each skill (`…/skills/{skill}.zip`).',
  }),
  readme: z.string().nullable().openapi({
    description: 'README of the package at this version (Markdown, shown on the site, never installed).',
  }),
}).openapi('VersionDetail');
const PreviewSchema = z
  .object({
    name: z.string(),
    nameAvailable: z.boolean(),
    listedAs: z.object({ id: z.number().int(), name: z.string() }).nullable().openapi({
      description: 'The repository is already in the catalog under this entry: publishing reads it again.',
    }),
    source: z.string(),
    description: z.string().nullable(),
    license: z.string().nullable(),
    tools: z.array(ToolSchema),
    nativePlugin: z.boolean(),
    latestVersion: z.string(),
    versions: z.array(
      z.object({
        version: z.string(),
        ref: z.string(),
        scanBlocked: z.boolean(),
        findingCount: z.number().int(),
      }),
    ),
    scanBlocked: z
      .boolean()
      .openapi({ description: 'Every version is blocked: the package would not be published.' }),
    findings: z.array(FindingSchema).openapi({ description: 'Findings of the most recent version.' }),
    contents: ContentsSchema,
    skipped: z.array(z.object({ ref: z.string(), reason: z.string() })),
  })
  .openapi('Preview');
const ReportReasonSchema = z.enum(['malicious', 'spam', 'broken', 'license', 'offensive', 'other']);
const ReviewSchema = z
  .object({
    id: z.number().int(),
    rating: z.number().int().min(1).max(5),
    body: z.string(),
    version: z
      .string()
      .nullable()
      .openapi({ description: 'Version of the package when the review was written.' }),
    author: OwnerSchema,
    hidden: z
      .boolean()
      .openapi({ description: 'Hidden by a moderator: only its author and the moderators see it.' }),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi('Review');
const ReportSchema = z
  .object({
    id: z.number().int(),
    package: z.object({ id: z.number().int(), name: z.string(), status: PackageStatusSchema }),
    review: ReviewSchema.nullable().openapi({
      description: 'The review reported, when the report is about a review.',
    }),
    /** `repository`: written by the catalog itself, see `repositoryChanged`. */
    reason: z.enum([...ReportReasonSchema.options, 'repository']),
    details: z.string(),
    status: z.enum(['open', 'dismissed', 'actioned']),
    reporter: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi('Report');
const COLLECTION_ICONS = [
  'code',
  'pen',
  'chart',
  'megaphone',
  'scale',
  'school',
  'briefcase',
  'palette',
  'shield',
  'support',
  'search',
  'sparkles',
  'cart',
  'bank',
  'video',
  'phone',
  'cloud',
  'database',
  'people',
  'flask',
  'checklist',
  'building',
  'home',
] as const;
/** Everyday life, then the groups of professions, in the order shown. */
const COLLECTION_FAMILIES = ['live', 'run', 'sell', 'steer', 'create', 'build'] as const;
const TranslationSchema = z.object({
  title: z.string().min(1).max(80),
  description: z.string().max(300).default(''),
});
const TranslationsSchema = z
  .object({
    fr: TranslationSchema.optional(),
    es: TranslationSchema.optional(),
    zh: TranslationSchema.optional(),
    hi: TranslationSchema.optional(),
  })
  .openapi('CollectionTranslations', {
    description: 'Title and description in the other languages of the site.',
  });
const CollectionSchema = z
  .object({
    slug: z.string(),
    title: z.string().openapi({ description: 'Title in English.' }),
    description: z.string(),
    translations: TranslationsSchema,
    icon: z.enum(COLLECTION_ICONS),
    position: z.number().int(),
    packageCount: z
      .number()
      .int()
      .openapi({ description: 'Published packages the collection installs, among those you can read.' }),
    choiceCount: z.number().int().openapi({
      description: 'The same, with the packages it only offers: at least `packageCount`.',
    }),
    appCount: z
      .number()
      .int()
      .openapi({ description: 'Among `choiceCount`, those that connect to a software.' }),
    family: z
      .enum(COLLECTION_FAMILIES)
      .nullable()
      .openapi({ description: 'Group of professions it belongs to; null when it has none.' }),
    preview: z
      .array(z.object({ id: z.number().int(), name: z.string() }))
      .openapi({ description: 'The first packages of the collection.' }),
    webUrl: z.string().optional().openapi({ description: 'Page of the collection on the web site.' }),
  })
  .openapi('Collection');
const ChoiceLabel = z.string().trim().min(1).max(120).optional();
const ChoiceLabelsSchema = z
  .object({ en: ChoiceLabel, fr: ChoiceLabel, es: ChoiceLabel, zh: ChoiceLabel, hi: ChoiceLabel })
  .openapi({ description: 'The task in a few words, or what the software is for, in each language.' });
const CollectionSlugParam = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
    .openapi({ param: { name: 'slug', in: 'path' }, example: 'writing' }),
});
const RepositorySchema = z
  .object({
    fullName: z.string(),
    description: z.string().nullable(),
    pushedAt: z.string().nullable(),
    fork: z.boolean(),
    isAdmin: z.boolean(),
    packages: z.array(z.object({ id: z.number().int(), name: z.string() })).openapi({
      description: 'Packages of this repository already in the catalog.',
    }),
  })
  .openapi('Repository');
const FileSchema = z
  .object({ path: z.string(), size: z.number().int(), sha256: z.string(), content: z.string().nullable() })
  .openapi('File');
const TokenSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    kind: z.enum(['session', 'api']),
    expiresAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .openapi('Token');

const IdParam = z.object({
  id: z.coerce
    .number()
    .int()
    .positive()
    .openapi({ param: { name: 'id', in: 'path' }, example: 1 }),
});
const SlugParam = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
    .openapi({ param: { name: 'slug', in: 'path' }, example: 'default' }),
});

type PackageDto = z.infer<typeof PackageSchema>;
/** Languages of the site, in which the catalog may translate the descriptions. */
const TRANSLATED_LANGUAGES = ['fr', 'es', 'zh', 'hi'] as const;
const LangQuery = z
  .enum(['en', ...TRANSLATED_LANGUAGES])
  .optional()
  .openapi({ description: 'Language of the descriptions, when the catalog has a translation.' });
type Lang = z.infer<typeof LangQuery>;
/** Account or organisation that owns the GitHub repository of a source (`owner/repo/…`); none elsewhere. */
const repositoryOwner = (source: string): string | undefined => {
  const parts = source.split('/');
  if (parts[0] === 'github.com') parts.shift();
  else if (parts[0]?.includes('.')) return undefined;
  return parts[0] && parts[1] ? parts[0] : undefined;
};
type Contents = z.infer<typeof ContentsSchema>;
/** Largest repository a maintainer can add: it is copied on the disk of the server. */
const MAX_REPOSITORY_KB = 500 * 1024;
/** Bytes of files that count as one more request (`Throttle`). */
const LARGE_ANSWER = 200 * 1024;
/** The order of `localeCompare`, much faster on a long list. */
const alphabetical = new Intl.Collator().compare;

/** Builds the HTTP application. All access logic goes through `extensions.accessPolicy`. */
export function createApp(options: AppOptions): OpenAPIHono<Env> {
  const { db } = options;
  const ext = options.extensions ?? defaultExtensions();
  const app = new OpenAPIHono<Env>({
    defaultHook: (result, c) => {
      if (!result.success) {
        const issue = result.error.issues[0];
        return c.json(
          {
            error: {
              code: 'VALIDATION',
              message: `${issue?.path.join('.') || 'request'}: ${issue?.message ?? 'invalid'}`,
            },
          },
          400,
        );
      }
      return undefined;
    },
  });

  app.onError((err, c) => {
    if (err instanceof HttpError)
      return c.json({ error: { code: err.code, message: err.message } }, err.status);
    if (err instanceof IndexError)
      return c.json({ error: { code: err.code, message: err.message } }, err.status as 409 | 422);
    // The library refused the request before its route: not JSON, or another type than the one expected.
    if (err instanceof HTTPException && err.status < 500)
      return c.json({ error: { code: 'VALIDATION', message: err.message } }, err.status);
    process.stderr.write(`${err.stack ?? err.message}\n`);
    return c.json({ error: { code: 'INTERNAL', message: 'internal error' } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'unknown route' } }, 404));

  const throttle = new Throttle(options.limits?.requestsPerMinute ?? 0);
  // Claude, ChatGPT and the like call the MCP server for all their users from a few addresses.
  const assistants = new Throttle(10 * (options.limits?.requestsPerMinute ?? 0));
  // Authentication: premium providers first, then the local bearer token.
  app.use('*', async (c, next) => {
    let user: User | null | undefined;
    c.set('tokenHash', undefined);
    for (const provider of ext.authProviders) {
      user = await provider.authenticate(c.req.raw);
      if (user !== undefined) break;
    }
    if (user === undefined) {
      const token = bearerToken(c.req.raw);
      user = token ? userFromToken(db, token) : null;
      if (token && !user) throw new HttpError(401, 'TOKEN_INVALID', 'invalid or expired token');
      if (token) c.set('tokenHash', hashToken(token));
    }
    c.set('user', user);
    if (options.company && !user && !openToStrangers(c.req.path)) {
      // `ahub` reads this list before it adds a server, and signs in after that.
      if (c.req.path === '/api/v1/packages' && c.req.method === 'GET')
        return c.json({ items: [], total: 0, page: 1, pageSize: 100 }, 200);
      throw new HttpError(401, 'UNAUTHENTICATED', `sign in: this server is for ${options.company.name} only`);
    }
    // Editors run scripts over the whole catalog.
    const address = user && user.role !== 'reader' ? undefined : options.visitorAddress?.(c);
    const limit = c.req.path === '/mcp' ? assistants : throttle;
    const wait = address ? limit.wait(address) : 0;
    c.set('spend', (more) => {
      if (address) limit.spend(address, more);
    });
    if (wait > 0) {
      c.header('retry-after', String(wait));
      return c.json(
        { error: { code: 'TOO_MANY_REQUESTS', message: `too many requests: try again in ${wait} s` } },
        429,
      );
    }
    await next();
    return undefined;
  });
  // Nothing sent here is large, a package is read from its repository; and checking a long list
  // holds up the other requests, all the more when it comes from no one in particular.
  const tooLarge = (kb: number) =>
    bodyLimit({
      maxSize: kb * 1024,
      onError: (c) =>
        c.json({ error: { code: 'BODY_TOO_LARGE', message: `the request is larger than ${kb} KB` } }, 413),
    });
  const [fromAnyone, fromAccount] = [tooLarge(32), tooLarge(256)];
  app.use('*', (c, next) => (c.get('user') ? fromAccount : fromAnyone)(c, next));

  // --- Helpers -------------------------------------------------------------

  const github = options.github ? new GitHubClient(options.github) : undefined;
  const githubHost = github ? new URL(github.authorizeUrl).host : undefined;
  const githubTokens = new GitHubTokenStore();
  /** Who the GitHub App of the spaces has recognised, in each session. */
  const appPeople: SpacesContext['people'] = new SessionMemory();
  const limits = options.limits ?? {};
  const attempts = new RateLimiter(limits.attemptsPerHour ?? 30, 60 * 60 * 1000);
  // Twice as many for an account as for an address: one computer alone cannot lock someone out.
  const signInsPerAddress = limits.signInsPerQuarterHour ?? 10;
  const signInsFrom = new RateLimiter(signInsPerAddress, 15 * 60 * 1000);
  const signInsTo = new RateLimiter(2 * signInsPerAddress, 15 * 60 * 1000);
  const reportLimiter = new RateLimiter(limits.reportsPerDay ?? 10, 24 * 60 * 60 * 1000);
  const installGuard = new DailyGuard(limits.installsPerCallerPerDay ?? 100);
  const outcomeGuard = new DailyGuard(limits.installsPerCallerPerDay ?? 100);
  const requestGuard = new DailyGuard(10);
  const wishGuard = new DailyGuard(3);
  const supportGuard = new DailyGuard(30);
  const visitGuard = options.visitCounts && !options.company ? new VisitGuard() : undefined;
  const webUrl = options.webUrl?.replace(/\/+$/, '');
  const apiUrl = options.publicUrl?.replace(/\/+$/, '');
  const memory = new Memory(db);
  const devices = new DeviceSignIns();

  const audit = (
    c: Context<Env>,
    action: string,
    outcome: 'success' | 'denied' | 'failure',
    target?: string,
    details?: Record<string, unknown>,
  ): void => {
    void ext.auditSink.record({
      at: new Date().toISOString(),
      actor: c.get('user')?.email ?? null,
      action,
      outcome,
      ...(target ? { target } : {}),
      ...(details ? { details } : {}),
    });
  };
  /** Who sends a count: one subscriber has very many IPv6 addresses, which are one computer here. */
  const callerOf = (c: Context<Env>): string => network(options.callerAddress?.(c) ?? '');
  const membership = (user: User | null, catalogId: number): Role | undefined => {
    if (!user) return undefined;
    const row = db
      .prepare('SELECT role FROM catalog_members WHERE catalog_id = ? AND user_id = ?')
      .get(catalogId, user.id) as { role: Role } | undefined;
    return row?.role;
  };
  const allowed = (c: Context<Env>, action: Action, catalog?: CatalogRow): boolean => {
    const user = c.get('user');
    const ref: CatalogRef | undefined = catalog
      ? { id: catalog.id, slug: catalog.slug, visibility: catalog.visibility }
      : undefined;
    return ext.accessPolicy.can(user, action, ref, catalog ? membership(user, catalog.id) : undefined);
  };
  const require = (c: Context<Env>, action: Action, catalog?: CatalogRow): void => {
    if (allowed(c, action, catalog)) return;
    audit(c, action, 'denied', catalog?.slug);
    if (!c.get('user')) throw new HttpError(401, 'UNAUTHENTICATED', 'authentication required');
    throw new HttpError(403, 'FORBIDDEN', 'insufficient rights for this action');
  };
  const catalogBySlug = (slug: string): CatalogRow | undefined =>
    db.prepare('SELECT * FROM catalogs WHERE slug = ?').get(slug) as CatalogRow | undefined;
  const catalogById = (id: number): CatalogRow =>
    db.prepare('SELECT * FROM catalogs WHERE id = ?').get(id) as CatalogRow;
  /** An unreadable private catalog cannot be told apart from a missing catalog. */
  const readableCatalog = (c: Context<Env>, slug: string): CatalogRow => {
    const catalog = catalogBySlug(slug);
    if (!catalog || !allowed(c, 'catalog.read', catalog))
      throw new HttpError(404, 'NOT_FOUND', `catalog "${slug}" not found`);
    return catalog;
  };
  /** The maintainer who added the package, or an editor of its catalog. */
  const canManage = (c: Context<Env>, pkg: PackageRow, catalog: CatalogRow): boolean => {
    const user = c.get('user');
    if (!user) return false;
    return pkg.owner_user_id === user.id || allowed(c, 'package.publish', catalog);
  };
  const requireManage = (c: Context<Env>, pkg: PackageRow, catalog: CatalogRow, action: string): void => {
    if (canManage(c, pkg, catalog)) return;
    audit(c, action, 'denied', pkg.name);
    if (!c.get('user')) throw new HttpError(401, 'UNAUTHENTICATED', 'authentication required');
    throw new HttpError(403, 'FORBIDDEN', 'only the maintainer of this package or an editor can do this');
  };
  /** A package that is not published is visible only to its maintainer and to editors. */
  const readablePackage = (c: Context<Env>, id: number): { pkg: PackageRow; catalog: CatalogRow } => {
    const pkg = db.prepare('SELECT * FROM packages WHERE id = ?').get(id) as PackageRow | undefined;
    const catalog = pkg ? catalogById(pkg.catalog_id) : undefined;
    if (!pkg || !catalog || !allowed(c, 'package.read', catalog))
      throw new HttpError(404, 'NOT_FOUND', `package ${id} not found`);
    if (pkg.status !== 'published' && !canManage(c, pkg, catalog))
      throw new HttpError(404, 'NOT_FOUND', `package ${id} not found`);
    return { pkg, catalog };
  };
  const userDto = (u: User): z.infer<typeof UserSchema> => ({
    id: u.id,
    email: u.work?.email ?? u.email,
    role: u.role,
    login: u.login ?? null,
    name: u.name ?? null,
    avatarUrl: u.avatarUrl ?? null,
    work: u.work ? { provider: providerOf(u.work.company), company: u.work.companyName } : null,
  });
  const ownerDto = (userId: number | null): z.infer<typeof OwnerSchema> | null => {
    if (userId === null) return null;
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
    return u ? { login: u.github_login, name: u.display_name, avatarUrl: u.avatar_url } : null;
  };
  const latestVersionRow = (pkg: PackageRow): VersionRow | undefined =>
    pkg.latest_version === null
      ? undefined
      : (db
          .prepare('SELECT * FROM package_versions WHERE package_id = ? AND version = ? ORDER BY id DESC')
          .get(pkg.id, pkg.latest_version) as VersionRow | undefined);
  const scanOf = (v: VersionRow | undefined): PackageDto['scan'] => {
    if (!v) return 'clean';
    if (v.scan_blocked === 1) return 'blocked';
    const findings = JSON.parse(v.findings) as Array<{ severity: string }>;
    return findings.some((f) => f.severity !== 'info') ? 'warnings' : 'clean';
  };
  const countsOf = (v: VersionRow | undefined): PackageDto['contents'] => {
    const s = v ? (JSON.parse(v.summary) as Partial<Contents>) : {};
    return {
      skills: s.skills?.length ?? 0,
      agents: s.agents?.length ?? 0,
      commands: s.commands?.length ?? 0,
      instructions: s.instructions?.length ?? 0,
      hooks: s.hooks?.filter(isInstalled).length ?? 0,
      mcpServers: s.mcpServers?.length ?? 0,
    };
  };
  /** What the cards say of the latest version, without reading its whole content again each time. */
  const latestOf = (pkg: PackageRow): Pick<PackageDto, 'scan' | 'contents' | 'fileFor' | 'fileSkills'> =>
    memory.get(`latest ${pkg.id} ${pkg.latest_version}`, () => {
      const v = latestVersionRow(pkg);
      const files = v ? chatAppsOf(db, pkg, v) : [];
      return {
        scan: scanOf(v),
        contents: countsOf(v),
        fileFor: files.map((a) => a.app),
        // The same skills for each application.
        ...(files[0] ? { fileSkills: files[0].skills } : {}),
      };
    });
  /** Clear names, by package: in the language asked for, English otherwise. */
  const titlesIn = (lang: Lang): Map<number, string> =>
    memory.get(`titles ${lang ?? 'en'}`, () => {
      const rows = db
        .prepare(
          `SELECT package_id, text FROM package_titles WHERE locale IN ('en', ?) ORDER BY locale = 'en' DESC`,
        )
        .all(lang ?? 'en') as Array<{ package_id: number; text: string }>;
      return new Map(rows.map((r) => [r.package_id, r.text]));
    });
  type Translation = { text: string } & TranslatedFrom;
  /** Translations of the descriptions in a language, by package. */
  const translationsIn = (lang: Lang): Map<number, Translation> => {
    if (!lang || lang === 'en') return new Map();
    return memory.get(`translations ${lang}`, () => {
      const rows = db
        .prepare(
          'SELECT package_id, text, source_hash, source_text FROM package_descriptions WHERE locale = ?',
        )
        .all(lang) as Array<Translation & { package_id: number }>;
      return new Map(rows.map((r) => [r.package_id, r]));
    });
  };
  const allRatings = (): Map<number, RatingSummary> => memory.get('ratings', () => ratingsByPackage(db));
  const allInstalls = (): Map<number, number> => memory.get('installs', () => installsByPackage(db));
  /** The description in `lang` when a translation still stands for the current text, else as published. */
  const describe = (
    pkg: PackageRow,
    lang: Lang,
    translations?: Map<number, Translation>,
  ): Pick<PackageDto, 'description' | 'descriptionLanguage' | 'originalDescription'> => {
    const original = pkg.custom_description ?? pkg.description;
    if (original && lang && lang !== 'en') {
      const tr = translations
        ? translations.get(pkg.id)
        : (db
            .prepare(
              'SELECT text, source_hash, source_text FROM package_descriptions WHERE package_id = ? AND locale = ?',
            )
            .get(pkg.id, lang) as Translation | undefined);
      if (tr && stillTranslates(tr, original))
        return { description: tr.text, descriptionLanguage: lang, originalDescription: original };
    }
    return { description: original, descriptionLanguage: null, originalDescription: null };
  };
  /**
   * `stats`: ratings, installs and translations of every package, when a listing already read them.
   * `lang`: language of the description, when the catalog has a translation.
   */
  const packageDto = (
    pkg: PackageRow,
    catalogSlug: string,
    stats?: {
      ratings: Map<number, RatingSummary>;
      installs: Map<number, number>;
      translations?: Map<number, Translation>;
    },
    lang?: Lang,
  ): PackageDto => {
    const source = pkg.latest_ref ? `${pkg.source}#${pkg.latest_ref}` : pkg.source;
    const { scan, contents, fileFor, fileSkills } = latestOf(pkg);
    return {
      id: pkg.id,
      catalog: catalogSlug,
      name: pkg.name,
      title: titlesIn(lang).get(pkg.id) ?? null,
      source,
      repository: pkg.source,
      ...describe(pkg, lang, stats?.translations),
      license: pkg.license,
      tools: JSON.parse(pkg.tools) as Array<z.infer<typeof ToolSchema>>,
      tags: JSON.parse(pkg.tags) as string[],
      nativePlugin: pkg.native_plugin === 1,
      latestVersion: pkg.latest_version,
      status: pkg.status,
      statusReason: pkg.status_reason,
      repositoryChanged: pkg.github_repo_other !== null,
      scan,
      contents,
      fileFor,
      ...(fileSkills ? { fileSkills } : {}),
      owner: ownerDto(pkg.owner_user_id),
      featured: pkg.featured === 1,
      stars: pkg.github_stars,
      rating: stats ? (stats.ratings.get(pkg.id) ?? { average: null, count: 0 }) : ratingOf(db, pkg.id),
      installs: stats ? (stats.installs.get(pkg.id) ?? 0) : installsOf(db, pkg.id),
      installCommand: `ahub add ${source}`,
      ...(webUrl ? { webUrl: `${webUrl}/packages/${pkg.id}` } : {}),
      createdAt: pkg.created_at,
      updatedAt: pkg.updated_at,
    };
  };
  const collectionBySlug = (slug: string): CollectionRow | undefined =>
    db.prepare('SELECT * FROM collections WHERE slug = ?').get(slug) as CollectionRow | undefined;
  const membersOf = (collectionId: number): CollectionPackageRow[] =>
    db
      .prepare('SELECT * FROM collection_packages WHERE collection_id = ? ORDER BY position')
      .all(collectionId) as CollectionPackageRow[];
  const choiceDto = (m: CollectionPackageRow, lang?: Lang): z.infer<typeof ChoiceSchema> => {
    const labels = JSON.parse(m.labels) as Partial<Record<string, string>>;
    return {
      kind: m.kind,
      label: labels[lang ?? 'en'] ?? labels.en ?? null,
      brand: m.brand,
      selected: m.selected === 1,
      connections: m.connections === 1,
    };
  };
  /** The published packages by name, with what the filters of the list look at. */
  const publishedPackages = (): Array<{
    row: PackageRow;
    tools: Set<string>;
    /** In lower case, like the owner of the repository. */
    tags: Set<string>;
    owner: string | undefined;
  }> =>
    memory.get('packages', () =>
      (
        db
          .prepare("SELECT * FROM packages WHERE status = 'published' ORDER BY name, id")
          .all() as PackageRow[]
      ).map((row) => ({
        row,
        tools: new Set(JSON.parse(row.tools) as string[]),
        tags: new Set((JSON.parse(row.tags) as string[]).map((t) => t.toLowerCase())),
        owner: repositoryOwner(row.source)?.toLowerCase(),
      })),
    );
  /** Kept from one reading of the catalog to the next: an install changes no text. */
  let searched = { index: new SearchIndex([]), docs: new Map<number, { from: string; ready: ReadyDoc }>() };
  /** What a request is searched in: the published packages, in the order of the index. */
  const searchDocs = (): { index: SearchIndex; docs: ReadonlyMap<number, unknown> } =>
    memory.get('search', () => {
      const texts = <T extends { package_id: number }>(rows: unknown[]): Map<number, T[]> => {
        const all = new Map<number, T[]>();
        for (const r of rows as T[]) {
          const list = all.get(r.package_id);
          if (list) list.push(r);
          else all.set(r.package_id, [r]);
        }
        return all;
      };
      type Text = { package_id: number; text: string };
      // Every translation of the descriptions: a request in one language finds a package described in another.
      const translated = texts<Text & TranslatedFrom>(
        db.prepare('SELECT package_id, text, source_hash, source_text FROM package_descriptions').all(),
      );
      // Examples of requests, in every language: the closest thing to how people ask.
      const examples = texts<Text>(db.prepare('SELECT package_id, text FROM package_examples').all());
      // Clear names in every language, and the names of the skills, agents and commands inside.
      const titles = texts<Text>(db.prepare('SELECT package_id, text FROM package_titles').all());
      const inside = new Map<number, string[]>();
      for (const v of db
        .prepare(
          `SELECT v.package_id, v.summary FROM package_versions v JOIN packages p ON p.id = v.package_id
           WHERE v.version = p.latest_version AND p.status = 'published' ORDER BY v.id`,
        )
        .all() as Array<{ package_id: number; summary: string }>) {
        const s = JSON.parse(v.summary) as Partial<Contents>;
        inside.set(v.package_id, [
          ...new Set([...(s.skills ?? []).map((x) => x.name), ...(s.agents ?? []), ...(s.commands ?? [])]),
        ]);
      }
      const docs = new Map<number, { from: string; ready: ReadyDoc }>();
      for (const { row: r } of publishedPackages()) {
        const description = r.custom_description ?? r.description ?? '';
        const hash = textHash(description);
        const doc = {
          name: r.name,
          titles: (titles.get(r.id) ?? []).map((x) => x.text),
          tags: JSON.parse(r.tags) as string[],
          parts: inside.get(r.id) ?? [],
          // A stale translation (of an earlier description) is no longer searched, as it is no longer
          // served. The source names the publisher (anthropics/skills/…): searching for it finds its packages.
          text: [
            description,
            ...(translated.get(r.id) ?? [])
              .filter((x) => stillTranslates(x, description, hash))
              .map((x) => x.text),
            r.source,
          ].join(' '),
          examples: (examples.get(r.id) ?? []).map((x) => x.text),
        };
        const from = JSON.stringify(doc);
        const before = searched.docs.get(r.id);
        docs.set(r.id, before?.from === from ? before : { from, ready: readyDoc(doc) });
      }
      const [now, before] = [[...docs.values()], [...searched.docs.values()]];
      // In the same order too: the index knows the packages by their place.
      if (now.length !== before.length || now.some((d, i) => d !== before[i]))
        searched = { index: new SearchIndex(now.map((d) => d.ready)), docs };
      return searched;
    });
  const packageById = (id: number): PackageRow =>
    db.prepare('SELECT * FROM packages WHERE id = ?').get(id) as PackageRow;
  /** GitHub errors as HTTP answers. */
  const viaGitHub = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof GitHubError)) throw e;
      if (e.code === 'REPOSITORY_NOT_FOUND') throw new HttpError(422, e.code, e.message);
      if (e.code === 'GITHUB_OAUTH_FAILED') throw new HttpError(401, e.code, e.message);
      throw new HttpError(502, e.code, e.message);
    }
  };
  /** GitHub token of the current session, kept in memory for an hour after signing in. */
  const githubToken = (c: Context<Env>): string => {
    const token = githubTokens.get(c.get('tokenHash'));
    if (!token)
      throw new HttpError(
        401,
        'GITHUB_REAUTH_REQUIRED',
        'sign in with GitHub again to confirm your access to your repositories',
      );
    return token;
  };
  /** Checks with GitHub that the current user can write to the repository of the source. */
  const assertMaintainer = async (
    c: Context<Env>,
    source: string,
    action = 'package.publish',
  ): Promise<GitHubRepo> => {
    const user = currentUser(c);
    if (!github || !user.login) {
      audit(c, action, 'denied', source, { reason: 'no GitHub account' });
      throw new HttpError(
        403,
        'GITHUB_ACCOUNT_REQUIRED',
        'sign in with GitHub to add the repositories you maintain',
      );
    }
    const { ref } = parseSource(source);
    if (ref.host !== githubHost || !ref.owner || !ref.repo)
      throw new HttpError(422, 'SOURCE_NOT_GITHUB', `only ${githubHost} repositories can be added this way`);
    const repo = await viaGitHub(() => github.repository(githubToken(c), ref.owner!, ref.repo!));
    if (repo.private)
      throw new HttpError(422, 'REPOSITORY_PRIVATE', 'a public catalog can only list public repositories');
    if ((repo.sizeKb ?? 0) > MAX_REPOSITORY_KB)
      throw new HttpError(
        422,
        'REPOSITORY_TOO_LARGE',
        `the repository is larger than ${MAX_REPOSITORY_KB / 1024} MB: publish the extension from a repository of its own`,
      );
    if (!repo.canPush) {
      audit(c, action, 'denied', repo.fullName, { reason: 'not a maintainer' });
      throw new HttpError(
        403,
        'NOT_MAINTAINER',
        `you need write access to ${repo.fullName} to ${action === 'package.claim' ? 'claim it' : 'add it'}`,
      );
    }
    return repo;
  };
  /**
   * The repository now at an address, read with the credentials of the server (never those of a user).
   * GitHub has to answer only when there is a number to compare: without it, nothing is told.
   */
  const repositoryAt = async (source: string): Promise<GitHubRepository | undefined> => {
    const read = new RepositoryReader(options.stars).read(source);
    const known = db
      .prepare('SELECT 1 FROM packages WHERE source = ? AND github_repo_id IS NOT NULL')
      .get(parseSource(source).base);
    return known ? viaGitHub(() => read) : read.catch(() => undefined);
  };
  const anotherRepository = (hint: string): HttpError =>
    new HttpError(409, 'REPOSITORY_CHANGED', `${REPOSITORY_CHANGED}: ${hint}`);
  const takeAttempt = (c: Context<Env>): void => {
    if (!attempts.take(`user:${currentUser(c).id}`))
      throw new HttpError(429, 'RATE_LIMITED', 'too many repository reads; try again in an hour');
  };
  const previewDto = (
    insp: Inspection,
    name: string,
    nameAvailable: boolean,
    listed: PackageRow | undefined,
    tools?: string[],
  ) => {
    const head = insp.versions[0]!;
    const summary = head.info.summary as unknown as Contents;
    return {
      name,
      nameAvailable,
      listedAs: listed ? { id: listed.id, name: listed.name } : null,
      source: insp.source,
      description: insp.description,
      license: insp.license,
      tools: (tools ?? (listed ? (JSON.parse(listed.tools) as string[]) : insp.inferredTools)) as Array<
        z.infer<typeof ToolSchema>
      >,
      nativePlugin: insp.nativePlugin,
      latestVersion: insp.versions[insp.latestClean ?? 0]!.version,
      versions: insp.versions.map((v) => ({
        version: v.version,
        ref: v.ref,
        scanBlocked: v.info.blocked,
        findingCount: v.info.findings.length,
      })),
      scanBlocked: insp.latestClean === undefined,
      findings: head.info.findings as Array<z.infer<typeof FindingSchema>>,
      contents: {
        skills: summary.skills,
        agents: summary.agents,
        commands: summary.commands,
        instructions: summary.instructions,
        hooks: summary.hooks,
        workflows: summary.workflows,
        mcpServers: summary.mcpServers,
      },
      skipped: insp.skipped,
    };
  };
  const versionDto = (v: VersionRow): z.infer<typeof VersionSchema> => ({
    version: v.version,
    ref: v.ref,
    commit: v.commit_sha,
    treeSha256: v.tree_sha256,
    scanBlocked: v.scan_blocked === 1,
    findingCount: (JSON.parse(v.findings) as unknown[]).length,
    indexedAt: v.indexed_at,
  });
  const catalogDto = (row: CatalogRow): z.infer<typeof CatalogSchema> => ({
    slug: row.slug,
    name: row.name,
    description: row.description,
    visibility: row.visibility,
    packageCount: (
      db
        .prepare("SELECT COUNT(*) AS n FROM packages WHERE catalog_id = ? AND status = 'published'")
        .get(row.id) as { n: number }
    ).n,
  });
  const currentUser = (c: Context<Env>): User => {
    const user = c.get('user');
    if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'authentication required');
    return user;
  };

  /** Counts an attempt to sign in, by address then by account; gives what forgets them after a success. */
  const signInAttempt = (c: Context<Env>, email?: string): (() => void) => {
    const visitor = options.visitorAddress?.(c);
    const from = visitor && network(visitor);
    const to = email?.trim().toLowerCase();
    if ((from && !signInsFrom.take(from)) || (to && !signInsTo.take(to)))
      throw new HttpError(429, 'RATE_LIMITED', 'too many attempts to sign in; try again in 15 minutes');
    return () => {
      if (from) signInsFrom.forget(from);
      if (to) signInsTo.forget(to);
    };
  };

  // What follows a sign-in is for one person only, once.
  app.use('/api/v1/auth/*', async (c, next) => {
    await next();
    if (c.req.method === 'POST') c.header('cache-control', 'no-store');
  });
  const signIns = {
    db,
    devices,
    webUrl,
    currentUser,
    signInAttempt,
    userSchema: UserSchema,
    userDto,
    record: (event: Omit<AuditEvent, 'at'>) =>
      void ext.auditSink.record({ at: new Date().toISOString(), ...event }),
  };
  if (options.company && options.work)
    throw new Error('the people of a company sign in with its directory only');
  if (options.work && !apiUrl)
    throw new Error('AGENTECA_PUBLIC_URL is required to sign in with Google or Microsoft');
  mountCompany(app, { ...signIns, company: options.company, apiUrl });
  mountWork(app, { ...signIns, work: options.work });
  mountDevices(app, {
    ...signIns,
    on: options.company !== undefined || options.work !== undefined,
    caller: (c) => {
      const visitor = options.visitorAddress?.(c);
      return visitor && network(visitor);
    },
  });

  // --- Misc ----------------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/healthz',
      tags: ['Misc'],
      summary: 'Server status',
      responses: {
        200: json(
          z.object({ status: z.literal('ok'), version: z.string(), edition: z.string() }),
          'The server responds',
        ),
      },
    }),
    (c) => c.json({ status: 'ok' as const, version: API_VERSION, edition: ext.edition }, 200),
  );

  // --- Accounts ------------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/login',
      tags: ['Accounts'],
      summary: 'Opens a session',
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                email: z.string().min(1).max(320),
                password: z.string().min(1).max(1024),
              }),
            },
          },
        },
      },
      responses: {
        200: json(
          z.object({ token: z.string(), expiresAt: z.string().nullable(), user: UserSchema }),
          'Session opened',
        ),
        400: errors[400],
        401: errors[401],
        429: errors[429],
      },
    }),
    async (c) => {
      const { email, password } = c.req.valid('json');
      const signedIn = signInAttempt(c, email);
      const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim()) as UserRow | undefined;
      // Same answer, after the same time, whether or not the account exists.
      if (!(await verifyPassword(password, row?.password_hash)) || !row) {
        void ext.auditSink.record({
          at: new Date().toISOString(),
          actor: email,
          action: 'auth.login',
          outcome: 'failure',
        });
        throw new HttpError(401, 'CREDENTIALS_INVALID', 'incorrect address or password');
      }
      signedIn();
      const t = issueToken(db, row.id, 'session', 'session');
      void ext.auditSink.record({
        at: new Date().toISOString(),
        actor: row.email,
        action: 'auth.login',
        outcome: 'success',
      });
      return c.json({ token: t.token, expiresAt: t.expiresAt, user: userDto(toUser(row)) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/logout',
      tags: ['Accounts'],
      summary: 'Closes the current session',
      security,
      responses: { 200: json(z.object({ ok: z.literal(true) }), 'Session closed'), 401: errors[401] },
    }),
    (c) => {
      currentUser(c);
      const token = bearerToken(c.req.raw);
      if (token) {
        db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(hashToken(token));
        githubTokens.delete(hashToken(token));
        appPeople.delete(hashToken(token));
      }
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/me',
      tags: ['Accounts'],
      summary: 'Current user',
      security,
      responses: {
        200: json(
          UserSchema.extend({
            spaces: z.boolean().openapi({
              description: 'Whether you are in a private space, or can create one on this server.',
            }),
          }),
          'User',
        ),
        401: errors[401],
      },
    }),
    (c) => {
      const user = currentUser(c);
      return c.json({ ...userDto(user), spaces: hasSpaces(db, options.spaces, user) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/me',
      tags: ['Accounts'],
      summary: 'Deletes the current account',
      description:
        'Only from a signed-in session, never with an API token. Deletes the account, its sessions and API tokens, its reviews and its catalog memberships; its reports stay, without it. The packages it added stay in the catalog without a maintainer, unless `deletePackages` is `true` (packages taken down by a moderator always stay). A private space where it is alone is deleted with it. The only administrator, of the server or of a private space that has other people, cannot delete their account.',
      security,
      request: {
        query: z.object({
          deletePackages: z
            .enum(['true', 'false'])
            .default('false')
            .openapi({ description: 'Also delete the packages this account added.' }),
        }),
      },
      responses: {
        200: json(
          z.object({
            ok: z.literal(true),
            deletedPackages: z.number().int(),
            keptPackages: z.number().int().openapi({ description: 'Packages left without a maintainer.' }),
          }),
          'Account deleted',
        ),
        401: errors[401],
        403: errors[403],
        409: errors[409],
      },
    }),
    (c) => {
      const user = currentUser(c);
      const session = db.prepare('SELECT kind FROM tokens WHERE token_hash = ?').get(c.get('tokenHash')) as
        { kind: 'session' | 'api' } | undefined;
      if (session?.kind !== 'session')
        throw new HttpError(
          403,
          'SESSION_REQUIRED',
          'an account can only be deleted from a signed-in session, not with an API token',
        );
      if (
        user.role === 'admin' &&
        (db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get() as { n: number }).n <= 1
      )
        throw new HttpError(
          409,
          'LAST_ADMIN',
          'the only administrator cannot delete their account: make someone else an administrator first',
        );
      const spaces = leaveSpaces(db, user.id);
      if (spaces.needsAdmin.length > 0)
        throw new HttpError(
          409,
          'SPACE_NEEDS_ADMIN',
          `other people use a private space that only you manage (${spaces.needsAdmin.join(', ')}): name another administrator or delete it first`,
        );
      const owned = db
        .prepare('SELECT id, status FROM packages WHERE owner_user_id = ?')
        .all(user.id) as Array<{
        id: number;
        status: string;
      }>;
      // A package taken down by a moderator stays, so that it cannot come back under another account.
      const removed =
        c.req.valid('query').deletePackages === 'true' ? owned.filter((p) => p.status !== 'removed') : [];
      const sessions = db.prepare('SELECT token_hash FROM tokens WHERE user_id = ?').all(user.id) as Array<{
        token_hash: string;
      }>;
      audit(c, 'account.delete', 'success', user.login ?? user.email, { deletedPackages: removed.length });
      db.transaction(() => {
        for (const p of removed) db.prepare('DELETE FROM packages WHERE id = ?').run(p.id);
        for (const id of spaces.remove) db.prepare('DELETE FROM spaces WHERE id = ?').run(id);
        // Tokens, reviews and memberships go with the account; reports and packages lose their link to it.
        db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
      })();
      for (const t of sessions) {
        githubTokens.delete(t.token_hash);
        appPeople.delete(t.token_hash);
      }
      return c.json(
        { ok: true as const, deletedPackages: removed.length, keptPackages: owned.length - removed.length },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/tokens',
      tags: ['Accounts'],
      summary: 'Tokens of the current user',
      security,
      responses: { 200: json(z.object({ items: z.array(TokenSchema) }), 'Tokens'), 401: errors[401] },
    }),
    (c) => {
      const rows = db
        .prepare('SELECT id, name, kind, expires_at, created_at FROM tokens WHERE user_id = ? ORDER BY id')
        .all(currentUser(c).id) as Array<{
        id: number;
        name: string;
        kind: 'session' | 'api';
        expires_at: string | null;
        created_at: string;
      }>;
      return c.json(
        {
          items: rows.map((r) => ({
            id: r.id,
            name: r.name,
            kind: r.kind,
            expiresAt: r.expires_at,
            createdAt: r.created_at,
          })),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/tokens',
      tags: ['Accounts'],
      summary: 'Creates an API token',
      description: 'The token is returned only once: only its hash is kept.',
      security,
      request: {
        body: {
          required: true,
          content: { 'application/json': { schema: z.object({ name: z.string().min(1).max(100) }) } },
        },
      },
      responses: {
        201: json(z.object({ id: z.number().int(), token: z.string() }), 'Token created'),
        400: errors[400],
        401: errors[401],
      },
    }),
    (c) => {
      const user = currentUser(c);
      const t = issueToken(db, user.id, 'api', c.req.valid('json').name);
      audit(c, 'token.create', 'success', String(t.id));
      return c.json({ id: t.id, token: t.token }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/tokens/{id}',
      tags: ['Accounts'],
      summary: 'Revokes a token',
      security,
      request: { params: IdParam },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'Token revoked'),
        401: errors[401],
        404: errors[404],
      },
    }),
    (c) => {
      const info = db
        .prepare('DELETE FROM tokens WHERE id = ? AND user_id = ?')
        .run(c.req.valid('param').id, currentUser(c).id);
      if (info.changes === 0) throw new HttpError(404, 'NOT_FOUND', 'token not found');
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/users',
      tags: ['Accounts'],
      summary: 'Lists the users (admin)',
      security,
      responses: {
        200: json(z.object({ items: z.array(UserSchema) }), 'Users'),
        401: errors[401],
        403: errors[403],
      },
    }),
    (c) => {
      require(c, 'user.manage');
      return c.json(
        {
          items: (db.prepare('SELECT * FROM users ORDER BY id').all() as UserRow[]).map((r) =>
            userDto(toUser(r)),
          ),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/users',
      tags: ['Accounts'],
      summary: 'Creates a user (admin)',
      security,
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({ email: z.string().email(), password: z.string().min(12), role: RoleSchema }),
            },
          },
        },
      },
      responses: {
        201: json(UserSchema, 'User created'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        409: errors[409],
      },
    }),
    (c) => {
      require(c, 'user.manage');
      if (options.company)
        throw new HttpError(
          403,
          'DIRECTORY_MANAGED',
          'accounts come from the directory of the company: a password would outlive them',
        );
      const body = c.req.valid('json');
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(body.email.trim()))
        throw new HttpError(409, 'EMAIL_TAKEN', 'an account already exists for this address');
      const user = createUser(db, body.email, body.password, body.role);
      audit(c, 'user.create', 'success', user.email, { role: user.role });
      return c.json(userDto(user), 201);
    },
  );

  // --- Catalogs ------------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/catalogs',
      tags: ['Catalogs'],
      summary: 'Lists the visible catalogs',
      responses: { 200: json(z.object({ items: z.array(CatalogSchema) }), 'Catalogs') },
    }),
    (c) => {
      const rows = (db.prepare('SELECT * FROM catalogs ORDER BY slug').all() as CatalogRow[]).filter((r) =>
        allowed(c, 'catalog.read', r),
      );
      return c.json({ items: rows.map(catalogDto) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/catalogs',
      tags: ['Catalogs'],
      summary: 'Creates a catalog (admin)',
      security,
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
                name: z.string().min(1).max(200),
                description: z.string().max(2000).optional(),
                visibility: z.enum(['public', 'private']).default('public'),
              }),
            },
          },
        },
      },
      responses: {
        201: json(CatalogSchema, 'Catalog created'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        409: errors[409],
      },
    }),
    (c) => {
      require(c, 'catalog.create');
      const body = c.req.valid('json');
      if (catalogBySlug(body.slug))
        throw new HttpError(409, 'SLUG_TAKEN', `catalog "${body.slug}" already exists`);
      db.prepare(
        'INSERT INTO catalogs (slug, name, description, visibility, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(body.slug, body.name, body.description ?? null, body.visibility, new Date().toISOString());
      audit(c, 'catalog.create', 'success', body.slug, { visibility: body.visibility });
      return c.json(catalogDto(catalogBySlug(body.slug)!), 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/catalogs/{slug}',
      tags: ['Catalogs'],
      summary: 'Details of a catalog',
      request: { params: SlugParam },
      responses: { 200: json(CatalogSchema, 'Catalog'), 404: errors[404] },
    }),
    (c) => c.json(catalogDto(readableCatalog(c, c.req.valid('param').slug)), 200),
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/catalogs/{slug}/members/{userId}',
      tags: ['Catalogs'],
      summary: 'Gives a user a role in a catalog',
      security,
      request: {
        params: SlugParam.extend({
          userId: z.coerce
            .number()
            .int()
            .positive()
            .openapi({ param: { name: 'userId', in: 'path' } }),
        }),
        body: { required: true, content: { 'application/json': { schema: z.object({ role: RoleSchema }) } } },
      },
      responses: {
        200: json(
          z.object({ catalog: z.string(), userId: z.number().int(), role: RoleSchema }),
          'Role assigned',
        ),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { slug, userId } = c.req.valid('param');
      const catalog = readableCatalog(c, slug);
      require(c, 'catalog.manage', catalog);
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId))
        throw new HttpError(404, 'NOT_FOUND', 'user not found');
      const { role } = c.req.valid('json');
      db.prepare(
        'INSERT INTO catalog_members (catalog_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT (catalog_id, user_id) DO UPDATE SET role = excluded.role',
      ).run(catalog.id, userId, role);
      audit(c, 'catalog.member.set', 'success', slug, { userId, role });
      return c.json({ catalog: slug, userId, role }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/catalogs/{slug}/members/{userId}',
      tags: ['Catalogs'],
      summary: 'Removes a member from a catalog',
      security,
      request: {
        params: SlugParam.extend({
          userId: z.coerce
            .number()
            .int()
            .positive()
            .openapi({ param: { name: 'userId', in: 'path' } }),
        }),
      },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'Member removed'),
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { slug, userId } = c.req.valid('param');
      const catalog = readableCatalog(c, slug);
      require(c, 'catalog.manage', catalog);
      db.prepare('DELETE FROM catalog_members WHERE catalog_id = ? AND user_id = ?').run(catalog.id, userId);
      audit(c, 'catalog.member.remove', 'success', slug, { userId });
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/catalogs/{slug}/export/{format}',
      tags: ['Catalogs'],
      summary: 'Exports the catalog in the native marketplace format of a tool',
      description:
        'Produces the content of `.claude-plugin/marketplace.json` (Claude Code), `.agents/plugins/marketplace.json` (Codex), `.github/plugin/marketplace.json` (Copilot CLI) or `.cursor-plugin/marketplace.json` (Cursor). By default, only the packages that are also native plugins are exported.',
      request: {
        params: SlugParam.extend({
          format: MarketplaceFormatSchema.openapi({ param: { name: 'format', in: 'path' } }),
        }),
        query: z.object({
          all: z
            .enum(['true', 'false'])
            .optional()
            .openapi({ description: 'Also includes the packages that are not native plugins.' }),
        }),
      },
      responses: {
        200: json(
          z.object({
            path: z.string(),
            marketplace: z.record(z.string(), z.unknown()),
            skipped: z.array(z.string()),
          }),
          'Marketplace exported',
        ),
        404: errors[404],
      },
    }),
    (c) => {
      const { slug, format } = c.req.valid('param');
      const catalog = readableCatalog(c, slug);
      const rows = db
        .prepare("SELECT * FROM packages WHERE catalog_id = ? AND status = 'published' ORDER BY name")
        .all(catalog.id) as PackageRow[];
      const input: Catalog = {
        name: catalog.slug,
        ...(catalog.description ? { description: catalog.description } : {}),
        owner: { name: catalog.name },
        entries: rows.map((r) => ({
          name: r.name,
          source: r.latest_ref ? `${r.source}#${r.latest_ref}` : r.source,
          ...(r.description ? { description: r.description } : {}),
          ...(r.latest_version ? { version: r.latest_version } : {}),
          ...(r.license ? { license: r.license } : {}),
          tags: JSON.parse(r.tags) as string[],
          nativePlugin: r.native_plugin === 1,
        })),
      };
      const out = exportMarketplace(input, format as MarketplaceFormat, {
        includeAll: c.req.valid('query').all === 'true',
      });
      return c.json(
        { path: out.path, marketplace: out.json, skipped: out.diagnostics.map((d) => d.message) },
        200,
      );
    },
  );

  // --- Packages ------------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages',
      tags: ['Packages'],
      summary: 'Lists and searches the packages',
      request: {
        query: z.object({
          q: z.string().max(200).optional().openapi({
            description:
              'Words or a need in plain words ("relire mon code"), in any language of the site: small words are dropped, each word also stands for its synonyms, and whole words are compared with the name, titles, tags, contents, descriptions and examples of each package. When some packages match every word, the others are left out unless they match a part of it as well; at least half of the words must match.',
          }),
          tool: ToolSchema.optional().openapi({
            description: 'Keeps only the packages compatible with this tool.',
          }),
          catalog: z.string().optional(),
          author: z
            .string()
            .regex(/^[A-Za-z0-9_-]{1,39}$/)
            .optional()
            .openapi({
              description:
                'Keeps only the packages whose GitHub repository belongs to this account or organisation (letter case ignored).',
            }),
          tag: z
            .string()
            .max(40)
            .optional()
            .openapi({ description: 'Keeps only the packages with this tag.' }),
          featured: z
            .enum(['true', 'false'])
            .optional()
            .openapi({ description: 'Only the featured packages.' }),
          fileFor: ChatAppSchema.optional().openapi({
            description: 'Only the packages whose skills are added to this application from a file.',
          }),
          collection: z
            .string()
            .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
            .optional()
            .openapi({ description: 'Keeps only the packages that this collection installs.' }),
          choices: z.enum(['selected', 'all']).default('selected').openapi({
            description: '`all`: with `collection`, the packages it only offers too, after the others.',
          }),
          sort: z
            .enum(['relevance', 'updated', 'name', 'stars', 'rating', 'trending', 'installs'])
            .default('relevance')
            .openapi({
              description:
                '`relevance`: best matches first when searching, the order of the collection or featured packages first otherwise. `stars`: most GitHub stars. `rating`: best rated (a mean based on few ratings counts less). `trending`: stars gained, recent reviews and installs over the last week. `installs`: most installed.',
            }),
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(100).default(20),
          lang: LangQuery,
        }),
      },
      responses: {
        200: json(
          z.object({
            items: z.array(PackageSchema),
            total: z.number().int(),
            page: z.number().int(),
            pageSize: z.number().int(),
            partial: z.boolean().optional().openapi({
              description:
                'True when no package matches the whole request `q`: the items, if any, are only the closest.',
            }),
            corrected: z.string().optional().openapi({
              description:
                'The request that was searched instead of `q`, when no package has one of its words and a known word is close to it ("powerpint": "powerpoint").',
            }),
          }),
          'Packages',
        ),
        400: errors[400],
      },
    }),
    (c) => {
      const { q, tool, catalog, author, tag, featured, fileFor, collection, choices, sort } =
        c.req.valid('query');
      const { page, pageSize, lang } = c.req.valid('query');
      const catalogs = (db.prepare('SELECT * FROM catalogs').all() as CatalogRow[]).filter(
        (r) => allowed(c, 'package.read', r) && (!catalog || r.slug === catalog),
      );
      const list = () => {
        const translations = translationsIn(lang);
        let order: Map<number, CollectionPackageRow> | undefined;
        if (collection) {
          const col = collectionBySlug(collection);
          const members = col ? membersOf(col.id) : [];
          order = new Map(
            members.filter((m) => choices === 'all' || m.selected === 1).map((m) => [m.package_id, m]),
          );
        }
        const slugById = new Map(catalogs.map((r) => [r.id, r.slug]));
        const asked = parseQuery(q ?? '');
        const search = asked.terms.length > 0 ? searchDocs() : undefined;
        const corrected = search && correct(q!, search.index);
        const query = corrected ? parseQuery(corrected) : asked;
        const { terms } = query;
        const all = search ? matchAll(search.index, query) : [];
        const matchOf = new Map([...(search?.docs.keys() ?? [])].map((id, i) => [id, all[i]!]));
        const matches = new Map<number, Match>();
        const wanted = publishedPackages().filter(({ row: r, tools, tags, owner }) => {
          if (!slugById.has(r.catalog_id)) return false;
          if (tool && !tools.has(tool)) return false;
          if (author && owner !== author.toLowerCase()) return false;
          if (featured === 'true' && r.featured !== 1) return false;
          if (order && !order.has(r.id)) return false;
          if (fileFor && !latestOf(r).fileFor.includes(fileFor)) return false;
          if (tag && !tags.has(tag.toLowerCase())) return false;
          if (!search) return true;
          const m = matchOf.get(r.id)!;
          if (m.matched === 0) return false;
          matches.set(r.id, m);
          return true;
        });
        let rows = wanted.map((p) => p.row);
        const found = [...matches.values()];
        if (terms.length > 0) {
          weigh(found, query, all.length);
          const keep = keeper(found, query);
          rows = rows.filter((r) => keep(matches.get(r.id)!));
        }
        // Relevance: how many words of the request match, and where; a featured package wins a close match.
        const score = (r: PackageRow): number => r.featured * 25 + (matches.get(r.id)?.score ?? 0);
        const ratings = allRatings();
        const installs = allInstalls();
        const starsOf = (r: PackageRow): number => r.github_stars ?? -1;
        const byName = (a: PackageRow, b: PackageRow): number => alphabetical(a.name, b.name);
        if (sort === 'updated') rows.sort((a, b) => alphabetical(b.updated_at, a.updated_at));
        else if (sort === 'stars') rows.sort((a, b) => starsOf(b) - starsOf(a) || byName(a, b));
        else if (sort === 'installs')
          rows.sort(
            (a, b) =>
              (installs.get(b.id) ?? 0) - (installs.get(a.id) ?? 0) ||
              starsOf(b) - starsOf(a) ||
              byName(a, b),
          );
        else if (sort === 'rating')
          rows.sort(
            (a, b) =>
              ratingScore(ratings.get(b.id)) - ratingScore(ratings.get(a.id)) ||
              starsOf(b) - starsOf(a) ||
              byName(a, b),
          );
        else if (sort === 'trending') {
          const today = new Date().toISOString().slice(0, 10);
          const trend = memory.get(`trend ${today}`, () => trendScores(db));
          rows.sort(
            (a, b) =>
              (trend.get(b.id) ?? 0) - (trend.get(a.id) ?? 0) || starsOf(b) - starsOf(a) || byName(a, b),
          );
        } else if (sort === 'relevance' && terms.length === 0 && order)
          rows.sort((a, b) => order.get(a.id)!.position - order.get(b.id)!.position || byName(a, b));
        else if (sort === 'relevance' && (terms.length > 0 || rows.some((r) => r.featured === 1)))
          rows.sort((a, b) => score(b) - score(a) || starsOf(b) - starsOf(a) || byName(a, b));
        const items = rows.slice((page - 1) * pageSize, page * pageSize).map((r) => ({
          ...packageDto(r, slugById.get(r.catalog_id)!, { ratings, installs, translations }, lang),
          ...(order ? { choice: choiceDto(order.get(r.id)!, lang) } : {}),
          // What the person will be able to ask: under each box of a profession, and once ahub has installed it.
          examples: examplesOf(r.id, lang).slice(0, 1),
        }));
        return {
          items,
          total: rows.length,
          page,
          pageSize,
          ...(terms.length > 0 ? { partial: isPartial(found, query) } : {}),
          ...(corrected ? { corrected } : {}),
        };
      };
      // `ahub` and the app read the whole list each time they start, and it is the same for every visitor
      // without an account who may read the same catalogs. Searches are too varied to be worth keeping.
      if (c.get('user') || q || sort === 'trending') return c.json(list(), 200);
      const key = [
        'list',
        catalogs.map((r) => r.id),
        tool,
        author,
        tag,
        featured,
        fileFor,
        collection,
        choices,
      ];
      const text = memory.text(JSON.stringify([...key, sort, page, pageSize, lang]), () =>
        JSON.stringify(list()),
      );
      // The text of the same answer, already written.
      return c.body(text, 200, { 'content-type': 'application/json' }) as unknown as ReturnType<
        typeof c.json<ReturnType<typeof list>, 200>
      >;
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/packages',
      tags: ['Packages'],
      summary: 'Adds a repository to the catalog',
      description:
        'Reads the tags and the manifests of the repository, indexes the versions and their content, and scans each version. No code from the repository is executed. Editors add any repository; other accounts signed in with GitHub add the public GitHub repositories they can write to. A package is published at once when a version passes the security scan. With `dryRun`, nothing is written: the answer shows what would be published.',
      security,
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                source: z.string().min(1).openapi({
                  description:
                    'OpenAPM reference of the repository: `owner/repo`, `host/owner/repo/subfolder` or a git URL.',
                  example: 'agenteca/agenteca-registry/examples/hello-agent',
                }),
                catalog: z.string().default('default'),
                name: z
                  .string()
                  .regex(/^[a-z0-9][a-z0-9._-]{0,99}$/)
                  .optional(),
                tags: z.array(z.string().max(40)).max(20).optional(),
                tools: z
                  .array(ToolSchema)
                  .min(1)
                  .max(ToolSchema.options.length)
                  .optional()
                  .openapi({
                    description:
                      'Compatible tools, for a package that does not declare them (for example a native plugin of a single tool). Kept when the package is refreshed.',
                    example: ['claude'],
                  }),
                dryRun: z
                  .boolean()
                  .optional()
                  .openapi({ description: 'Reads and scans without writing anything.' }),
              }),
            },
          },
        },
      },
      responses: {
        200: json(PreviewSchema, 'Preview (dryRun): nothing written'),
        201: json(
          z.object({
            package: PackageSchema,
            versions: z.array(z.string()),
            skipped: z.array(z.object({ ref: z.string(), reason: z.string() })),
          }),
          'Package indexed',
        ),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
        409: errors[409],
        422: errors[422],
        429: errors[429],
        502: errors[502],
      },
    }),
    async (c) => {
      const body = c.req.valid('json');
      const catalog = readableCatalog(c, body.catalog);
      const user = currentUser(c);
      const editor = allowed(c, 'package.publish', catalog);
      let repo: GitHubRepo | undefined;
      if (!editor) {
        require(c, 'package.submit', catalog);
        takeAttempt(c);
        repo = await assertMaintainer(c, body.source);
      }
      const now = repo ?? (await repositoryAt(body.source));
      const insp = await inspectSource(body.source, options.indexer);
      // The same repository is listed once per catalog: adding it again reads it again.
      const listed = db
        .prepare('SELECT * FROM packages WHERE catalog_id = ? AND source = ?')
        .get(catalog.id, insp.source) as PackageRow | undefined;
      if (listed && body.name && body.name !== listed.name)
        throw new HttpError(
          409,
          'ALREADY_LISTED',
          `this repository is already in the catalog as "${listed.name}"`,
        );
      const name = listed?.name ?? body.name ?? insp.name;
      const existing =
        listed ??
        (db.prepare('SELECT * FROM packages WHERE catalog_id = ? AND name = ?').get(catalog.id, name) as
          PackageRow | undefined);
      const sameSource = existing?.source === insp.source;
      // Another repository than the one listed: only the person who added it, and can write to this
      // one too, confirms it by adding it again.
      const replaced = existing && sameSource && isAnotherRepository(existing, now?.id);
      if (replaced && (!repo || existing.owner_user_id !== user.id)) {
        checkRepository(db, existing.id, now?.id);
        audit(c, 'package.publish', 'denied', existing.name, { reason: 'another repository' });
        throw anotherRepository('the catalog team has to confirm it');
      }
      if (body.dryRun)
        return c.json(
          previewDto(
            insp,
            name,
            !existing || (sameSource && canManage(c, existing, catalog)),
            listed,
            body.tools,
          ),
          200,
        );
      if (existing && sameSource && !canManage(c, existing, catalog))
        throw new HttpError(409, 'ALREADY_LISTED', `"${name}" is already in this catalog`);
      if (!editor && !existing) {
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const added = (
          db
            .prepare('SELECT COUNT(*) AS n FROM packages WHERE owner_user_id = ? AND created_at > ?')
            .get(user.id, since) as { n: number }
        ).n;
        if (added >= (limits.submissionsPerDay ?? 20))
          throw new HttpError(429, 'RATE_LIMITED', 'daily limit of new packages reached; try again tomorrow');
      }
      const review = await ext.publishGate.review({
        catalog: { id: catalog.id, slug: catalog.slug, visibility: catalog.visibility },
        packageName: name,
        source: body.source,
        actor: user,
        scanBlocked: insp.latestClean === undefined,
      });
      if (review.decision === 'reject') {
        audit(c, 'package.publish', 'denied', name, { reason: review.reason });
        throw new HttpError(422, 'PUBLICATION_REJECTED', review.reason ?? 'publication refused');
      }
      const result = writeIndex(db, catalog.id, insp, {
        name,
        ...(body.tags ? { tags: body.tags } : {}),
        ...(body.tools ? { tools: body.tools } : {}),
        status: review.decision === 'pending' ? 'pending' : 'published',
        ownerUserId: user.id,
      });
      if (replaced && now?.id !== undefined) acceptRepository(db, result.packageId, now.id);
      else checkRepository(db, result.packageId, now?.id);
      if (now?.stars !== undefined) recordStars(db, result.packageId, now.stars);
      audit(c, 'package.publish', 'success', result.name, {
        catalog: catalog.slug,
        versions: result.versions,
        status: result.status,
      });
      return c.json(
        {
          package: packageDto(packageById(result.packageId), catalog.slug),
          versions: result.versions,
          skipped: result.skipped,
        },
        201,
      );
    },
  );

  const details = (c: Context<Env>, id: number, lang?: Lang): PackageDto => {
    const { pkg, catalog } = readablePackage(c, id);
    return { ...packageDto(pkg, catalog.slug, undefined, lang), examples: examplesOf(pkg.id, lang) };
  };
  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}',
      tags: ['Packages'],
      summary: 'Details of a package',
      request: { params: IdParam, query: z.object({ lang: LangQuery }) },
      responses: { 200: json(PackageSchema, 'Package'), 404: errors[404] },
    }),
    (c) => c.json(details(c, c.req.valid('param').id, c.req.valid('query').lang), 200),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/catalogs/{slug}/packages/{name}',
      tags: ['Packages'],
      summary: 'Details of a package, from its name in a catalog',
      description: 'The name is the one of `ahub add <name>@<catalog>`: a catalog has it once.',
      request: {
        params: SlugParam.extend({
          name: z
            .string()
            .min(1)
            .max(200)
            .openapi({ param: { name: 'name', in: 'path' }, example: 'code-review' }),
        }),
        query: z.object({ lang: LangQuery }),
      },
      responses: { 200: json(PackageSchema, 'Package'), 404: errors[404] },
    }),
    (c) => {
      const { slug, name } = c.req.valid('param');
      const catalog = readableCatalog(c, slug);
      const found = db
        .prepare('SELECT id FROM packages WHERE catalog_id = ? AND name = ?')
        .get(catalog.id, name) as { id: number } | undefined;
      const missing = new HttpError(404, 'NOT_FOUND', `package "${name}" not found`);
      if (!found) throw missing;
      try {
        return c.json(details(c, found.id, c.req.valid('query').lang), 200);
      } catch (e) {
        // The same answer for a package that this person cannot read: its number would tell it exists.
        throw e instanceof HttpError && e.status === 404 ? missing : e;
      }
    },
  );

  const EXAMPLE_LANGUAGES = ['en', ...TRANSLATED_LANGUAGES] as const;
  /** Examples in a language, English when it has none. */
  const examplesOf = (packageId: number, lang?: string): string[] => {
    const rows = db
      .prepare('SELECT locale, text FROM package_examples WHERE package_id = ? ORDER BY position')
      .all(packageId) as Array<{ locale: string; text: string }>;
    const inLang = rows.filter((r) => r.locale === (lang ?? 'en'));
    return (inLang.length > 0 ? inLang : rows.filter((r) => r.locale === 'en')).map((r) => r.text);
  };
  const ExamplesSchema = z
    .object(
      Object.fromEntries(
        EXAMPLE_LANGUAGES.map((l) => [l, z.array(z.string().trim().min(1).max(200)).max(5).optional()]),
      ) as Record<(typeof EXAMPLE_LANGUAGES)[number], z.ZodOptional<z.ZodArray<z.ZodString>>>,
    )
    .openapi('PackageExamples', {
      description:
        'Up to five examples of requests per language (en, fr, es, zh, hi); an empty list removes a language.',
    });

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/examples',
      tags: ['Packages'],
      summary: 'Examples of requests a package answers, in every language',
      request: { params: IdParam },
      responses: { 200: json(ExamplesSchema, 'Examples'), 404: errors[404] },
    }),
    (c) => {
      const { pkg } = readablePackage(c, c.req.valid('param').id);
      const out: Record<string, string[]> = {};
      for (const r of db
        .prepare('SELECT locale, text FROM package_examples WHERE package_id = ? ORDER BY locale, position')
        .all(pkg.id) as Array<{ locale: string; text: string }>)
        (out[r.locale] ??= []).push(r.text);
      return c.json(out, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/packages/{id}/examples',
      tags: ['Packages'],
      summary: 'Sets the examples of requests of a package (maintainer or editor)',
      description:
        'Replaces the examples of each language given; the languages left out keep theirs. They are shown on the page of the package and searched.',
      security,
      request: {
        params: IdParam,
        body: { required: true, content: { 'application/json': { schema: ExamplesSchema } } },
      },
      responses: {
        200: json(ExamplesSchema, 'Examples saved'),
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg, catalog } = readablePackage(c, c.req.valid('param').id);
      requireManage(c, pkg, catalog, 'package.examples');
      const body = c.req.valid('json') as Partial<Record<string, string[]>>;
      const now = new Date().toISOString();
      const write = db.transaction(() => {
        for (const [locale, list] of Object.entries(body)) {
          if (!list) continue;
          db.prepare('DELETE FROM package_examples WHERE package_id = ? AND locale = ?').run(pkg.id, locale);
          list.forEach((text, i) =>
            db
              .prepare(
                'INSERT INTO package_examples (package_id, locale, position, text, updated_at) VALUES (?, ?, ?, ?, ?)',
              )
              .run(pkg.id, locale, i, text, now),
          );
        }
      });
      write();
      audit(c, 'package.examples', 'success', pkg.name, { languages: Object.keys(body) });
      const out: Record<string, string[]> = {};
      for (const r of db
        .prepare('SELECT locale, text FROM package_examples WHERE package_id = ? ORDER BY locale, position')
        .all(pkg.id) as Array<{ locale: string; text: string }>)
        (out[r.locale] ??= []).push(r.text);
      return c.json(out, 200);
    },
  );

  const TITLE_MAX = 80;
  const titlesOf = (packageId: number): Record<string, string> =>
    Object.fromEntries(
      (
        db
          .prepare('SELECT locale, text FROM package_titles WHERE package_id = ? ORDER BY locale')
          .all(packageId) as Array<{ locale: string; text: string }>
      ).map((r) => [r.locale, r.text]),
    );
  const TitlesSchema = z
    .object(
      Object.fromEntries(
        EXAMPLE_LANGUAGES.map((l) => [l, z.string().trim().min(1).max(TITLE_MAX).optional()]),
      ) as Record<(typeof EXAMPLE_LANGUAGES)[number], z.ZodOptional<z.ZodString>>,
    )
    .openapi('PackageTitles', { description: 'Clear name per language (en, fr, es, zh, hi).' });

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/titles',
      tags: ['Packages'],
      summary: 'Clear names of a package, in every language',
      request: { params: IdParam },
      responses: { 200: json(TitlesSchema, 'Titles'), 404: errors[404] },
    }),
    (c) => c.json(titlesOf(readablePackage(c, c.req.valid('param').id).pkg.id), 200),
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/packages/{id}/titles',
      tags: ['Packages'],
      summary: 'Sets the clear names of a package (maintainer or editor)',
      description:
        'What the package does, in a few words anyone understands ("Create and edit Word documents" for docx). It is shown before the technical name, which does not change, and it is searched. The languages left out keep theirs; `null` removes one.',
      security,
      request: {
        params: IdParam,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object(
                Object.fromEntries(
                  EXAMPLE_LANGUAGES.map((l) => [
                    l,
                    z.string().trim().min(1).max(TITLE_MAX).nullable().optional(),
                  ]),
                ) as Record<(typeof EXAMPLE_LANGUAGES)[number], z.ZodOptional<z.ZodNullable<z.ZodString>>>,
              ),
            },
          },
        },
      },
      responses: {
        200: json(TitlesSchema, 'Titles saved'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg, catalog } = readablePackage(c, c.req.valid('param').id);
      requireManage(c, pkg, catalog, 'package.titles');
      const body = c.req.valid('json') as Partial<Record<string, string | null>>;
      const now = new Date().toISOString();
      db.transaction(() => {
        for (const [locale, text] of Object.entries(body)) {
          if (text === undefined) continue;
          if (text === null)
            db.prepare('DELETE FROM package_titles WHERE package_id = ? AND locale = ?').run(pkg.id, locale);
          else
            db.prepare(
              `INSERT INTO package_titles (package_id, locale, text, updated_at) VALUES (?, ?, ?, ?)
               ON CONFLICT (package_id, locale) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
            ).run(pkg.id, locale, text, now);
        }
      })();
      audit(c, 'package.titles', 'success', pkg.name, { languages: Object.keys(body) });
      return c.json(titlesOf(pkg.id), 200);
    },
  );

  const qualityFor = (pkg: PackageRow) => {
    const latest = latestVersionRow(pkg);
    return qualityOf({
      scan: scanOf(latest),
      tagged: pkg.latest_ref !== null,
      description: pkg.custom_description ?? pkg.description,
      license: pkg.license,
      readme: Boolean(latest?.readme?.trim()),
      tools: namedTools(JSON.parse(pkg.tools) as string[]),
      allTools: namedTools(ToolSchema.options),
    });
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/quality',
      tags: ['Packages'],
      summary: 'Quality checklist of a package',
      request: { params: IdParam },
      responses: { 200: json(QualitySchema, 'Quality'), 404: errors[404] },
    }),
    (c) => c.json(qualityFor(readablePackage(c, c.req.valid('param').id).pkg), 200),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/badge.svg',
      tags: ['Packages'],
      summary: 'Badge for the README of a package',
      description:
        'SVG image "Agenteca | 16 tools · ★ 4.5": the number of tools the package installs into, and its rating when it has one. Kept an hour by browsers and image proxies.',
      request: { params: IdParam },
      responses: {
        200: { content: { 'image/svg+xml': { schema: z.string() } }, description: 'Badge' },
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg } = readablePackage(c, c.req.valid('param').id);
      const svg = badgeSvg(packageBadge(namedTools(JSON.parse(pkg.tools) as string[]), ratingOf(db, pkg.id)));
      return c.body(svg, 200, {
        'content-type': 'image/svg+xml; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      });
    },
  );

  const DescriptionSchema = z
    .object({
      language: z.enum(TRANSLATED_LANGUAGES),
      text: z.string(),
      stale: z.boolean().openapi({
        description: 'Made from an earlier description of the package: no longer served until it is updated.',
      }),
      updatedAt: z.string(),
    })
    .openapi('DescriptionTranslation');
  const LanguageParam = IdParam.extend({
    language: z
      .enum(TRANSLATED_LANGUAGES)
      .openapi({ param: { name: 'language', in: 'path' }, example: 'fr' }),
  });
  const translationRows = (pkg: PackageRow) => {
    const original = pkg.custom_description ?? pkg.description ?? '';
    return (
      db
        .prepare('SELECT * FROM package_descriptions WHERE package_id = ? ORDER BY locale')
        .all(pkg.id) as Array<{ locale: string; text: string; updated_at: string } & TranslatedFrom>
    ).map((r) => ({
      language: r.locale as (typeof TRANSLATED_LANGUAGES)[number],
      text: r.text,
      stale: !stillTranslates(r, original),
      updatedAt: r.updated_at,
    }));
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/descriptions',
      tags: ['Packages'],
      summary: 'Translations of the description of a package',
      request: { params: IdParam },
      responses: {
        200: json(
          z.object({ original: z.string().nullable(), items: z.array(DescriptionSchema) }),
          'Translations',
        ),
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg } = readablePackage(c, c.req.valid('param').id);
      return c.json(
        { original: pkg.custom_description ?? pkg.description, items: translationRows(pkg) },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/packages/{id}/descriptions/{language}',
      tags: ['Packages'],
      summary: 'Sets the translation of the description in a language (maintainer or editor)',
      description:
        'The translation is tied to the current description: when the package publishes another one, it is no longer served until it is translated again. A change of a few words in a long description keeps it.',
      security,
      request: {
        params: LanguageParam,
        body: {
          required: true,
          content: { 'application/json': { schema: z.object({ text: z.string().trim().min(1).max(1000) }) } },
        },
      },
      responses: {
        200: json(DescriptionSchema, 'Translation saved'),
        401: errors[401],
        403: errors[403],
        404: errors[404],
        409: errors[409],
      },
    }),
    (c) => {
      const { id, language } = c.req.valid('param');
      const { pkg, catalog } = readablePackage(c, id);
      requireManage(c, pkg, catalog, 'package.translate');
      const original = pkg.custom_description ?? pkg.description;
      if (!original)
        throw new HttpError(409, 'NO_DESCRIPTION', 'this package has no description to translate');
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO package_descriptions (package_id, locale, text, source_hash, source_text, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (package_id, locale) DO UPDATE SET text = excluded.text, source_hash = excluded.source_hash,
           source_text = excluded.source_text, updated_at = excluded.updated_at`,
      ).run(pkg.id, language, c.req.valid('json').text, textHash(original), original, now);
      audit(c, 'package.translate', 'success', pkg.name, { language });
      return c.json(
        translationRows(pkg).find((t) => t.language === language)!,
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/packages/{id}/descriptions/{language}',
      tags: ['Packages'],
      summary: 'Removes the translation of the description in a language (maintainer or editor)',
      security,
      request: { params: LanguageParam },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'Translation removed'),
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { id, language } = c.req.valid('param');
      const { pkg, catalog } = readablePackage(c, id);
      requireManage(c, pkg, catalog, 'package.translate');
      db.prepare('DELETE FROM package_descriptions WHERE package_id = ? AND locale = ?').run(
        pkg.id,
        language,
      );
      audit(c, 'package.translate', 'success', pkg.name, { language, removed: true });
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/packages/{id}/refresh',
      tags: ['Packages'],
      summary: 'Reads the repository of a package again (maintainer or editor)',
      description:
        'New version tags are also picked up automatically every few hours. When the address on GitHub leads to another repository than the one added, nothing is read (409 `REPOSITORY_CHANGED`) until an editor sends `acceptRepository`.',
      security,
      request: {
        params: IdParam,
        body: {
          required: false,
          content: {
            'application/json': {
              schema: z.object({
                acceptRepository: z.boolean().optional().openapi({
                  description: 'The repository now at this address is the right one (editor).',
                }),
              }),
            },
          },
        },
      },
      responses: {
        200: json(z.object({ package: PackageSchema, versions: z.array(z.string()) }), 'Package reindexed'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
        409: errors[409],
        422: errors[422],
        429: errors[429],
        502: errors[502],
      },
    }),
    async (c) => {
      const { pkg, catalog } = readablePackage(c, c.req.valid('param').id);
      requireManage(c, pkg, catalog, 'package.refresh');
      const editor = allowed(c, 'package.publish', catalog);
      if (!editor) takeAttempt(c);
      const body =
        (c.req.header('content-type')?.includes('application/json') ? c.req.valid('json') : {}) ?? {};
      const now = await repositoryAt(pkg.source);
      if (body.acceptRepository && editor && now?.id !== undefined) {
        acceptRepository(db, pkg.id, now.id);
        audit(c, 'package.accept-repository', 'success', pkg.name, { repository: now.id });
      } else if (!checkRepository(db, pkg.id, now?.id))
        throw anotherRepository(
          editor
            ? 'send "acceptRepository" if it is the right one'
            : 'add it again if it is yours, or ask the catalog team',
        );
      const result = await indexPackage(db, catalog.id, pkg.source, { name: pkg.name }, options.indexer);
      if (now?.stars !== undefined) recordStars(db, pkg.id, now.stars);
      audit(c, 'package.refresh', 'success', pkg.name, { versions: result.versions });
      return c.json(
        {
          package: packageDto(
            db.prepare('SELECT * FROM packages WHERE id = ?').get(pkg.id) as PackageRow,
            catalog.slug,
          ),
          versions: result.versions,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/packages/{id}/claim',
      tags: ['Packages'],
      summary: 'Claims a package listed by someone else (a maintainer of its repository)',
      description:
        'For the authors of a repository that another account listed, for example a package added by the catalog team. The caller must be signed in with GitHub and able to write to the repository. The package becomes theirs unless its current maintainer can write to the repository too: then it stays with them. With `repository`, every package of the catalog from the same repository is claimed at once, except those that stay with a maintainer of the repository (listed in `kept`). With `dryRun`, nothing changes: the answer shows what would be claimed.',
      security,
      request: {
        params: IdParam,
        body: {
          required: false,
          content: {
            'application/json': {
              schema: z.object({
                repository: z
                  .boolean()
                  .optional()
                  .openapi({ description: 'Claims every package of the catalog from the same repository.' }),
                dryRun: z.boolean().optional().openapi({ description: 'Checks without changing anything.' }),
              }),
            },
          },
        },
      },
      responses: {
        200: json(
          z.object({
            dryRun: z.boolean(),
            packages: z
              .array(PackageSchema)
              .openapi({ description: 'Packages claimed, or claimable (dryRun).' }),
            kept: z
              .array(z.object({ id: z.number().int(), name: z.string(), owner: OwnerSchema.nullable() }))
              .openapi({
                description: 'Packages of the repository that stay with another maintainer of it.',
              }),
          }),
          'Claim',
        ),
        401: errors[401],
        403: errors[403],
        404: errors[404],
        409: errors[409],
        422: errors[422],
        429: errors[429],
        502: errors[502],
      },
    }),
    async (c) => {
      const { pkg, catalog } = readablePackage(c, c.req.valid('param').id);
      const body =
        (c.req.header('content-type')?.includes('application/json') ? c.req.valid('json') : {}) ?? {};
      const user = currentUser(c);
      if (pkg.status === 'removed')
        throw new HttpError(409, 'PACKAGE_REMOVED', 'a package taken down by a moderator cannot be claimed');
      if (!body.repository && pkg.owner_user_id === user.id)
        throw new HttpError(409, 'ALREADY_OWNER', 'you already maintain this package');
      require(c, 'package.submit', catalog);
      takeAttempt(c);
      const repo = await assertMaintainer(c, pkg.source, 'package.claim');
      if (!checkRepository(db, pkg.id, repo.id)) {
        audit(c, 'package.claim', 'denied', pkg.name, { reason: 'another repository' });
        throw anotherRepository('ask the catalog team');
      }
      const [owner, name] = repo.fullName.split('/') as [string, string];
      const sameRepo = (p: PackageRow): boolean => {
        const r = repositoryOf(p.source, githubHost!);
        return r !== undefined && `${r.owner}/${r.repo}`.toLowerCase() === repo.fullName.toLowerCase();
      };
      const candidates = body.repository
        ? (
            db
              .prepare("SELECT * FROM packages WHERE catalog_id = ? AND status != 'removed' ORDER BY name")
              .all(catalog.id) as PackageRow[]
          ).filter((p) => sameRepo(p) && !isAnotherRepository(p, repo.id))
        : [pkg];
      // Whether each current maintainer can write to the repository: asked once per account.
      const maintains = new Map<number, boolean>();
      const claimable: PackageRow[] = [];
      const kept: PackageRow[] = [];
      for (const p of candidates) {
        if (p.owner_user_id === user.id) continue;
        let ownerMaintains = false;
        if (p.owner_user_id !== null) {
          if (!maintains.has(p.owner_user_id)) {
            const login = (
              db.prepare('SELECT github_login FROM users WHERE id = ?').get(p.owner_user_id) as
                { github_login: string | null } | undefined
            )?.github_login;
            maintains.set(
              p.owner_user_id,
              login ? await viaGitHub(() => github!.canPushAs(githubToken(c), owner, name, login)) : false,
            );
          }
          ownerMaintains = maintains.get(p.owner_user_id)!;
        }
        (ownerMaintains ? kept : claimable).push(p);
      }
      if (!body.repository && kept.length > 0) {
        audit(c, 'package.claim', 'denied', pkg.name, {
          reason: 'maintained by a maintainer of the repository',
        });
        throw new HttpError(
          409,
          'OWNER_IS_MAINTAINER',
          `this package is maintained by @${ownerDto(pkg.owner_user_id)?.login}, who can write to ${repo.fullName}; ask them to hand it over`,
        );
      }
      if (!body.dryRun && claimable.length > 0) {
        const claim = db.prepare('UPDATE packages SET owner_user_id = ? WHERE id = ?');
        db.transaction(() => {
          for (const p of claimable) claim.run(user.id, p.id);
        })();
        for (const p of claimable)
          audit(c, 'package.claim', 'success', p.name, {
            catalog: catalog.slug,
            repository: repo.fullName,
            previousOwner: ownerDto(p.owner_user_id)?.login ?? null,
          });
      }
      return c.json(
        {
          dryRun: body.dryRun === true,
          packages: claimable.map((p) => packageDto(packageById(p.id), catalog.slug)),
          kept: kept.map((p) => ({ id: p.id, name: p.name, owner: ownerDto(p.owner_user_id) })),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/packages/{id}',
      tags: ['Packages'],
      summary: 'Deletes a package from the catalog (its maintainer or an administrator)',
      security,
      request: { params: IdParam },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'Package removed'),
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg, catalog } = readablePackage(c, c.req.valid('param').id);
      if (pkg.owner_user_id !== c.get('user')?.id || pkg.status === 'removed')
        require(c, 'package.delete', catalog);
      db.prepare('DELETE FROM packages WHERE id = ?').run(pkg.id);
      audit(c, 'package.delete', 'success', pkg.name, { catalog: catalog.slug });
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/versions',
      tags: ['Packages'],
      summary: 'Indexed versions of a package',
      request: { params: IdParam },
      responses: { 200: json(z.object({ items: z.array(VersionSchema) }), 'Versions'), 404: errors[404] },
    }),
    (c) => {
      const { pkg } = readablePackage(c, c.req.valid('param').id);
      const rows = db
        .prepare('SELECT * FROM package_versions WHERE package_id = ?')
        .all(pkg.id) as VersionRow[];
      return c.json({ items: rows.sort(mostRecentFirst).map(versionDto) }, 200);
    },
  );

  const VersionParam = IdParam.extend({
    version: z
      .string()
      .min(1)
      .openapi({ param: { name: 'version', in: 'path' }, example: '1.0.0' }),
  });
  const versionRow = (packageId: number, version: string): VersionRow => {
    const row = db
      .prepare('SELECT * FROM package_versions WHERE package_id = ? AND (version = ? OR ref = ?)')
      .get(packageId, version, version) as VersionRow | undefined;
    if (!row) throw new HttpError(404, 'NOT_FOUND', `version "${version}" not found`);
    return row;
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/versions/{version}',
      tags: ['Packages'],
      summary: 'Content of a version: primitives, files, scan findings',
      request: { params: VersionParam },
      responses: { 200: json(VersionDetailSchema, 'Version'), 404: errors[404] },
    }),
    (c) => {
      const { id, version } = c.req.valid('param');
      const { pkg } = readablePackage(c, id);
      const v = versionRow(pkg.id, version);
      const files = db
        .prepare('SELECT * FROM package_files WHERE version_id = ? ORDER BY path')
        .all(v.id) as FileRow[];
      const summary = JSON.parse(v.summary) as z.infer<typeof ContentsSchema>;
      return c.json(
        {
          ...versionDto(v),
          contents: {
            skills: summary.skills,
            agents: summary.agents,
            commands: summary.commands,
            instructions: summary.instructions,
            hooks: summary.hooks,
            workflows: summary.workflows,
            mcpServers: summary.mcpServers,
          },
          files: files.map((f) => ({
            path: f.path,
            size: f.size,
            sha256: f.sha256,
            hasContent: f.text_id !== null,
          })),
          findings: JSON.parse(v.findings) as Array<z.infer<typeof FindingSchema>>,
          chatApps: memory.get(`chatApps/${v.id}`, () => chatAppsOf(db, pkg, v)),
          readme: v.readme,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/versions/{version}/skills/{file}',
      tags: ['Packages'],
      summary: 'One skill as a file, for an application where a person adds it by hand',
      description:
        'For the applications listed in `chatApps` of the version. It is a ZIP archive, whatever its name: `.skill` is the one that the Claude app opens by itself. The files are the ones of the author, with `SOURCE.txt`, which says where they come from.',
      request: {
        params: VersionParam.extend({
          file: z
            .string()
            .regex(/^[a-z0-9-]{1,64}\.(?:skill|zip)$/)
            .openapi({ param: { name: 'file', in: 'path' }, example: 'docx.skill' }),
        }),
        query: z.object({ app: ChatAppSchema }),
      },
      responses: {
        200: { description: 'The ZIP file', content: { 'application/zip': { schema: z.any() } } },
        400: errors[400],
        404: errors[404],
      },
    }),
    (c) => {
      const { id, version, file } = c.req.valid('param');
      const { pkg, catalog } = readablePackage(c, id);
      const v = versionRow(pkg.id, version);
      const skill = file.replace(/\.(?:skill|zip)$/, '');
      const page = webUrl && catalog.visibility === 'public' ? `${webUrl}/packages/${pkg.id}` : undefined;
      const archive = skillZip(db, pkg, v, c.req.valid('query').app, skill, page);
      if (!archive) throw new HttpError(404, 'NOT_FOUND', 'this skill is not offered as a file');
      c.get('spend')(Math.floor(archive.length / LARGE_ANSWER));
      return c.body(new Uint8Array(archive), 200, {
        'content-type': file.endsWith('.skill') ? 'application/vnd.anthropic.skill' : 'application/zip',
        'content-disposition': `attachment; filename="${file}"`,
        'x-content-type-options': 'nosniff',
      });
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/packages/{id}/chat-apps',
      tags: ['Packages'],
      summary: 'Chooses the applications that take the skills of a package as ZIP files (editor)',
      description:
        'After having looked at what the skills need: a skill that calls a program or a service with a key does not work in these applications. Refused when the latest version does not follow their written rules.',
      security,
      request: {
        params: IdParam,
        body: {
          required: true,
          content: { 'application/json': { schema: z.object({ apps: z.array(ChatAppSchema).max(2) }) } },
        },
      },
      responses: {
        200: json(z.object({ apps: z.array(ChatAppSchema) }), 'Saved'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg, catalog } = readablePackage(c, c.req.valid('param').id);
      require(c, 'package.publish', catalog);
      const apps = [...new Set(c.req.valid('json').apps)].sort();
      const latest = latestVersionRow(pkg);
      for (const app of apps) {
        const why = latest ? chatAppRefusal(db, pkg, latest, app) : 'it has no version';
        if (why) throw new HttpError(400, 'NOT_SUITABLE', `${app}: ${why}`);
      }
      db.prepare('UPDATE packages SET chat_apps = ? WHERE id = ?').run(JSON.stringify(apps), pkg.id);
      audit(c, 'package.chatApps', 'success', pkg.name, { apps });
      return c.json({ apps }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/versions/{version}/file',
      tags: ['Packages'],
      summary: 'Text of a file, to read it before installing',
      request: {
        params: VersionParam,
        query: z.object({
          path: z.string().min(1).openapi({
            description: 'Path of the file in the package.',
            example: '.apm/skills/hello/SKILL.md',
          }),
        }),
      },
      responses: { 200: json(FileSchema, 'File'), 403: errors[403], 404: errors[404] },
    }),
    (c) => {
      const { id, version } = c.req.valid('param');
      const { pkg, catalog } = readablePackage(c, id);
      const v = versionRow(pkg.id, version);
      if (v.scan_blocked === 1 && !canManage(c, pkg, catalog))
        throw new HttpError(
          403,
          'SCAN_BLOCKED',
          'the files of a version blocked by the security scan are shown only to its maintainers',
        );
      const f = db
        .prepare(`${FILES_WITH_TEXT} WHERE f.version_id = ? AND f.path = ?`)
        .get(v.id, c.req.valid('query').path) as FileTextRow | undefined;
      if (!f) throw new HttpError(404, 'NOT_FOUND', 'file not found in this version');
      return c.json({ path: f.path, size: f.size, sha256: f.sha256, content: unpackText(f.content) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/versions/{version}/files',
      tags: ['Packages'],
      summary: 'Every file of a version with its text, in one request',
      description:
        'What ahub reads to show a package without cloning its repository. A file with no text (binary or too large) has `content: null`.',
      request: { params: VersionParam },
      responses: {
        200: json(z.object({ files: z.array(FileSchema) }), 'Files'),
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { id, version } = c.req.valid('param');
      const { pkg, catalog } = readablePackage(c, id);
      const v = versionRow(pkg.id, version);
      if (v.scan_blocked === 1 && !canManage(c, pkg, catalog))
        throw new HttpError(
          403,
          'SCAN_BLOCKED',
          'the files of a version blocked by the security scan are shown only to its maintainers',
        );
      const files = db
        .prepare(`${FILES_WITH_TEXT} WHERE f.version_id = ? ORDER BY f.path`)
        .all(v.id) as FileTextRow[];
      // Some hold several megabytes, all unpacked and sent at once.
      c.get('spend')(Math.floor(files.reduce((sum, f) => sum + f.size, 0) / LARGE_ANSWER));
      return c.json(
        {
          files: files.map((f) => ({
            path: f.path,
            size: f.size,
            sha256: f.sha256,
            content: unpackText(f.content),
          })),
        },
        200,
      );
    },
  );

  // --- Sign-in with GitHub ---------------------------------------------------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/auth/providers',
      tags: ['Accounts'],
      summary: 'Available sign-in methods',
      responses: {
        200: json(
          z.object({
            github: z
              .object({
                clientId: z.string(),
                authorizeUrl: z.string(),
                deviceCodeUrl: z
                  .string()
                  .openapi({ description: 'Device flow of the command line: the code.' }),
                accessTokenUrl: z
                  .string()
                  .openapi({ description: 'Device flow of the command line: the token.' }),
              })
              .nullable(),
            company: z
              .object({
                name: z.string(),
                legalUrl: z.string().nullable(),
                privacyUrl: z.string().nullable(),
              })
              .nullable()
              .openapi({
                description:
                  'On the server that a company installed for itself: people sign in with its directory (`/api/v1/auth/company`), and `github` gives the addresses of its own sign-in with a code.',
              }),
            work: z
              .object({
                google: z.boolean(),
                microsoft: z.boolean(),
                clientId: z.string(),
                deviceCodeUrl: z.string(),
                accessTokenUrl: z.string(),
              })
              .nullable()
              .openapi({
                description:
                  'Sign-in with a work account, on the site (`/api/v1/auth/work/{provider}`), and the addresses of the sign-in with a code that the person then enters there.',
              }),
            password: z.boolean(),
            spaces: z.boolean().openapi({ description: 'This server has private spaces for companies.' }),
            spacesOpen: z.boolean().openapi({
              description:
                'Anyone signed in can create a private space: the site then presents them to everyone.',
            }),
            visits: z
              .boolean()
              .openapi({ description: 'The pages of the site say when they are seen (`/api/v1/visits`).' }),
          }),
          'Sign-in methods',
        ),
      },
    }),
    (c) =>
      c.json(
        {
          github: github
            ? {
                clientId: github.options.clientId,
                authorizeUrl: github.authorizeUrl,
                deviceCodeUrl: github.deviceCodeUrl,
                accessTokenUrl: github.accessTokenUrl,
              }
            : null,
          company: null,
          work: options.work
            ? {
                google: options.work.directories.google !== undefined,
                microsoft: options.work.directories.microsoft !== undefined,
                clientId: DEVICE_CLIENT,
                ...devicePlaces(apiUrl!),
              }
            : null,
          ...(options.company ? companyProvider(options.company, webUrl!, apiUrl!) : {}),
          password: true,
          spaces: options.spaces !== undefined,
          spacesOpen: options.spaces?.creation === 'everyone',
          visits: visitGuard !== undefined,
        },
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/github',
      tags: ['Accounts'],
      summary: 'Opens a session with GitHub',
      description:
        'Takes the code that GitHub sent back to the site after the user agreed, creates the account on first sign-in and opens a session. No GitHub scope is requested: only public data is read. The GitHub token is kept in memory for one hour to check repository access, never stored.',
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({ code: z.string().min(1).max(200), redirectUri: z.string().url() }),
            },
          },
        },
      },
      responses: {
        200: json(
          z.object({ token: z.string(), expiresAt: z.string().nullable(), user: UserSchema }),
          'Session opened',
        ),
        400: errors[400],
        401: errors[401],
        404: errors[404],
        502: errors[502],
      },
    }),
    async (c) => {
      if (!github)
        throw new HttpError(404, 'NOT_FOUND', 'sign-in with GitHub is not configured on this server');
      const signedIn = signInAttempt(c);
      const { code, redirectUri } = c.req.valid('json');
      const ghToken = await viaGitHub(() => github.exchangeCode(code, redirectUri));
      const profile = await viaGitHub(() => github.profile(ghToken));
      const user = upsertGitHubUser(db, profile, github.isAdmin(profile.login));
      signedIn();
      const t = issueToken(db, user.id, 'session', 'github');
      githubTokens.set(hashToken(t.token), ghToken);
      void ext.auditSink.record({
        at: new Date().toISOString(),
        actor: user.email,
        action: 'auth.github',
        outcome: 'success',
        details: { login: profile.login, role: user.role },
      });
      return c.json({ token: t.token, expiresAt: t.expiresAt, user: userDto(user) }, 200);
    },
  );

  // The command line signs in with the device flow of the same GitHub app, then sends the token here.
  const AppTokenBody = z.object({
    accessToken: z.string().min(1).max(255).openapi({ description: 'GitHub token from the device flow.' }),
  });
  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/github/token',
      tags: ['Accounts'],
      summary: 'Signs the command line in with a GitHub token',
      description:
        "For `ahub login`: takes a GitHub token that the device flow of this server's GitHub app gave the command line (a token of another app is refused), creates the account on first sign-in and returns an API token named `ahub`, which the user can revoke from their account. The GitHub token is kept in memory for one hour to check repository access, never stored.",
      request: { body: { required: true, content: { 'application/json': { schema: AppTokenBody } } } },
      responses: {
        200: json(
          z.object({ token: z.string(), expiresAt: z.string().nullable(), user: UserSchema }),
          'Signed in',
        ),
        400: errors[400],
        401: errors[401],
        404: errors[404],
        502: errors[502],
      },
    }),
    async (c) => {
      const { accessToken } = c.req.valid('json');
      if (options.work && accessToken.startsWith(GRANT_PREFIX)) {
        const signedIn = signInAttempt(c);
        const { token, expiresAt, user } = signInComputer(db, devices, accessToken);
        signedIn();
        signIns.record({ actor: user.email, action: 'auth.device.cli', outcome: 'success' });
        // `ahub` shows who is signed in by their login: a work account has none.
        const { login, email, ...rest } = userDto(user);
        return c.json({ token, expiresAt, user: { ...rest, email, login: login ?? email } }, 200);
      }
      if (!github)
        throw new HttpError(404, 'NOT_FOUND', 'sign-in with GitHub is not configured on this server');
      const signedIn = signInAttempt(c);
      const profile = await viaGitHub(() => github.appTokenProfile(accessToken));
      const user = upsertGitHubUser(db, profile, github.isAdmin(profile.login));
      signedIn();
      const t = issueToken(db, user.id, 'api', 'ahub');
      githubTokens.set(hashToken(t.token), accessToken);
      void ext.auditSink.record({
        at: new Date().toISOString(),
        actor: user.email,
        action: 'auth.github.cli',
        outcome: 'success',
        details: { login: profile.login, role: user.role },
      });
      return c.json({ token: t.token, expiresAt: t.expiresAt, user: userDto(user) }, 200);
    },
  );
  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/auth/github/token',
      tags: ['Accounts'],
      summary: 'Confirms the GitHub access of the command line for an hour',
      description:
        "Before adding or refreshing a package, the command line sends its GitHub token again: it must belong to the same GitHub account and come from this server's GitHub app. It is kept in memory for one hour, never stored.",
      security,
      request: { body: { required: true, content: { 'application/json': { schema: AppTokenBody } } } },
      responses: {
        200: json(z.object({ ok: z.literal(true), expiresAt: z.string() }), 'GitHub access confirmed'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
        502: errors[502],
      },
    }),
    async (c) => {
      const user = currentUser(c);
      if (!github)
        throw new HttpError(404, 'NOT_FOUND', 'sign-in with GitHub is not configured on this server');
      const { accessToken } = c.req.valid('json');
      const profile = await viaGitHub(() => github.appTokenProfile(accessToken));
      const row = db.prepare('SELECT github_id FROM users WHERE id = ?').get(user.id) as
        { github_id: number | null } | undefined;
      if (!row || row.github_id !== profile.id)
        throw new HttpError(403, 'GITHUB_ACCOUNT_MISMATCH', 'this GitHub token belongs to another account');
      githubTokens.set(c.get('tokenHash')!, accessToken);
      return c.json(
        { ok: true as const, expiresAt: new Date(Date.now() + GITHUB_TOKEN_TTL_MS).toISOString() },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/me/github/repositories',
      tags: ['Accounts'],
      summary: 'Public GitHub repositories the current user can write to',
      description: 'To pick a repository to add. Needs a sign-in with GitHub during the last hour.',
      security,
      responses: {
        200: json(z.object({ items: z.array(RepositorySchema) }), 'Repositories'),
        401: errors[401],
        403: errors[403],
        502: errors[502],
      },
    }),
    async (c) => {
      const user = currentUser(c);
      if (!github || !user.login)
        throw new HttpError(403, 'GITHUB_ACCOUNT_REQUIRED', 'sign in with GitHub to list your repositories');
      const repos = await viaGitHub(() => github.writableRepositories(githubToken(c)));
      const listed = new Map<string, Array<{ id: number; name: string }>>();
      for (const p of db.prepare('SELECT id, name, source FROM packages').all() as PackageRow[]) {
        try {
          const key = parseSource(p.source).ref.repoUrl?.toLowerCase();
          if (key) listed.set(key, [...(listed.get(key) ?? []), { id: p.id, name: p.name }]);
        } catch {
          // a source that no longer parses is simply not matched
        }
      }
      return c.json(
        {
          items: repos.map((r) => ({
            fullName: r.fullName,
            description: r.description,
            pushedAt: r.pushedAt,
            fork: r.fork,
            isAdmin: r.isAdmin,
            packages: listed.get(`${githubHost}/${r.fullName}`.toLowerCase()) ?? [],
          })),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/me/packages',
      tags: ['Accounts'],
      summary: 'Packages added by the current user, whatever their status',
      security,
      request: { query: z.object({ lang: LangQuery }) },
      responses: {
        200: json(
          z.object({
            items: z.array(
              PackageSchema.extend({
                quality: QualitySchema.openapi({ description: 'Its quality checklist.' }),
              }),
            ),
          }),
          'Packages',
        ),
        401: errors[401],
      },
    }),
    (c) => {
      const { lang } = c.req.valid('query');
      const rows = db
        .prepare('SELECT * FROM packages WHERE owner_user_id = ? ORDER BY updated_at DESC, id DESC')
        .all(currentUser(c).id) as PackageRow[];
      const stats = {
        ratings: allRatings(),
        installs: allInstalls(),
        translations: translationsIn(lang),
      };
      return c.json(
        {
          items: rows.map((r) => ({
            ...packageDto(r, catalogById(r.catalog_id).slug, stats, lang),
            quality: qualityFor(r),
          })),
        },
        200,
      );
    },
  );

  // --- Tags, edition, moderation ----------------------------------------------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/tags',
      tags: ['Packages'],
      summary: 'Most used tags of the published packages',
      request: { query: z.object({ catalog: z.string().optional() }) },
      responses: {
        200: json(
          z.object({ items: z.array(z.object({ tag: z.string(), count: z.number().int() })) }),
          'Tags',
        ),
      },
    }),
    (c) => {
      const { catalog } = c.req.valid('query');
      const ids = new Set(
        (db.prepare('SELECT * FROM catalogs').all() as CatalogRow[])
          .filter((r) => allowed(c, 'package.read', r) && (!catalog || r.slug === catalog))
          .map((r) => r.id),
      );
      const counts = new Map<string, number>();
      for (const r of db
        .prepare("SELECT catalog_id, tags FROM packages WHERE status = 'published'")
        .all() as PackageRow[]) {
        if (!ids.has(r.catalog_id)) continue;
        for (const t of new Set((JSON.parse(r.tags) as string[]).map((x) => x.toLowerCase())))
          counts.set(t, (counts.get(t) ?? 0) + 1);
      }
      const items = [...counts]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
        .slice(0, 50);
      return c.json({ items }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/v1/packages/{id}',
      tags: ['Packages'],
      summary: 'Edits the catalog entry of a package (maintainer or editor)',
      description:
        'The description, tags and tools set here are kept when the package is refreshed. `null` goes back to what the package declares. Only catalog administrators set `featured`.',
      security,
      request: {
        params: IdParam,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                description: z.string().min(1).max(300).nullable().optional(),
                tags: z.array(z.string().min(1).max(40)).max(20).optional(),
                tools: z.array(ToolSchema).min(1).max(ToolSchema.options.length).nullable().optional(),
                featured: z.boolean().optional(),
              }),
            },
          },
        },
      },
      responses: {
        200: json(PackageSchema, 'Package updated'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg, catalog } = readablePackage(c, c.req.valid('param').id);
      requireManage(c, pkg, catalog, 'package.edit');
      const body = c.req.valid('json');
      if (body.featured !== undefined) require(c, 'catalog.manage', catalog);
      const sets: string[] = [];
      const values: Record<string, unknown> = { id: pkg.id, now: new Date().toISOString() };
      if (body.description !== undefined) {
        sets.push('custom_description = @description');
        values.description = body.description;
      }
      if (body.tags !== undefined) {
        sets.push('tags = @tags');
        values.tags = JSON.stringify([...new Set(body.tags.map((t) => t.trim()))]);
      }
      if (body.tools !== undefined) {
        const latest = latestVersionRow(pkg);
        const inferred = latest
          ? toolsFromSummary(JSON.parse(latest.summary) as { declaredTargets?: string[] })
          : [];
        sets.push('declared_tools = @declared', 'tools = @tools');
        values.declared = body.tools ? JSON.stringify(body.tools) : null;
        values.tools = JSON.stringify(body.tools ?? inferred);
      }
      if (body.featured !== undefined) {
        sets.push('featured = @featured');
        values.featured = body.featured ? 1 : 0;
      }
      // Being featured says nothing new about the package: its date does not move.
      if (sets.some((x) => !x.startsWith('featured'))) sets.push('updated_at = @now');
      if (sets.length > 0) db.prepare(`UPDATE packages SET ${sets.join(', ')} WHERE id = @id`).run(values);
      audit(c, 'package.edit', 'success', pkg.name, { fields: Object.keys(body) });
      return c.json(packageDto(packageById(pkg.id), catalog.slug), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/packages/{id}/remove',
      tags: ['Moderation'],
      summary: 'Takes a package down (administrator)',
      description:
        'The package disappears from the catalog; its maintainer still sees it, with the reason. Open reports about it are closed. With `warn`, its address is added to `GET /api/v1/withdrawn`, so that the people who installed it are advised to remove it.',
      security,
      request: {
        params: IdParam,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                reason: z.string().min(1).max(500),
                warn: z.boolean().default(false).openapi({
                  description:
                    'Advise the people who installed it to remove it. The reason is not made public.',
                }),
              }),
            },
          },
        },
      },
      responses: {
        200: json(PackageSchema, 'Package removed'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg, catalog } = readablePackage(c, c.req.valid('param').id);
      require(c, 'package.delete', catalog);
      const { reason, warn } = c.req.valid('json');
      const now = new Date().toISOString();
      db.transaction(() => {
        db.prepare(
          "UPDATE packages SET status = 'removed', status_reason = ?, withdrawn_at = ?, updated_at = ? WHERE id = ?",
        ).run(reason, warn ? now : null, now, pkg.id);
        db.prepare(
          "UPDATE reports SET status = 'actioned', closed_at = ? WHERE package_id = ? AND status = 'open'",
        ).run(now, pkg.id);
      })();
      audit(c, 'package.remove', 'success', pkg.name, { reason, warn });
      return c.json(packageDto(packageById(pkg.id), catalog.slug), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/packages/{id}/restore',
      tags: ['Moderation'],
      summary: 'Puts a removed package back (administrator)',
      security,
      request: { params: IdParam },
      responses: {
        200: json(PackageSchema, 'Package restored'),
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg, catalog } = readablePackage(c, c.req.valid('param').id);
      require(c, 'package.delete', catalog);
      const reason =
        pkg.github_repo_other !== null
          ? REPOSITORY_CHANGED
          : scanOf(latestVersionRow(pkg)) === 'blocked'
            ? 'the security scan blocks every indexed version'
            : null;
      db.prepare(
        'UPDATE packages SET status = ?, status_reason = ?, withdrawn_at = NULL, updated_at = ? WHERE id = ?',
      ).run(reason ? 'blocked' : 'published', reason, new Date().toISOString(), pkg.id);
      audit(c, 'package.restore', 'success', pkg.name);
      return c.json(packageDto(packageById(pkg.id), catalog.slug), 200);
    },
  );

  const reviewDto = (r: ReviewRow): z.infer<typeof ReviewSchema> => ({
    id: r.id,
    rating: r.rating,
    body: r.body,
    version: r.version,
    author: ownerDto(r.user_id) ?? { login: null, name: null, avatarUrl: null },
    hidden: r.hidden === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });
  const reviewById = (id: number): ReviewRow | undefined =>
    db.prepare('SELECT * FROM reviews WHERE id = ?').get(id) as ReviewRow | undefined;
  const reportDto = (r: ReportRow): z.infer<typeof ReportSchema> => {
    const pkg = packageById(r.package_id);
    const review = r.review_id === null ? undefined : reviewById(r.review_id);
    const reporter =
      r.user_id === null
        ? undefined
        : (db.prepare('SELECT * FROM users WHERE id = ?').get(r.user_id) as UserRow | undefined);
    return {
      id: r.id,
      package: { id: pkg.id, name: pkg.name, status: pkg.status },
      review: review ? reviewDto(review) : null,
      reason: r.reason as z.infer<typeof ReportSchema>['reason'],
      details: r.details,
      status: r.status,
      reporter: reporter ? (reporter.github_login ?? reporter.email) : null,
      createdAt: r.created_at,
    };
  };

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/packages/{id}/reports',
      tags: ['Moderation'],
      summary: 'Reports a package to the moderators (signed in)',
      security,
      request: {
        params: IdParam,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                reason: ReportReasonSchema,
                details: z.string().max(2000).default(''),
              }),
            },
          },
        },
      },
      responses: {
        201: json(z.object({ id: z.number().int() }), 'Report recorded'),
        400: errors[400],
        401: errors[401],
        404: errors[404],
        429: errors[429],
      },
    }),
    (c) => {
      const user = currentUser(c);
      const { pkg } = readablePackage(c, c.req.valid('param').id);
      if (!reportLimiter.take(`user:${user.id}`))
        throw new HttpError(429, 'RATE_LIMITED', 'too many reports today; try again tomorrow');
      const body = c.req.valid('json');
      const info = db
        .prepare(
          'INSERT INTO reports (package_id, user_id, reason, details, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(pkg.id, user.id, body.reason, body.details.trim(), new Date().toISOString());
      audit(c, 'package.report', 'success', pkg.name, { reason: body.reason });
      return c.json({ id: Number(info.lastInsertRowid) }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/reports',
      tags: ['Moderation'],
      summary: 'Reports to review (administrator)',
      security,
      request: { query: z.object({ status: z.enum(['open', 'all']).default('open') }) },
      responses: {
        200: json(z.object({ items: z.array(ReportSchema) }), 'Reports'),
        401: errors[401],
        403: errors[403],
      },
    }),
    (c) => {
      require(c, 'report.review');
      const rows = (
        c.req.valid('query').status === 'all'
          ? db.prepare('SELECT * FROM reports ORDER BY id DESC LIMIT 500').all()
          : db.prepare("SELECT * FROM reports WHERE status = 'open' ORDER BY id").all()
      ) as ReportRow[];
      return c.json({ items: rows.map(reportDto) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/reports/{id}/dismiss',
      tags: ['Moderation'],
      summary: 'Closes a report without action (administrator)',
      security,
      request: { params: IdParam },
      responses: {
        200: json(ReportSchema, 'Report closed'),
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      require(c, 'report.review');
      const id = c.req.valid('param').id;
      const info = db
        .prepare("UPDATE reports SET status = 'dismissed', closed_at = ? WHERE id = ?")
        .run(new Date().toISOString(), id);
      if (info.changes === 0) throw new HttpError(404, 'NOT_FOUND', 'report not found');
      audit(c, 'report.dismiss', 'success', String(id));
      return c.json(reportDto(db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as ReportRow), 200);
    },
  );

  // --- Reviews -------------------------------------------------------------

  const reviewLimiter = new RateLimiter(limits.reviewsPerDay ?? 20, 24 * 60 * 60 * 1000);
  const isModerator = (c: Context<Env>): boolean => allowed(c, 'report.review');
  const ReviewIdParam = IdParam;

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/packages/{id}/reviews',
      tags: ['Reviews'],
      summary: 'Ratings and reviews of a package',
      description:
        'Most recent first. Reviews hidden by a moderator are left out, except for their author (`mine`) and the moderators.',
      request: {
        params: IdParam,
        query: z.object({
          page: z.coerce.number().int().min(1).default(1),
          pageSize: z.coerce.number().int().min(1).max(50).default(10),
        }),
      },
      responses: {
        200: json(
          z.object({
            summary: RatingSchema.extend({
              distribution: z
                .array(z.number().int())
                .length(5)
                .openapi({ description: 'Number of visible ratings of 1, 2, 3, 4 and 5 stars.' }),
            }),
            items: z.array(ReviewSchema),
            total: z.number().int(),
            page: z.number().int(),
            pageSize: z.number().int(),
            mine: ReviewSchema.nullable().openapi({ description: 'Review of the signed-in account.' }),
          }),
          'Reviews',
        ),
        404: errors[404],
      },
    }),
    (c) => {
      const { pkg } = readablePackage(c, c.req.valid('param').id);
      const { page, pageSize } = c.req.valid('query');
      const all = isModerator(c);
      const where = all ? 'package_id = ?' : 'package_id = ? AND hidden = 0';
      const total = (
        db.prepare(`SELECT COUNT(*) AS n FROM reviews WHERE ${where}`).get(pkg.id) as { n: number }
      ).n;
      const rows = db
        .prepare(`SELECT * FROM reviews WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
        .all(pkg.id, pageSize, (page - 1) * pageSize) as ReviewRow[];
      const distribution = [0, 0, 0, 0, 0];
      for (const r of db
        .prepare(
          'SELECT rating, COUNT(*) AS n FROM reviews WHERE package_id = ? AND hidden = 0 GROUP BY rating',
        )
        .all(pkg.id) as Array<{ rating: number; n: number }>)
        distribution[r.rating - 1] = r.n;
      const user = c.get('user');
      const mine = user
        ? (db.prepare('SELECT * FROM reviews WHERE package_id = ? AND user_id = ?').get(pkg.id, user.id) as
            ReviewRow | undefined)
        : undefined;
      return c.json(
        {
          summary: { ...ratingOf(db, pkg.id), distribution },
          items: rows.map(reviewDto),
          total,
          page,
          pageSize,
          mine: mine ? reviewDto(mine) : null,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/packages/{id}/reviews/mine',
      tags: ['Reviews'],
      summary: 'Rates a package, with an optional review (signed in)',
      description:
        'One review per account and package: sending it again replaces it. The maintainer of a package cannot rate it.',
      security,
      request: {
        params: IdParam,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                rating: z.number().int().min(1).max(5),
                body: z.string().max(2000).default(''),
              }),
            },
          },
        },
      },
      responses: {
        200: json(ReviewSchema, 'Review saved'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
        422: errors[422],
        429: errors[429],
      },
    }),
    (c) => {
      const user = currentUser(c);
      const { pkg } = readablePackage(c, c.req.valid('param').id);
      if (pkg.owner_user_id === user.id)
        throw new HttpError(403, 'OWN_PACKAGE', 'you cannot rate a package you added');
      // Reviews are public and signed: the account that a company gives is not for that.
      if (user.work)
        throw new HttpError(
          403,
          'GITHUB_ACCOUNT_REQUIRED',
          'sign in with GitHub to rate a package: a work account only serves in the private spaces',
        );
      if (pkg.status !== 'published')
        throw new HttpError(422, 'NOT_PUBLISHED', 'only published packages can be rated');
      if (!reviewLimiter.take(`user:${user.id}`))
        throw new HttpError(429, 'RATE_LIMITED', 'too many reviews today; try again tomorrow');
      const body = c.req.valid('json');
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO reviews (package_id, user_id, rating, body, version, created_at, updated_at)
         VALUES (@pkg, @user, @rating, @body, @version, @now, @now)
         ON CONFLICT (package_id, user_id) DO UPDATE SET
           rating = excluded.rating, body = excluded.body, version = excluded.version, updated_at = excluded.updated_at`,
      ).run({
        pkg: pkg.id,
        user: user.id,
        rating: body.rating,
        body: body.body.trim(),
        version: pkg.latest_version,
        now,
      });
      audit(c, 'review.save', 'success', pkg.name, { rating: body.rating });
      const row = db
        .prepare('SELECT * FROM reviews WHERE package_id = ? AND user_id = ?')
        .get(pkg.id, user.id) as ReviewRow;
      return c.json(reviewDto(row), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/packages/{id}/reviews/mine',
      tags: ['Reviews'],
      summary: 'Deletes the review of the signed-in account',
      security,
      request: { params: IdParam },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'Review deleted'),
        401: errors[401],
        404: errors[404],
      },
    }),
    (c) => {
      const user = currentUser(c);
      const { pkg } = readablePackage(c, c.req.valid('param').id);
      const info = db
        .prepare('DELETE FROM reviews WHERE package_id = ? AND user_id = ?')
        .run(pkg.id, user.id);
      if (info.changes === 0) throw new HttpError(404, 'NOT_FOUND', 'you have not reviewed this package');
      audit(c, 'review.delete', 'success', pkg.name);
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/reviews/{id}/reports',
      tags: ['Moderation'],
      summary: 'Reports a review to the moderators (signed in)',
      security,
      request: {
        params: ReviewIdParam,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({ reason: ReportReasonSchema, details: z.string().max(2000).default('') }),
            },
          },
        },
      },
      responses: {
        201: json(z.object({ id: z.number().int() }), 'Report recorded'),
        400: errors[400],
        401: errors[401],
        404: errors[404],
        429: errors[429],
      },
    }),
    (c) => {
      const user = currentUser(c);
      const review = reviewById(c.req.valid('param').id);
      if (!review || (review.hidden === 1 && !isModerator(c)))
        throw new HttpError(404, 'NOT_FOUND', 'review not found');
      readablePackage(c, review.package_id);
      if (!reportLimiter.take(`user:${user.id}`))
        throw new HttpError(429, 'RATE_LIMITED', 'too many reports today; try again tomorrow');
      const body = c.req.valid('json');
      const info = db
        .prepare(
          'INSERT INTO reports (package_id, review_id, user_id, reason, details, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          review.package_id,
          review.id,
          user.id,
          body.reason,
          body.details.trim(),
          new Date().toISOString(),
        );
      audit(c, 'review.report', 'success', String(review.id), { reason: body.reason });
      return c.json({ id: Number(info.lastInsertRowid) }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/v1/reviews/{id}',
      tags: ['Moderation'],
      summary: 'Hides or shows a review (administrator)',
      description: 'Hiding a review closes the open reports about it.',
      security,
      request: {
        params: ReviewIdParam,
        body: {
          required: true,
          content: { 'application/json': { schema: z.object({ hidden: z.boolean() }) } },
        },
      },
      responses: {
        200: json(ReviewSchema, 'Review updated'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      require(c, 'report.review');
      const id = c.req.valid('param').id;
      const { hidden } = c.req.valid('json');
      const now = new Date().toISOString();
      const info = db.transaction(() => {
        const changed = db.prepare('UPDATE reviews SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, id);
        if (hidden)
          db.prepare(
            "UPDATE reports SET status = 'actioned', closed_at = ? WHERE review_id = ? AND status = 'open'",
          ).run(now, id);
        return changed;
      })();
      if (info.changes === 0) throw new HttpError(404, 'NOT_FOUND', 'review not found');
      audit(c, hidden ? 'review.hide' : 'review.show', 'success', String(id));
      return c.json(reviewDto(reviewById(id)!), 200);
    },
  );

  // --- Collections ---------------------------------------------------------

  const CollectionDetailSchema = CollectionSchema.extend({
    packages: z
      .array(z.object({ id: z.number().int(), name: z.string() }))
      .openapi({ description: 'Published packages the collection installs, in its order.' }),
  }).openapi('CollectionDetail');
  const collectionDto = (c: Context<Env>, row: CollectionRow): z.infer<typeof CollectionDetailSchema> => {
    const readable = new Set(
      (db.prepare('SELECT * FROM catalogs').all() as CatalogRow[])
        .filter((r) => allowed(c, 'package.read', r))
        .map((r) => r.id),
    );
    const members = (
      db
        .prepare(
          "SELECT p.id, p.name, p.catalog_id, cp.kind, cp.selected FROM collection_packages cp JOIN packages p ON p.id = cp.package_id WHERE cp.collection_id = ? AND p.status = 'published' ORDER BY cp.position, p.name",
        )
        .all(row.id) as Array<
        { id: number; name: string; catalog_id: number } & Pick<CollectionPackageRow, 'kind' | 'selected'>
      >
    ).filter((p) => readable.has(p.catalog_id));
    const named = (list: typeof members) => list.map(({ id, name }) => ({ id, name }));
    const packages = named(members.filter((p) => p.selected === 1));
    return {
      slug: row.slug,
      title: row.title,
      description: row.description,
      translations: JSON.parse(row.translations) as z.infer<typeof TranslationsSchema>,
      icon: (COLLECTION_ICONS as readonly string[]).includes(row.icon)
        ? (row.icon as (typeof COLLECTION_ICONS)[number])
        : 'sparkles',
      position: row.position,
      packageCount: packages.length,
      choiceCount: members.length,
      appCount: members.filter((p) => p.kind === 'app').length,
      family: (COLLECTION_FAMILIES as readonly (string | null)[]).includes(row.family)
        ? (row.family as (typeof COLLECTION_FAMILIES)[number])
        : null,
      preview: (packages.length > 0 ? packages : named(members)).slice(0, 4),
      ...(webUrl ? { webUrl: `${webUrl}/collections/${row.slug}` } : {}),
      packages,
    };
  };
  // --- Install counts -----------------------------------------------------------

  const isTool = (tool: string): boolean => (ToolSchema.options as readonly string[]).includes(tool);
  /** Finds a published package by its name, among the catalogs that the caller can read. */
  const packageNamed = (c: Context<Env>): ((name: string) => number | undefined) => {
    const readable = new Set(
      (db.prepare('SELECT * FROM catalogs').all() as CatalogRow[])
        .filter((r) => allowed(c, 'package.read', r))
        .map((r) => r.id),
    );
    const find = db.prepare("SELECT id, catalog_id FROM packages WHERE name = ? AND status = 'published'");
    return (name) => {
      const matches = (find.all(name) as Array<{ id: number; catalog_id: number }>).filter((r) =>
        readable.has(r.catalog_id),
      );
      // The same name in several catalogs: nothing says which one it is.
      return matches.length === 1 ? matches[0]!.id : undefined;
    };
  };

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/installs',
      tags: ['Packages'],
      summary: 'Reports installs made by ahub (anonymous count)',
      description:
        'ahub calls it after installing or updating packages of this catalog, unless the user turned it off. Only a total per package, day and tool is stored: no account, no address, nothing about the project. Unknown names and tools are ignored; a computer counts once a day per package and tool.',
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                installs: z
                  .array(
                    z.object({
                      name: z.string().min(1).max(214),
                      version: z.string().max(100).optional(),
                      tool: z.string().max(32),
                    }),
                  )
                  .min(1)
                  .max(50),
              }),
            },
          },
        },
      },
      responses: {
        202: json(z.object({ counted: z.number().int() }), 'Report received'),
        400: errors[400],
      },
    }),
    (c) => {
      const { installs } = c.req.valid('json');
      const caller = callerOf(c);
      const named = packageNamed(c);
      let counted = 0;
      for (const { name, tool } of installs) {
        const id = isTool(tool) ? named(name) : undefined;
        if (id === undefined || !installGuard.accept(caller, `${id}:${tool}`)) continue;
        memory.quietly(
          () => recordInstall(db, id, tool),
          (kept) => kept === 'installs' || kept.startsWith('trend ') || kept.startsWith('["list"'),
        );
        counted++;
      }
      return c.json({ counted }, 202);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/outcomes',
      tags: ['Packages'],
      summary: 'Reports installations that failed and packages removed with ahub (anonymous count)',
      description:
        'ahub calls it when an installation fails (`reason`) or a package of this catalog is removed (no `reason`), unless the user turned the counts off. Only a total per package, day, tool and reason is stored: no account, no address, no error message, nothing about the project. Only the administrators read it. Unknown names, tools and reasons are ignored; a computer counts once a day for each.',
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                outcomes: z
                  .array(
                    z.object({
                      name: z.string().min(1).max(214),
                      version: z.string().max(100).optional().openapi({ description: 'Not stored.' }),
                      tool: z.string().max(32).optional().openapi({
                        description: 'Left out when the installation failed before it was known.',
                      }),
                      reason: z
                        .string()
                        .max(32)
                        .optional()
                        .openapi({ description: `Why it failed: ${REASONS.join(', ')}.` }),
                    }),
                  )
                  .min(1)
                  .max(50),
              }),
            },
          },
        },
      },
      responses: {
        202: json(z.object({ counted: z.number().int() }), 'Report received'),
        400: errors[400],
      },
    }),
    (c) => {
      const { outcomes } = c.req.valid('json');
      const caller = callerOf(c);
      const named = packageNamed(c);
      let counted = 0;
      for (const { name, tool, reason } of outcomes) {
        // A reason that is not of the list says nothing here, and is not a removal either.
        if (reason !== undefined && !(REASONS as readonly string[]).includes(reason)) continue;
        if (tool === undefined ? reason === undefined : !isTool(tool)) continue;
        const id = named(name);
        if (id === undefined || !outcomeGuard.accept(caller, `${id}:${tool ?? ''}:${reason ?? ''}`)) continue;
        memory.quietly(() => recordOutcome(db, id, { tool, reason: reason as Reason | undefined }));
        counted++;
      }
      return c.json({ counted }, 202);
    },
  );

  // --- Visits of the site ---------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/visits',
      tags: ['Site'],
      summary: 'A page of the site was seen, or one of its buttons used (anonymous count)',
      description:
        'The pages of the site call it, where `AGENTECA_VISIT_COUNTS` is on. Only totals per day are stored: no account, no address, no browser, nothing that links two visits. Always answers 204, also when nothing is counted.',
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                page: z
                  .string()
                  .min(1)
                  .max(300)
                  .openapi({ description: 'Path of the page, without its parameters.' }),
                click: z.enum(CLICKS).optional(),
                from: z
                  .string()
                  .max(300)
                  .optional()
                  .openapi({ description: 'Name of the site the visitor comes from.' }),
                missed: z
                  .boolean()
                  .optional()
                  .openapi({ description: 'The page shows a search that found nothing. Never its words.' }),
                language: z.string().max(35).optional().openapi({
                  description: 'Language of the browser: its two letters count, once a day and visitor.',
                }),
              }),
            },
          },
        },
      },
      responses: { 204: { description: 'Received' }, 400: errors[400] },
    }),
    (c) => {
      const { page, click, from, missed, language } = c.req.valid('json');
      const agent = c.req.header('user-agent');
      const origin = c.req.header('origin');
      const ours = !webUrl || origin === new URL(webUrl).origin;
      if (!visitGuard || !ours || isProgram(agent)) return c.body(null, 204);
      const counted = countedPage(db, page, (asked) => {
        const row = db
          .prepare(
            `SELECT p.id FROM packages p JOIN catalogs c ON c.id = p.catalog_id
             WHERE ${typeof asked === 'number' ? 'p.id = ?' : "c.slug = 'default' AND p.name = ?"}
               AND p.status = 'published' AND c.visibility = 'public'`,
          )
          .get(asked) as { id: number } | undefined;
        return row?.id;
      });
      const visitor = counted ? visitGuard.accept(callerOf(c), agent ?? '') : undefined;
      if (counted && visitor)
        memory.quietly(() =>
          recordVisit(db, {
            page: counted,
            click,
            from: siteName(from),
            // Only the first page has a search.
            missed: missed === true && counted === '/',
            language: languageOf(language),
            first: visitor === 'new',
          }),
        );
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/requests',
      tags: ['Site'],
      summary: 'Someone asks for an extension that a search did not find',
      description:
        'The site sends the words of a search that found nothing when the person chooses to, where `AGENTECA_VISIT_COUNTS` is on. Only the words, the day and the number of requests are kept, one year at most: no account, no address. Words that hold an address, a link or a long number are refused.',
      request: {
        body: {
          required: true,
          content: {
            'application/json': { schema: z.object({ words: z.string().min(1).max(REQUEST_LENGTH) }) },
          },
        },
      },
      responses: {
        202: json(z.object({ received: z.boolean() }), 'Request received'),
        400: errors[400],
        404: errors[404],
        429: errors[429],
      },
    }),
    (c) => {
      const origin = c.req.header('origin');
      const ours = !webUrl || origin === new URL(webUrl).origin;
      if (!visitGuard || !ours || isProgram(c.req.header('user-agent')))
        throw new HttpError(404, 'NOT_FOUND', 'this server takes no request for extensions here');
      const words = requestedWords(c.req.valid('json').words);
      if (!words)
        throw new HttpError(
          400,
          'VALIDATION',
          'say it in a few words, without an address, a link or a number',
        );
      const caller = callerOf(c);
      if (requestGuard.accept(caller, words))
        return c.json({ received: memory.quietly(() => recordRequest(db, words)) }, 202);
      // Asked twice the same day: it is already there.
      if (requestGuard.has(caller, words)) return c.json({ received: true }, 202);
      throw new HttpError(429, 'RATE_LIMITED', 'too many requests today; try again tomorrow');
    },
  );

  // --- What people would like help with ------------------------------------------

  const WishSchema = z
    .object({
      id: z.number().int(),
      words: z.string().openapi({ description: 'One sentence, in the language of its author.' }),
      language: z.string(),
      votes: z.number().int().openapi({ description: 'The person who wrote it, and the "me too".' }),
      day: z.string(),
      packages: z
        .array(z.object({ id: z.number().int(), name: z.string(), title: z.string().nullable() }))
        .openapi({ description: 'The packages that answer it; empty while it has no answer.' }),
    })
    .openapi('Wish');
  /** The packages of an answer that anyone can open, whatever became of the others. */
  const wishDto = (r: WishRow, lang: Lang) => ({
    id: r.id,
    words: r.words,
    language: r.language,
    votes: r.votes,
    day: r.day,
    packages: (JSON.parse(r.packages) as number[]).flatMap((id) => {
      const p = db
        .prepare(
          `SELECT p.name FROM packages p JOIN catalogs c ON c.id = p.catalog_id
           WHERE p.id = ? AND p.status = 'published' AND c.visibility = 'public'`,
        )
        .get(id) as { name: string } | undefined;
      return p ? [{ id, name: p.name, title: titlesIn(lang).get(id) ?? null }] : [];
    }),
  });
  const aboutWishes = (key: string): boolean => key.startsWith('wishes ');
  /** The page is that of the public site, which counts its visits: a company has its own ways to ask. */
  const fromTheSite = (c: Context<Env>): void => {
    const origin = c.req.header('origin');
    if (!visitGuard || (webUrl && origin !== new URL(webUrl).origin) || isProgram(c.req.header('user-agent')))
      throw new HttpError(404, 'NOT_FOUND', 'this server takes no request here');
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/wishes',
      tags: ['Site'],
      summary: 'What people would like their assistant to help with, and the packages that answer',
      request: { query: z.object({ lang: LangQuery }) },
      responses: { 200: json(z.object({ items: z.array(WishSchema) }), 'Requests shown to everybody') },
    }),
    (c) => {
      const { lang } = c.req.valid('query');
      const items = memory.get(`wishes ${lang ?? 'en'}`, () => shownWishes(db).map((r) => wishDto(r, lang)));
      return c.json({ items }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/wishes',
      tags: ['Site'],
      summary: 'Someone says what they would like their assistant to help with',
      description:
        'Sent by the page of the requests, where `AGENTECA_VISIT_COUNTS` is on. The catalog team reads it before anyone else sees it. Only the sentence, its language, the day and the number of people are kept, one year at most: no account, no address. A sentence that holds an address, a link or a long number is refused.',
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                words: z.string().min(WISH_MIN).max(WISH_LENGTH),
                language: z.enum(['en', 'fr', 'es', 'zh', 'hi']),
              }),
            },
          },
        },
      },
      responses: {
        202: json(z.object({ received: z.boolean() }), 'Request received'),
        400: errors[400],
        404: errors[404],
        429: errors[429],
      },
    }),
    (c) => {
      fromTheSite(c);
      const body = c.req.valid('json');
      const words = wishWords(body.words);
      if (!words)
        throw new HttpError(
          400,
          'VALIDATION',
          'say it in one sentence, without an address, a link or a number',
        );
      const caller = callerOf(c);
      // Sent twice the same day: it is already there.
      if (wishGuard.has(caller, words)) return c.json({ received: true }, 202);
      if (
        !wishGuard.accept(caller, words) ||
        !memory.quietly(() => recordWish(db, words, body.language), aboutWishes)
      )
        throw new HttpError(429, 'RATE_LIMITED', 'too many requests today; try again tomorrow');
      return c.json({ received: true }, 202);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/wishes/{id}/votes',
      tags: ['Site'],
      summary: 'Someone would like help with the same thing',
      request: { params: IdParam },
      responses: {
        200: json(z.object({ votes: z.number().int() }), 'How many would like it'),
        404: errors[404],
        429: errors[429],
      },
    }),
    (c) => {
      fromTheSite(c);
      const { id } = c.req.valid('param');
      const caller = callerOf(c);
      const votes = db.prepare("SELECT votes FROM wishes WHERE id = ? AND status = 'shown'").pluck();
      const now = votes.get(id) as number | undefined;
      if (now === undefined) throw new HttpError(404, 'NOT_FOUND', 'request not found');
      if (supportGuard.has(caller, String(id))) return c.json({ votes: now }, 200);
      if (!supportGuard.accept(caller, String(id)))
        throw new HttpError(429, 'RATE_LIMITED', 'too many requests today; try again tomorrow');
      return c.json({ votes: memory.quietly(() => supportWish(db, id), aboutWishes) ?? now }, 200);
    },
  );

  const TeamWishSchema = WishSchema.extend({ waiting: z.boolean() }).openapi('TeamWish');
  const teamWish = (r: WishRow) => ({ ...wishDto(r, undefined), waiting: r.status === 'waiting' });
  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/wishes/all',
      tags: ['Moderation'],
      summary: 'The requests, with those that nobody has read yet (administrator)',
      security,
      responses: {
        200: json(z.object({ items: z.array(TeamWishSchema) }), 'Requests, the unread ones first'),
        401: errors[401],
        403: errors[403],
      },
    }),
    (c) => {
      require(c, 'report.review');
      return c.json({ items: allWishes(db).map(teamWish) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/wishes/{id}',
      tags: ['Moderation'],
      summary: 'Shows a request to everybody, with the packages that answer it (administrator)',
      security,
      request: {
        params: IdParam,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                words: z.string().min(WISH_MIN).max(WISH_LENGTH).optional().openapi({
                  description: 'Replaces the sentence, for instance to take out what says who wrote it.',
                }),
                packages: z
                  .array(z.string().min(1).max(100))
                  .max(5)
                  .openapi({ description: 'Names of packages of the public catalog.' }),
              }),
            },
          },
        },
      },
      responses: {
        200: json(TeamWishSchema, 'Request shown'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
        409: errors[409],
        422: errors[422],
      },
    }),
    (c) => {
      require(c, 'report.review');
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const words = body.words === undefined ? undefined : wishWords(body.words);
      if (body.words !== undefined && !words)
        throw new HttpError(
          400,
          'VALIDATION',
          'say it in one sentence, without an address, a link or a number',
        );
      const packages = [...new Set(body.packages)].map((name) => {
        const found = db
          .prepare(
            `SELECT p.id FROM packages p JOIN catalogs c ON c.id = p.catalog_id
             WHERE c.slug = 'default' AND c.visibility = 'public' AND p.status = 'published' AND p.name = ?`,
          )
          .pluck()
          .get(name) as number | undefined;
        if (found === undefined) throw new HttpError(422, 'UNKNOWN_PACKAGE', `unknown package: ${name}`);
        return found;
      });
      const row = memory.quietly(() => showWish(db, id, { words, packages }), aboutWishes);
      if (!row) throw new HttpError(404, 'NOT_FOUND', 'request not found');
      audit(c, 'wish.show', 'success', String(id), { packages: packages.length });
      return c.json(teamWish(row), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/wishes/{id}',
      tags: ['Moderation'],
      summary: 'Erases a request (administrator)',
      security,
      request: { params: IdParam },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'Request erased'),
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      require(c, 'report.review');
      const { id } = c.req.valid('param');
      if (!memory.quietly(() => eraseWish(db, id), aboutWishes))
        throw new HttpError(404, 'NOT_FOUND', 'request not found');
      audit(c, 'wish.erase', 'success', String(id));
      return c.json({ ok: true as const }, 200);
    },
  );

  const PageCount = z.array(
    z.object({ page: z.string(), name: z.string().nullable(), count: z.number().int() }),
  );
  const Total = z.object({ total: z.number().int(), recent: z.number().int() });
  const OutcomeCount = z.object({
    page: z.string(),
    name: z.string(),
    tool: z.string().nullable(),
    count: z.number().int(),
  });
  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/visits',
      tags: ['Site'],
      summary: 'Visits, clicks, installs, failures and requests of the last days (administrator)',
      security,
      request: { query: z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }) },
      responses: {
        200: json(
          z.object({
            counting: z.boolean().openapi({ description: 'This server counts the visits of its site.' }),
            days: z.array(
              z.object({
                day: z.string(),
                visitors: z.number().int(),
                pages: z.number().int(),
                clicks: z.number().int(),
                installs: z.number().int(),
                missed: z.number().int().openapi({ description: 'Searches that found nothing.' }),
                home: z.number().int().openapi({ description: 'Times the home page was seen.' }),
                extensions: z
                  .number()
                  .int()
                  .openapi({ description: 'Times a page of an extension was seen.' }),
                installClicks: z.number().int().openapi({ description: 'Uses of the buttons that install.' }),
              }),
            ),
            pages: PageCount,
            clicks: z.array(z.object({ click: z.string(), count: z.number().int() })),
            installClicks: PageCount,
            from: z.array(z.object({ site: z.string(), count: z.number().int() })),
            languages: z.array(z.object({ language: z.string(), count: z.number().int() })),
            requests: z.array(z.object({ words: z.string(), count: z.number().int(), lastDay: z.string() })),
            failures: z.array(OutcomeCount.extend({ reason: z.string() })),
            removals: z.array(OutcomeCount),
            installs: PageCount,
            tools: z.array(z.object({ tool: z.string(), count: z.number().int() })),
            accounts: Total,
            spaces: Total,
          }),
          'Totals',
        ),
        401: errors[401],
        403: errors[403],
      },
    }),
    (c) => {
      require(c, 'report.review');
      return c.json(
        { counting: visitGuard !== undefined, ...visitReport(db, c.req.valid('query').days) },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/withdrawn',
      tags: ['Packages'],
      summary: 'The packages that the people who installed them are advised to remove',
      description:
        'Taken down by an administrator who chose to warn, or whose address on GitHub now leads to another repository than the one that was added. The list is the same for everybody: `ahub audit` reads it whole and compares it on the computer, so the server does not learn what is installed there.',
      responses: {
        200: json(
          z.object({
            items: z.array(
              z.object({
                source: z.string().openapi({ example: 'acme/skills/review' }),
                since: z.string().openapi({ description: 'ISO 8601 date and time.' }),
              }),
            ),
          }),
          'Withdrawn packages, the latest first',
        ),
      },
    }),
    (c) => {
      const items = memory.get(
        'withdrawn',
        () =>
          db
            .prepare(
              `SELECT p.source, COALESCE(p.withdrawn_at, p.updated_at) AS since
               FROM packages p JOIN catalogs c ON c.id = p.catalog_id
               WHERE c.visibility = 'public' AND (
                 (p.status = 'removed' AND p.withdrawn_at IS NOT NULL)
                 OR (p.status = 'blocked' AND p.github_repo_other IS NOT NULL))
               ORDER BY since DESC, p.source LIMIT 10000`,
            )
            .all() as Array<{ source: string; since: string }>,
      );
      return c.json({ items }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/collections',
      tags: ['Collections'],
      summary: 'Collections of packages chosen by the Agenteca team, by profession or use',
      responses: { 200: json(z.object({ items: z.array(CollectionSchema) }), 'Collections') },
    }),
    (c) => {
      const rows = db.prepare('SELECT * FROM collections ORDER BY position, title').all() as CollectionRow[];
      return c.json(
        {
          items: rows.map((r) => {
            const { packages: _all, ...rest } = collectionDto(c, r);
            return rest;
          }),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/collections/{slug}',
      tags: ['Collections'],
      summary: 'A collection and its packages',
      request: { params: CollectionSlugParam },
      responses: { 200: json(CollectionDetailSchema, 'Collection'), 404: errors[404] },
    }),
    (c) => {
      const row = collectionBySlug(c.req.valid('param').slug);
      if (!row) throw new HttpError(404, 'NOT_FOUND', 'collection not found');
      return c.json(collectionDto(c, row), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/collections/{slug}',
      tags: ['Collections'],
      summary: 'Creates or replaces a collection (administrator)',
      description:
        '`packages` lists the ids of the packages it installs, in the order shown. `choices` replaces it when the collection also offers packages, or says what each one is for. With `packages` alone, what the collection already says of its packages is kept, and so are the packages it offers.',
      security,
      request: {
        params: CollectionSlugParam,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                title: z.string().min(1).max(80),
                description: z.string().max(300).default(''),
                translations: TranslationsSchema.default({}),
                icon: z.enum(COLLECTION_ICONS).default('sparkles'),
                position: z.number().int().min(0).max(1000).default(0),
                family: z.enum(COLLECTION_FAMILIES).nullable().optional(),
                packages: z.array(z.number().int().positive()).max(200).default([]),
                choices: z
                  .array(
                    z.object({
                      id: z.number().int().positive(),
                      kind: ChoiceKind.default('task'),
                      labels: ChoiceLabelsSchema.default({}),
                      brand: z.string().trim().min(1).max(60).nullable().default(null),
                      selected: z.boolean().default(true),
                      connections: z.boolean().default(true),
                    }),
                  )
                  .max(200)
                  .optional(),
              }),
            },
          },
        },
      },
      responses: {
        200: json(CollectionDetailSchema, 'Collection saved'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        422: errors[422],
      },
    }),
    (c) => {
      require(c, 'collection.manage');
      const { slug } = c.req.valid('param');
      const body = c.req.valid('json');
      const before = collectionBySlug(slug);
      const known = new Map((before ? membersOf(before.id) : []).map((m) => [m.package_id, m]));
      type Member = Omit<CollectionPackageRow, 'collection_id' | 'position'>;
      const members = new Map<number, Member>();
      if (body.choices)
        for (const x of body.choices)
          members.set(x.id, {
            package_id: x.id,
            kind: x.kind,
            selected: x.selected ? 1 : 0,
            connections: x.connections ? 1 : 0,
            brand: x.brand,
            labels: JSON.stringify(x.labels),
          });
      else {
        const plain = { kind: 'task' as const, connections: 1, brand: null, labels: '{}' };
        for (const id of body.packages)
          members.set(id, { ...(known.get(id) ?? plain), package_id: id, selected: 1 });
        for (const m of known.values())
          if (m.selected === 0 && !members.has(m.package_id)) members.set(m.package_id, m);
      }
      const ids = [...members.keys()];
      const unknown = ids.filter((id) => !db.prepare('SELECT 1 FROM packages WHERE id = ?').get(id));
      if (unknown.length > 0)
        throw new HttpError(422, 'UNKNOWN_PACKAGE', `unknown package ids: ${unknown.join(', ')}`);
      const now = new Date().toISOString();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO collections (slug, title, description, translations, icon, position, family, created_at, updated_at)
           VALUES (@slug, @title, @description, @translations, @icon, @position, @family, @now, @now)
           ON CONFLICT (slug) DO UPDATE SET title = excluded.title, description = excluded.description,
             translations = excluded.translations, icon = excluded.icon, position = excluded.position,
             family = excluded.family, updated_at = excluded.updated_at`,
        ).run({
          slug,
          title: body.title.trim(),
          description: body.description.trim(),
          translations: JSON.stringify(body.translations),
          icon: body.icon,
          position: body.position,
          family: body.family === undefined ? (before?.family ?? null) : body.family,
          now,
        });
        const id = collectionBySlug(slug)!.id;
        db.prepare('DELETE FROM collection_packages WHERE collection_id = ?').run(id);
        const insert = db.prepare(
          `INSERT INTO collection_packages (collection_id, package_id, position, kind, selected, connections, brand, labels)
           VALUES (@id, @package_id, @position, @kind, @selected, @connections, @brand, @labels)`,
        );
        [...members.values()].forEach((m, position) => insert.run({ ...m, id, position }));
      })();
      audit(c, 'collection.save', 'success', slug, { packages: ids.length });
      return c.json(collectionDto(c, collectionBySlug(slug)!), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/collections/{slug}',
      tags: ['Collections'],
      summary: 'Deletes a collection (administrator)',
      security,
      request: { params: CollectionSlugParam },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'Collection deleted'),
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      require(c, 'collection.manage');
      const { slug } = c.req.valid('param');
      const info = db.prepare('DELETE FROM collections WHERE slug = ?').run(slug);
      if (info.changes === 0) throw new HttpError(404, 'NOT_FOUND', 'collection not found');
      audit(c, 'collection.delete', 'success', slug);
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer',
    description:
      'Session token (`POST /api/v1/auth/login` or `POST /api/v1/auth/github`) or API token (`POST /api/v1/tokens`).',
  });
  // Written once: it describes the code, and takes longer than any answer of the catalog.
  let described: string | undefined;
  app.get('/api/v1/openapi.json', (c) => {
    described ??= JSON.stringify(app.getOpenAPI31Document(openApiConfig(options.publicUrl)));
    return c.body(described, 200, { 'content-type': 'application/json' });
  });
  // Remote MCP server of the catalog, read only: assistants search and read the packages without
  // running anything on the user's computer (see mcp.ts).
  app.all('/mcp', (c) =>
    handleMcpRequest(c.req.raw, {
      api: async (path) => app.request(path),
      spend: c.get('spend'),
      serverVersion: API_VERSION,
      ...(webUrl ? { siteUrl: webUrl } : {}),
    }),
  );
  // OpenCode HTTP skill catalog: `"skills": ["https://<site>/opencode/skills/"]` in opencode.json
  // brings the Agenteca skill; its version follows its text, so OpenCode refreshes its copy.
  const opencodeSkillVersion = createHash('sha256').update(OPENCODE_HUB_SKILL).digest('hex').slice(0, 12);
  app.get('/opencode/skills/index.json', (c) =>
    c.json({ skills: [{ name: 'hub', version: opencodeSkillVersion, files: ['SKILL.md'] }] }),
  );
  app.get('/opencode/skills/hub/SKILL.md', (c) =>
    c.body(OPENCODE_HUB_SKILL, 200, { 'content-type': 'text/markdown; charset=utf-8' }),
  );
  // Domain verification of the OpenAI plugin directory: the exact token, as plain text.
  app.get('/.well-known/openai-apps-challenge', (c) =>
    options.openaiAppsChallenge
      ? c.text(options.openaiAppsChallenge)
      : c.json({ error: { code: 'NOT_FOUND', message: 'No challenge configured.' } }, 404),
  );
  mountSpaces(app, {
    db,
    spaces: options.spaces,
    people: appPeople,
    currentUser,
    audit,
    ...(webUrl ? { webUrl } : {}),
    packages: (ids, lang) => {
      const wanted = new Set(ids);
      const packs = new Map<number, Array<{ slug: string; selected: boolean }>>();
      for (const p of db
        .prepare(
          'SELECT cp.package_id AS id, cp.selected, c.slug FROM collection_packages cp JOIN collections c ON c.id = cp.collection_id ORDER BY c.position, c.id',
        )
        .all() as Array<{ id: number; selected: number; slug: string }>)
        if (wanted.has(p.id))
          packs.set(p.id, [...(packs.get(p.id) ?? []), { slug: p.slug, selected: p.selected === 1 }]);
      const open = new Set(
        db.prepare("SELECT id FROM catalogs WHERE visibility = 'public'").pluck().all() as number[],
      );
      return publishedPackages()
        .filter(({ row }) => wanted.has(row.id) && open.has(row.catalog_id))
        .map(({ row }) => ({
          id: row.id,
          name: row.name,
          title: titlesIn(lang as Lang).get(row.id) ?? null,
          description: describe(row, lang as Lang).description,
          source: row.source,
          tools: JSON.parse(row.tools) as Array<z.infer<typeof ToolSchema>>,
          packs: packs.get(row.id) ?? [],
        }));
    },
  });
  for (const p of ext.provisioning) p.mount(app);
  return app;
}

export function openApiConfig(publicUrl?: string) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Agenteca Server',
      version: API_VERSION,
      description:
        'Catalog of AI agents: search, package content before installation, publication, export to native marketplaces.',
      license: { name: 'AGPL-3.0-only', identifier: 'AGPL-3.0-only' },
    },
    servers: [{ url: publicUrl ?? 'http://localhost:8080' }],
  };
}

/** OpenAPI 3.1 document of the server, without starting a server. */
export function buildOpenApiDocument(db: Db): unknown {
  return createApp({ db }).getOpenAPI31Document(openApiConfig());
}
