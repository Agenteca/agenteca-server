import { randomBytes } from 'node:crypto';
import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { hashToken } from '../auth.js';
import type {
  Db,
  SpaceAudience,
  SpaceExtensionRow,
  SpaceInvitationRow,
  SpaceRepositoryRow,
  SpaceRole,
  SpaceRow,
  SpaceSourceRow,
  UserRow,
} from '../db.js';
import { followGroups, showOut } from '../company/people.js';
import type { User } from '../extensions.js';
import { RateLimiter, type SessionMemory } from '../github.js';
import { HttpError } from '../http-error.js';
import {
  ContentCountsSchema,
  ContentsSchema,
  isInstalled,
  type Env,
  errors,
  FindingSchema,
  json,
  OwnerSchema,
  security,
  ToolSchema,
} from '../schemas.js';
import { SourceError } from './errors.js';
import { type GitHubApp, type GitHubPerson, readLink, writeLink } from './github-app.js';
import {
  HOST_KINDS,
  type HostKind,
  KEY_HOSTS,
  type KeyHost,
  type KeyInfo,
  listRepositories,
  parseAddress,
  type SourceAddress,
  sourceUrl,
} from './hosts.js';
import { Lane } from './lane.js';
import { newSlug } from './names.js';
import type { NetworkRules } from './network.js';
import { loseManagement } from './people.js';
import {
  type AcceptedPackage,
  catalogRule,
  CatalogRuleSchema,
  mountPublicCatalog,
} from './public-catalog.js';
import { keyPurpose, type NotDelivered, saveKeyInfo, type SpaceReader } from './reader.js';
import type { SecretBox } from './secrets.js';
import { sendFiles } from './send.js';
import { closeDoorTo, forgetShownOut, openDoors } from '../work/people.js';

export interface SpacesOptions {
  /**
   * Who can create a space. People invited to one always see it. `nobody` on the server of a company,
   * which has the space of the company only.
   */
  creation: 'nobody' | 'admins' | 'everyone';
  secrets: SecretBox;
  reader: SpaceReader;
  rules?: NetworkRules;
  /** Links GitHub repositories. Without it, a space reads the other hosts only. */
  github?: GitHubApp;
}

export interface SpacesContext {
  db: Db;
  spaces: SpacesOptions | undefined;
  /** Whom the GitHub App has recognised in each session: never in the database. */
  people: SessionMemory<{ token: string; person: GitHubPerson }>;
  currentUser(c: Context<Env>): User;
  /** Public address of the web site: the extensions then carry a `webUrl`. */
  webUrl?: string;
  /** The published packages of the public catalogs among these, by name, in a language. */
  packages(ids: number[], lang?: string): AcceptedPackage[];
  audit(
    c: Context<Env>,
    action: string,
    outcome: 'success' | 'denied' | 'failure',
    target?: string,
    details?: Record<string, unknown>,
  ): void;
}

const MAX_SPACES_PER_ACCOUNT = 3;
const MAX_SOURCES = 50;
const MAX_MEMBERS = 500;
const MAX_INVITATIONS = 100;
const MAX_TEAMS = 100;
const INVITATION_DAYS = 7;

const RoleSchema = z.enum(['admin', 'member']).openapi('SpaceRole', {
  description:
    '`admin`: links the repositories, chooses what is shown, invites people. `member`: sees what is shown.',
});
const TeamRefSchema = z.object({ id: z.number().int(), name: z.string() }).openapi('SpaceTeamRef');
const AUDIENCES = ['admins', 'teams', 'everyone'] as const satisfies readonly SpaceAudience[];
const AudienceSchema = z
  .object({ who: z.enum(AUDIENCES), teams: z.array(TeamRefSchema) })
  .openapi('SpaceAudience', {
    description:
      'Who sees it: `admins`, only the administrators of the space, who see everything; `teams`, the people of those teams too; `everyone`, everyone in the space.',
  });
const AudienceChoice = z
  .object({ who: z.enum(AUDIENCES), teams: z.array(z.number().int().positive()).max(MAX_TEAMS).default([]) })
  .refine((a) => (a.who === 'teams') === a.teams.length > 0, {
    message: 'name at least one team with `who: teams`, and none otherwise',
  })
  .openapi('SpaceAudienceChoice');
const SpaceSchema = z
  .object({
    slug: z.string(),
    name: z.string(),
    role: RoleSchema.openapi({ description: 'Your role in it.' }),
    teams: z.array(TeamRefSchema).openapi({ description: 'Your teams in it.' }),
    extensionCount: z.number().int().openapi({ description: 'Extensions you can see.' }),
    memberCount: z.number().int(),
    company: z.boolean().openapi({
      description:
        'The space of the company that installed this server: its people, their roles and the teams that are groups come from its directory.',
    }),
    door: z
      .object({
        company: z.string(),
        yours: z.boolean().openapi({ description: 'It is the company of your own work account.' }),
      })
      .nullable()
      .openapi({
        description:
          'The company whose people join by themselves with their work account, in words. Told to the administrators of the space only.',
      }),
    webUrl: z.string().optional().openapi({ description: 'Its page on the web site.' }),
    publicCatalog: CatalogRuleSchema.openapi({
      description: 'What this space lets you install from the public catalog.',
    }),
    createdAt: z.string(),
  })
  .openapi('Space');
const ProblemSchema = z.string().nullable().openapi({
  description:
    'Why it could not be read: `KEY_REFUSED`, `KEY_CAN_WRITE`, `KEY_MISSING_RIGHT`, `KEY_LOST`, `SOURCE_NOT_FOUND`, `HOST_UNREACHABLE`, `HOST_ERROR`, `ADDRESS_INVALID`, `ADDRESS_NOT_PUBLIC`, `REPOSITORY_TOO_LARGE` or `REPOSITORY_UNREADABLE`. On GitHub, also `PERSON_LOST`, `APP_REMOVED`, `APP_SUSPENDED`, `NOT_SHARED` or `GITHUB_OFF`.',
});
const SourceSchema = z
  .object({
    id: z.number().int(),
    kind: z.enum(HOST_KINDS),
    url: z.string(),
    path: z.string(),
    keyCanWrite: z.boolean().nullable().openapi({ description: 'Null when the host does not say.' }),
    keyExpiresAt: z.string().nullable(),
    githubLogin: z.string().nullable().openapi({
      description:
        'On GitHub, the person by whose rights the repositories are read: only for as long as they administer them there, and the space here.',
    }),
    newAudience: AudienceSchema.openapi({
      description: 'Who sees at once the extensions found from now on.',
    }),
    reading: z.boolean(),
    problem: ProblemSchema,
    truncated: z.boolean().openapi({ description: 'There are more repositories than what is read.' }),
    readAt: z.string().nullable(),
    repositories: z.array(
      z.object({
        path: z.string(),
        url: z.string(),
        extensionCount: z.number().int(),
        problem: ProblemSchema,
        unread: z.array(z.object({ folder: z.string(), reason: z.enum(['too-large', 'unreadable']) })),
        truncated: z.boolean(),
        readAt: z.string().nullable(),
      }),
    ),
  })
  .openapi('SpaceSource');
const ExtensionSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    description: z.string().nullable(),
    version: z.string().nullable(),
    license: z.string().nullable(),
    tools: z.array(ToolSchema),
    nativePlugin: z.boolean(),
    contents: ContentCountsSchema,
    scan: z.enum(['clean', 'warnings', 'blocked']),
    audience: AudienceSchema.nullable().openapi({
      description:
        'Told to the administrators of the space only. One that the security scan blocks is always for `admins`.',
    }),
    repository: z.object({ path: z.string(), url: z.string() }),
    folder: z.string(),
    url: z.string().openapi({ description: 'Its folder on the git host.' }),
    fingerprint: z.string().openapi({ description: 'Changes when one of its files does.' }),
    reference: z.string().openapi({
      description:
        'What `ahub add` takes: `<name>@<space>`, or `space:<space>/<id>` when another one you see has the same name.',
    }),
    webUrl: z.string().optional().openapi({ description: 'Its page on the web site.' }),
    foundAt: z.string(),
    changedAt: z.string(),
  })
  .openapi('SpaceExtension');
const ExtensionDetailSchema = ExtensionSchema.omit({ contents: true })
  .extend({
    contents: ContentsSchema,
    scripts: z.array(z.string()),
    files: z.array(z.object({ path: z.string(), size: z.number().int() })),
    findings: z.array(FindingSchema),
    commit: z.string().nullable(),
  })
  .openapi('SpaceExtensionDetail');
const DeliverySchema = z
  .object({
    name: z.string(),
    folderName: z.string().openapi({ description: 'Name of its folder, or of its repository at the root.' }),
    version: z.string().nullable(),
    commit: z.string(),
    fingerprint: z.string().openapi({
      description: 'SHA-256 of, for each file by path: path, NUL, size, NUL, content.',
    }),
    files: z.array(
      z.object({
        path: z.string(),
        executable: z.boolean(),
        content: z.string().openapi({ description: 'In base64.' }),
      }),
    ),
  })
  .openapi('SpaceExtensionFiles');
const MemberSchema = OwnerSchema.extend({
  userId: z.number().int(),
  role: RoleSchema,
  joinedAt: z.string(),
  teams: z
    .array(TeamRefSchema)
    .nullable()
    .openapi({ description: 'Told to the administrators of the space only.' }),
  email: z.string().nullable().openapi({
    description:
      'As the directory of their company gives it; null for a GitHub account. Told to the administrators of the space only.',
  }),
  emailChecked: z.boolean().openapi({
    description: 'The directory of their company says that this address is really theirs.',
  }),
  work: z.string().nullable().openapi({
    description:
      'The company that manages their work account, in words. Told to the administrators of the space only.',
  }),
  seenAt: z.string().nullable().openapi({
    description:
      'When the directory of their company last recognised this person, told to the administrators of the space only.',
  }),
}).openapi('SpaceMember');
const TeamSchema = TeamRefSchema.extend({
  memberCount: z.number().int(),
  extensionCount: z
    .number()
    .int()
    .openapi({ description: 'Shown to this team in particular, besides what everyone sees.' }),
  group: z.string().nullable().openapi({
    description:
      'The group of the directory of the company that this team is: its people are those of the group, and nobody chooses them here.',
  }),
}).openapi('SpaceTeam');
const InvitationSchema = z
  .object({
    id: z.number().int(),
    role: RoleSchema,
    note: z.string().nullable(),
    login: z.string().nullable().openapi({ description: 'The only GitHub account that can use it.' }),
    email: z.string().nullable().openapi({
      description:
        'The address of the only work account that can use it. Without it nor `login`, whoever has it can.',
    }),
    teams: z.array(TeamRefSchema).openapi({ description: 'Teams the person joins with it.' }),
    invitedBy: z.string().nullable(),
    createdAt: z.string(),
    expiresAt: z.string(),
  })
  .openapi('SpaceInvitation');

const Slug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
  .openapi({ param: { name: 'slug', in: 'path' }, example: 'acme-7k2d' });
const Name = z.string().trim().min(2).max(80);
/** A key is one word: anything else was not copied well, and could add lines to a header. */
const Key = z
  .string()
  .trim()
  .regex(/^[\x21-\x7e]{8,4096}$/, 'not a key');
const id = (name: string) =>
  z.coerce
    .number()
    .int()
    .positive()
    .openapi({ param: { name, in: 'path' } });
/** As GitHub writes them; the accounts that a company manages have an underscore. */
const Login = z
  .string()
  .trim()
  .regex(/^[a-z\d][a-z\d_-]{0,99}$/i, 'not a GitHub login');
const Email = z.string().trim().email().max(200);
const Invitation = z.object({ token: z.string().min(20).max(200) });
const body = <T extends z.ZodTypeAny>(schema: T) => ({
  body: { required: true, content: { 'application/json': { schema } } },
});
const Done = json(z.object({ ok: z.literal(true) }), 'Done');
const refusals = { 401: errors[401], 403: errors[403], 404: errors[404] };

/**
 * Private spaces of companies. Everything here is for signed-in people, and a space answers only to its
 * members: for anyone else, the administrators of the server included, it does not exist.
 */
export function mountSpaces(
  app: OpenAPIHono<Env>,
  { db, spaces, people, currentUser, webUrl, packages, audit }: SpacesContext,
): void {
  // Each address given by a person makes the server call another one.
  const checks = new RateLimiter(30, 60 * 60 * 1000);
  // Each installation makes it read a repository.
  const installs = new RateLimiter(300, 60 * 60 * 1000);
  // The files wait in memory until they are sent: a few at a time, two for the same person.
  const sending = new Lane(24, 2);

  const enabled = (): SpacesOptions => {
    if (!spaces) throw new HttpError(404, 'SPACES_OFF', 'this server has no private spaces');
    return spaces;
  };
  const roleIn = (spaceId: number, userId: number): SpaceRole | undefined =>
    (
      db.prepare('SELECT role FROM space_members WHERE space_id = ? AND user_id = ?').get(spaceId, userId) as
        { role: SpaceRole } | undefined
    )?.role;
  /** The space, for one of its members. The same answer when it is missing and when it is someone else's. */
  const spaceOf = (c: Context<Env>, slug: string): { space: SpaceRow; user: User; role: SpaceRole } => {
    enabled();
    const user = currentUser(c);
    const space = db.prepare('SELECT * FROM spaces WHERE slug = ?').get(slug) as SpaceRow | undefined;
    const role = space && roleIn(space.id, user.id);
    if (!space || !role) throw new HttpError(404, 'NOT_FOUND', `space "${slug}" not found`);
    return { space, user, role };
  };
  /** An API token is often left in a script: it cannot change a space, only a person signed in can. */
  const requireSession = (c: Context<Env>): void => {
    const token = db.prepare('SELECT kind FROM tokens WHERE token_hash = ?').get(c.get('tokenHash')) as
      { kind: string } | undefined;
    if (token && token.kind !== 'session')
      throw new HttpError(403, 'SESSION_REQUIRED', 'sign in to change a space: an API token only reads it');
  };
  const managed = (c: Context<Env>, slug: string, action: string): { space: SpaceRow; user: User } => {
    const { space, user, role } = spaceOf(c, slug);
    if (role !== 'admin') {
      audit(c, action, 'denied', slug);
      throw new HttpError(403, 'FORBIDDEN', 'only an administrator of the space can do this');
    }
    requireSession(c);
    return { space, user };
  };
  /** What the directory of the company decides is not changed here: the next sign-in would undo it. */
  const assertNotCompany = (space: SpaceRow, message: string): void => {
    if (space.company === 1) throw new HttpError(409, 'DIRECTORY_MANAGED', message);
  };
  const takeCheck = (user: User): void => {
    if (!checks.take(`user:${user.id}`))
      throw new HttpError(429, 'RATE_LIMITED', 'too many addresses tried; try again in an hour');
  };
  const refused = (e: unknown): never => {
    if (e instanceof SourceError) throw new HttpError(422, e.code, e.message);
    throw e;
  };
  const count = (sql: string, ...args: unknown[]): number =>
    (db.prepare(sql).get(...args) as { n: number }).n;
  /**
   * What someone who is not an administrator of the space sees. The only place that says it: the lists,
   * the pages and the counts all go through it. Its parameter is the person.
   */
  const SEEN_BY = `e.scan_blocked = 0 AND (e.audience = 'everyone' OR (e.audience = 'teams' AND EXISTS (
     SELECT 1 FROM space_extension_teams x JOIN space_team_members m ON m.team_id = x.team_id
     WHERE x.extension_id = e.id AND m.space_id = s.space_id AND m.user_id = ?)))`;
  const FROM_SPACE = `FROM space_extensions e JOIN space_repositories r ON r.id = e.repository_id
     JOIN space_sources s ON s.id = r.source_id WHERE s.space_id = ?`;

  /** Condition and parameters that keep, in a query on a space, what this person sees. */
  const seenBy = (role: SpaceRole, userId: number): { sql: string; args: number[] } =>
    role === 'admin' ? { sql: '', args: [] } : { sql: ` AND ${SEEN_BY}`, args: [userId] };

  type TeamRef = z.infer<typeof TeamRefSchema>;
  const TEAMS_OF = {
    person: 'space_team_members x ON x.team_id = t.id AND x.user_id = ?',
    source: 'space_source_teams x ON x.team_id = t.id AND x.source_id = ?',
    invitation: 'space_invitation_teams x ON x.team_id = t.id AND x.invitation_id = ?',
  };
  const teamsOf = (what: keyof typeof TEAMS_OF, id: number, spaceId: number): TeamRef[] =>
    db
      .prepare(
        `SELECT t.id, t.name FROM space_teams t JOIN ${TEAMS_OF[what]} WHERE t.space_id = ? ORDER BY t.name, t.id`,
      )
      .all(id, spaceId) as TeamRef[];
  /** The teams asked for, all of this space. */
  const knownTeams = (space: SpaceRow, ids: number[]): number[] =>
    [...new Set(ids)].map((one) => teamOf(space, one).id);
  const teamOf = (space: SpaceRow, teamId: number): TeamRef => {
    const row = db
      .prepare('SELECT id, name FROM space_teams WHERE id = ? AND space_id = ?')
      .get(teamId, space.id) as TeamRef | undefined;
    if (!row) throw new HttpError(404, 'TEAM_NOT_FOUND', `team ${teamId} not found`);
    return row;
  };
  /** To be called in a transaction, with teams that `knownTeams` has checked. */
  const setAudience = (of: 'extension' | 'source', id: number, who: SpaceAudience, teams: number[]): void => {
    const column = of === 'source' ? 'new_audience' : 'audience';
    db.prepare(`UPDATE space_${of}s SET ${column} = ? WHERE id = ?`).run(who, id);
    db.prepare(`DELETE FROM space_${of}_teams WHERE ${of}_id = ?`).run(id);
    const add = db.prepare(`INSERT INTO space_${of}_teams (${of}_id, team_id) VALUES (?, ?)`);
    for (const team of teams) add.run(id, team);
  };

  const spaceDto = (space: SpaceRow, role: SpaceRole, userId: number): z.infer<typeof SpaceSchema> => ({
    slug: space.slug,
    name: space.name,
    role,
    teams: teamsOf('person', userId, space.id),
    extensionCount: count(
      `SELECT COUNT(*) AS n ${FROM_SPACE}${seenBy(role, userId).sql}`,
      space.id,
      ...seenBy(role, userId).args,
    ),
    memberCount: count('SELECT COUNT(*) AS n FROM space_members WHERE space_id = ?', space.id),
    company: space.company === 1,
    door:
      role === 'admin' && space.door_company
        ? {
            company: space.door_company_name ?? space.door_company,
            yours: userRow(userId)?.work_company === space.door_company,
          }
        : null,
    ...(webUrl ? { webUrl: `${webUrl}/spaces/${space.slug}` } : {}),
    publicCatalog: catalogRule(db, space, role, userId),
    createdAt: space.created_at,
  });
  const sourceDto = (s: SpaceSourceRow): z.infer<typeof SourceSchema> => ({
    id: s.id,
    kind: s.kind,
    url: sourceUrl(s),
    path: s.path,
    keyCanWrite: s.key_can_write === null ? null : s.key_can_write === 1,
    keyExpiresAt: s.key_expires_at,
    githubLogin: s.github_login,
    newAudience: { who: s.new_audience, teams: teamsOf('source', s.id, s.space_id) },
    reading: spaces?.reader.isReading(s.id) ?? false,
    problem: s.problem,
    truncated: s.truncated === 1,
    readAt: s.read_at,
    repositories: (
      db
        .prepare(
          `SELECT r.*, (SELECT COUNT(*) FROM space_extensions e WHERE e.repository_id = r.id) AS n
           FROM space_repositories r WHERE r.source_id = ? ORDER BY r.path`,
        )
        .all(s.id) as Array<SpaceRepositoryRow & { n: number }>
    ).map((r) => ({
      path: r.path,
      url: r.web_url,
      extensionCount: r.n,
      problem: r.problem,
      unread: JSON.parse(r.unread) as Array<{ folder: string; reason: 'too-large' | 'unreadable' }>,
      truncated: r.truncated === 1,
      readAt: r.read_at,
    })),
  });
  type Listed = SpaceExtensionRow & {
    repository_path: string;
    repository_url: string;
    commit_sha: string | null;
    kind: HostKind;
    /** JSON array of the teams that see it. */
    teams: string;
  };
  const LISTED = `SELECT e.*, r.path AS repository_path, r.web_url AS repository_url, r.commit_sha, s.kind,
     (SELECT json_group_array(json_object('id', t.id, 'name', t.name)) FROM (
        SELECT t.id, t.name FROM space_extension_teams x JOIN space_teams t ON t.id = x.team_id
        WHERE x.extension_id = e.id ORDER BY t.name, t.id) t) AS teams ${FROM_SPACE}`;
  /** `reader`: role of the person it is for. A member is not told who else sees an extension. */
  const extensionDto = (
    e: Listed,
    reader: SpaceRole,
    slug: string,
    alone: boolean,
  ): z.infer<typeof ExtensionSchema> => {
    const contents = JSON.parse(e.summary) as z.infer<typeof ContentsSchema>;
    const findings = JSON.parse(e.findings) as Array<{ severity: string }>;
    return {
      id: e.id,
      name: e.name,
      description: e.description,
      version: e.version,
      license: e.license,
      tools: JSON.parse(e.tools) as Array<z.infer<typeof ToolSchema>>,
      nativePlugin: e.native_plugin === 1,
      contents: {
        skills: contents.skills.length,
        agents: contents.agents.length,
        commands: contents.commands.length,
        instructions: contents.instructions.length,
        hooks: contents.hooks.filter(isInstalled).length,
        mcpServers: contents.mcpServers.length,
      },
      scan:
        e.scan_blocked === 1 ? 'blocked' : findings.some((f) => f.severity !== 'info') ? 'warnings' : 'clean',
      audience: reader === 'admin' ? { who: e.audience, teams: JSON.parse(e.teams) as TeamRef[] } : null,
      repository: { path: e.repository_path, url: e.repository_url },
      folder: e.folder,
      url: folderUrl(e.kind, e.repository_url, e.commit_sha, e.folder),
      fingerprint: e.fingerprint,
      reference: referenceOf(e, slug, alone),
      ...(webUrl ? { webUrl: `${webUrl}/spaces/${slug}/extensions/${e.id}` } : {}),
      foundAt: e.found_at,
      changedAt: e.changed_at,
    };
  };
  /** `alone`: nothing else that this person sees has its name. */
  const referenceOf = (e: Pick<Listed, 'id' | 'name'>, slug: string, alone: boolean): string =>
    alone && /^[a-z0-9][\w.-]*$/i.test(e.name) ? `${e.name}@${slug}` : `space:${slug}/${e.id}`;
  const invitationDto = (i: SpaceInvitationRow): z.infer<typeof InvitationSchema> => {
    const by = i.created_by === null ? undefined : userRow(i.created_by);
    return {
      id: i.id,
      role: i.role,
      note: i.note,
      login: i.login,
      email: i.email,
      teams: teamsOf('invitation', i.id, i.space_id),
      invitedBy: by ? (by.display_name ?? by.github_login) : null,
      createdAt: i.created_at,
      expiresAt: i.expires_at,
    };
  };
  const userRow = (userId: number): UserRow | undefined =>
    db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  /** A space always keeps someone who can manage it. */
  const assertAnotherAdmin = (space: SpaceRow, userId: number): void => {
    if (roleIn(space.id, userId) !== 'admin') return;
    if (
      count(
        "SELECT COUNT(*) AS n FROM space_members WHERE space_id = ? AND role = 'admin' AND user_id != ?",
        space.id,
        userId,
      ) === 0
    )
      throw new HttpError(
        409,
        'LAST_SPACE_ADMIN',
        'this is the only administrator of the space: name another one first, or delete the space',
      );
  };

  // Nothing of a space is kept by a browser or a proxy.
  for (const paths of ['/api/v1/spaces/*', '/api/v1/space-invitations/*'])
    app.use(paths, async (c, next) => {
      await next();
      c.header('cache-control', 'private, no-store');
    });

  // --- Spaces ----------------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces',
      tags: ['Spaces'],
      summary: 'Your private spaces',
      security,
      responses: {
        200: json(
          z.object({
            items: z.array(SpaceSchema),
            canCreate: z.boolean(),
            open: z.array(z.object({ slug: z.string(), name: z.string() })).openapi({
              description: 'Those that you can join because your company manages your account.',
            }),
          }),
          'Spaces',
        ),
        401: errors[401],
        404: errors[404],
      },
    }),
    (c) => {
      const { creation } = enabled();
      const user = currentUser(c);
      const rows = db
        .prepare(
          'SELECT s.*, m.role FROM spaces s JOIN space_members m ON m.space_id = s.id WHERE m.user_id = ? ORDER BY s.name, s.id',
        )
        .all(user.id) as Array<SpaceRow & { role: SpaceRole }>;
      return c.json(
        {
          items: rows.map((r) => spaceDto(r, r.role, user.id)),
          canCreate: canCreate(creation, user),
          open: openDoors(db, user.id).map(({ slug, name }) => ({ slug, name })),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/spaces',
      tags: ['Spaces'],
      summary: 'Creates a private space',
      description: 'You become its administrator. Its address ends with a few random characters.',
      security,
      request: body(z.object({ name: Name })),
      responses: { 201: json(SpaceSchema, 'Space created'), 400: errors[400], ...refusals, 409: errors[409] },
    }),
    (c) => {
      const { creation } = enabled();
      const user = currentUser(c);
      requireSession(c);
      if (!canCreate(creation, user)) {
        audit(c, 'space.create', 'denied');
        throw new HttpError(403, 'FORBIDDEN', 'you cannot create a space on this server');
      }
      if (count('SELECT COUNT(*) AS n FROM spaces WHERE created_by = ?', user.id) >= MAX_SPACES_PER_ACCOUNT)
        throw new HttpError(
          409,
          'TOO_MANY_SPACES',
          `an account creates ${MAX_SPACES_PER_ACCOUNT} spaces at most`,
        );
      const { name } = c.req.valid('json');
      const now = new Date().toISOString();
      const space = db.transaction(() => {
        const row = db
          .prepare('INSERT INTO spaces (slug, name, created_by, created_at) VALUES (?, ?, ?, ?) RETURNING *')
          .get(newSlug(name), name, user.id, now) as SpaceRow;
        db.prepare(
          "INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'admin', ?)",
        ).run(row.id, user.id, now);
        return row;
      })();
      audit(c, 'space.create', 'success', space.slug);
      return c.json(spaceDto(space, 'admin', user.id), 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}',
      tags: ['Spaces'],
      summary: 'Details of a private space',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: { 200: json(SpaceSchema, 'Space'), 401: errors[401], 404: errors[404] },
    }),
    (c) => {
      const { space, user, role } = spaceOf(c, c.req.valid('param').slug);
      return c.json(spaceDto(space, role, user.id), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/v1/spaces/{slug}',
      tags: ['Spaces'],
      summary: 'Renames a private space',
      description: 'Its address stays the same.',
      security,
      request: { params: z.object({ slug: Slug }), ...body(z.object({ name: Name })) },
      responses: { 200: json(SpaceSchema, 'Space'), 400: errors[400], ...refusals, 409: errors[409] },
    }),
    (c) => {
      const { space, user } = managed(c, c.req.valid('param').slug, 'space.rename');
      assertNotCompany(space, 'the name of the company is in the settings of the server');
      const { name } = c.req.valid('json');
      db.prepare('UPDATE spaces SET name = ? WHERE id = ?').run(name, space.id);
      audit(c, 'space.rename', 'success', space.slug);
      return c.json(spaceDto({ ...space, name }, 'admin', user.id), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/spaces/{slug}',
      tags: ['Spaces'],
      summary: 'Deletes a private space',
      description:
        'With its reading keys, its people and everything read from its repositories. The repositories themselves are not touched.',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: { 200: Done, ...refusals, 409: errors[409] },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.delete');
      assertNotCompany(space, 'the space of the company goes with its server only');
      db.prepare('DELETE FROM spaces WHERE id = ?').run(space.id);
      audit(c, 'space.delete', 'success', space.slug);
      return c.json({ ok: true as const }, 200);
    },
  );

  // --- Extensions --------------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/extensions',
      tags: ['Spaces'],
      summary: 'Extensions of a private space',
      description:
        'A member sees those shown to everyone or to one of their teams; an administrator, all of them. `as` gives an administrator what someone else sees, to check it.',
      security,
      request: {
        params: z.object({ slug: Slug }),
        query: z.object({
          as: z.coerce
            .number()
            .int()
            .positive()
            .optional()
            .openapi({ description: 'A person of the space (its administrators only).' }),
        }),
      },
      responses: {
        200: json(z.object({ items: z.array(ExtensionSchema) }), 'Extensions'),
        400: errors[400],
        ...refusals,
      },
    }),
    (c) => {
      const { slug } = c.req.valid('param');
      const { space, user, role } = spaceOf(c, slug);
      const { as } = c.req.valid('query');
      if (as !== undefined) managed(c, slug, 'space.extensions.as');
      const seen = as === undefined ? seenBy(role, user.id) : seenBy(memberOf(space, as), as);
      const rows = db
        .prepare(`${LISTED}${seen.sql} ORDER BY e.name COLLATE NOCASE, e.id`)
        .all(space.id, ...seen.args) as Listed[];
      const named = new Map<string, number>();
      for (const { name } of rows) named.set(name.toLowerCase(), (named.get(name.toLowerCase()) ?? 0) + 1);
      const alone = (e: Listed): boolean => named.get(e.name.toLowerCase()) === 1;
      return c.json({ items: rows.map((e) => extensionDto(e, role, space.slug, alone(e))) }, 200);
    },
  );

  const extensionOf = (
    c: Context<Env>,
    slug: string,
    extensionId: number,
  ): { e: Listed; role: SpaceRole; alone: () => boolean } => {
    const { space, user, role } = spaceOf(c, slug);
    const seen = seenBy(role, user.id);
    const e = db.prepare(`${LISTED} AND e.id = ?${seen.sql}`).get(space.id, extensionId, ...seen.args) as
      Listed | undefined;
    if (!e) throw new HttpError(404, 'NOT_FOUND', `extension ${extensionId} not found`);
    const alone = (): boolean =>
      count(
        `SELECT COUNT(*) AS n ${FROM_SPACE} AND e.name = ? COLLATE NOCASE${seen.sql}`,
        space.id,
        e.name,
        ...seen.args,
      ) === 1;
    return { e, role, alone };
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/extensions/{id}',
      tags: ['Spaces'],
      summary: 'What an extension of a private space contains',
      description: 'The names of its files, never their text, which this server does not keep.',
      security,
      request: { params: z.object({ slug: Slug, id: id('id') }) },
      responses: { 200: json(ExtensionDetailSchema, 'Extension'), 401: errors[401], 404: errors[404] },
    }),
    (c) => {
      const params = c.req.valid('param');
      const { e, role, alone } = extensionOf(c, params.slug, params.id);
      const { skills, agents, commands, instructions, hooks, workflows, mcpServers, scripts } = JSON.parse(
        e.summary,
      ) as z.infer<typeof ContentsSchema> & { scripts: string[] };
      return c.json(
        {
          ...extensionDto(e, role, params.slug, alone()),
          contents: { skills, agents, commands, instructions, hooks, workflows, mcpServers },
          scripts,
          files: JSON.parse(e.files) as Array<{ path: string; size: number }>,
          findings: JSON.parse(e.findings) as Array<z.infer<typeof FindingSchema>>,
          commit: e.commit_sha,
        },
        200,
      );
    },
  );

  /** What is said to those who install: only the administrators of the space can do something about it. */
  const unavailable = (e: unknown, role: SpaceRole): never => {
    if (!(e instanceof SourceError)) throw e;
    const why = role === 'admin' ? ` (${e.code}: ${e.message})` : '';
    throw new HttpError(
      409,
      'EXTENSION_UNAVAILABLE',
      `the space cannot read the repository of this extension at the moment${why}`,
    );
  };
  const NOT_DELIVERED: Record<NotDelivered, () => HttpError> = {
    gone: () => new HttpError(404, 'NOT_FOUND', 'this extension is no longer in its repository'),
    blocked: () =>
      new HttpError(409, 'EXTENSION_BLOCKED', 'the security check found serious problems in this extension'),
    'too-large': () =>
      new HttpError(422, 'EXTENSION_TOO_LARGE', 'this extension is too large to be installed'),
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/extensions/{id}/files',
      tags: ['Spaces'],
      summary: 'Files of an extension of a private space, to install it',
      description:
        'Read in its repository at that moment, for someone who sees the extension: this server keeps no copy. What the security check blocks is given to nobody.',
      security,
      request: {
        params: z.object({ slug: Slug, id: id('id') }),
        query: z.object({
          purpose: z.enum(['install', 'read']).default('install').openapi({
            description: 'For the journal: `read` to look at the files before choosing.',
          }),
        }),
      },
      responses: {
        200: json(DeliverySchema, 'Files'),
        401: errors[401],
        404: errors[404],
        409: errors[409],
        422: errors[422],
        429: errors[429],
      },
    }),
    async (c) => {
      const params = c.req.valid('param');
      const { e, role } = extensionOf(c, params.slug, params.id);
      if (e.scan_blocked === 1) throw NOT_DELIVERED.blocked();
      const { space, user } = spaceOf(c, params.slug);
      if (!installs.take(`user:${user.id}`))
        throw new HttpError(429, 'RATE_LIMITED', 'too many installations; try again in an hour');
      const over = await sending.enter(user.id);
      try {
        const given = await enabled()
          .reader.deliver(e.id, space.id)
          .catch((error: unknown) => unavailable(error, role));
        if (typeof given === 'string') throw NOT_DELIVERED[given]();
        // The rights here may have changed while the repository was being read, and so may the extension.
        const now = extensionOf(c, params.slug, params.id).e;
        if (now.scan_blocked === 1) throw NOT_DELIVERED.blocked();
        if (now.fingerprint !== given.fingerprint)
          throw new HttpError(409, 'EXTENSION_CHANGED', 'this extension has just changed; try again');
        audit(c, `space.extension.${c.req.valid('query').purpose}`, 'success', params.slug, {
          extension: e.id,
          commit: given.commit,
        });
        const head = {
          name: now.name,
          folderName: (now.folder || now.repository_path).split('/').at(-1)!,
          version: now.version,
          commit: given.commit,
          fingerprint: given.fingerprint,
        } satisfies Omit<z.infer<typeof DeliverySchema>, 'files'>;
        // Written by hand, piece by piece: `DeliverySchema` describes it.
        return c.body(sendFiles(head, given.files, over), 200, {
          'content-type': 'application/json',
        }) as never;
      } catch (error) {
        over();
        throw error;
      }
    },
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/v1/spaces/{slug}/extensions',
      tags: ['Spaces'],
      summary: 'Chooses who sees extensions of a private space',
      security,
      request: {
        params: z.object({ slug: Slug }),
        ...body(
          z.object({
            ids: z.array(z.number().int().positive()).min(1).max(5000),
            audience: AudienceChoice,
          }),
        ),
      },
      responses: {
        200: json(
          z.object({
            changed: z.number().int(),
            blocked: z.number().int().openapi({
              description:
                'Those that the security check blocks: they stay for the administrators, even once corrected.',
            }),
          }),
          'Extensions changed',
        ),
        400: errors[400],
        ...refusals,
      },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.extensions.show');
      const { ids, audience } = c.req.valid('json');
      const teams = knownTeams(space, audience.teams);
      const find = db.prepare(`${LISTED} AND e.id = ?`);
      const wanted = JSON.stringify([audience.who, [...teams].sort((x, y) => x - y)]);
      const now = (e: Listed): string =>
        JSON.stringify([
          e.audience,
          (JSON.parse(e.teams) as TeamRef[]).map((t) => t.id).sort((x, y) => x - y),
        ]);
      const { changed, blocked } = db.transaction(() => {
        const rows = [...new Set(ids)].map((one) => find.get(space.id, one) as Listed).filter(Boolean);
        const free = audience.who === 'admins' ? rows : rows.filter((e) => e.scan_blocked === 0);
        const changed = free.filter((e) => now(e) !== wanted).map((e) => e.id);
        for (const one of changed) setAudience('extension', one, audience.who, teams);
        return { changed, blocked: rows.length - free.length };
      })();
      if (changed.length > 0)
        audit(c, 'space.extensions.audience', 'success', space.slug, {
          who: audience.who,
          teams,
          ids: changed,
        });
      return c.json({ changed: changed.length, blocked }, 200);
    },
  );

  // --- Repositories ------------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/sources',
      tags: ['Spaces'],
      summary: 'Repositories linked to a private space (its administrators)',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: {
        200: json(
          z.object({
            items: z.array(SourceSchema),
            github: z.boolean().openapi({ description: 'This server can link GitHub repositories.' }),
          }),
          'Repositories',
        ),
        ...refusals,
      },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.sources.list');
      const rows = db
        .prepare('SELECT * FROM space_sources WHERE space_id = ? ORDER BY id')
        .all(space.id) as SpaceSourceRow[];
      return c.json({ items: rows.map(sourceDto), github: enabled().github !== undefined }, 200);
    },
  );

  const sourceOf = (space: SpaceRow, sourceId: number): SpaceSourceRow => {
    const row = db
      .prepare('SELECT * FROM space_sources WHERE id = ? AND space_id = ?')
      .get(sourceId, space.id) as SpaceSourceRow | undefined;
    if (!row) throw new HttpError(404, 'NOT_FOUND', `source ${sourceId} not found`);
    return row;
  };
  /** Whether an address is linked, by itself or by a group that still reads it. */
  const isLinked = (space: SpaceRow, { base, path }: Pick<SourceAddress, 'base' | 'path'>): boolean =>
    db
      .prepare(
        `SELECT 1 FROM space_sources s WHERE s.space_id = @space AND s.base = @base AND (s.path = @path OR EXISTS (
           SELECT 1 FROM space_repositories r
           WHERE r.source_id = s.id AND r.path = @path
             AND 'PERSON_LOST' NOT IN (COALESCE(r.problem, ''), COALESCE(s.problem, ''))))`,
      )
      .get({ space: space.id, base, path }) !== undefined;
  /** Each address once in a space, and not too many of them. */
  const assertRoom = (space: SpaceRow, added: Array<Pick<SourceAddress, 'base' | 'path'>>): void => {
    if (added.some((s) => isLinked(space, s)))
      throw new HttpError(409, 'SOURCE_EXISTS', 'this address is already linked to the space');
    const linked = count('SELECT COUNT(*) AS n FROM space_sources WHERE space_id = ?', space.id);
    if (linked + added.length > MAX_SOURCES)
      throw new HttpError(409, 'TOO_MANY_SOURCES', `a space links ${MAX_SOURCES} addresses at most`);
  };
  /** Tries a key on its host, and refuses one that could change the repositories. */
  const checkKey = async (address: SourceAddress<KeyHost>, key: string): Promise<KeyInfo> => {
    const listing = await listRepositories(address, key, enabled().rules).catch(refused);
    if (listing.key.canWrite)
      throw new HttpError(
        422,
        'KEY_CAN_WRITE',
        'this key could change your repositories: give one that only reads them',
      );
    return listing.key;
  };

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/spaces/{slug}/sources',
      tags: ['Spaces'],
      summary: 'Links a repository, or a group of repositories, to a private space',
      description:
        'The key is tried at once, and refused when the host says that it can do more than read. It is kept encrypted and never given back. The repositories are then read in the background.',
      security,
      request: {
        params: z.object({ slug: Slug }),
        ...body(
          z.object({
            kind: z.enum(KEY_HOSTS),
            address: z.string().trim().min(1).max(1000),
            key: Key,
            newAudience: AudienceChoice.default({ who: 'admins', teams: [] }),
          }),
        ),
      },
      responses: {
        201: json(SourceSchema, 'Repositories linked'),
        400: errors[400],
        ...refusals,
        409: errors[409],
        422: errors[422],
        429: errors[429],
      },
    }),
    async (c) => {
      const { space, user } = managed(c, c.req.valid('param').slug, 'space.source.add');
      const { secrets, reader, rules } = enabled();
      const { kind, address, key, newAudience } = c.req.valid('json');
      knownTeams(space, newAudience.teams);
      let source;
      try {
        source = parseAddress(kind, address, rules);
      } catch (e) {
        return refused(e);
      }
      assertRoom(space, [source]);
      takeCheck(user);
      const info = await checkKey(source, key);
      // The space, and the rights of this person in it, can have changed while the host was answering.
      managed(c, space.slug, 'space.source.add');
      assertRoom(space, [source]);
      // A team can have been deleted in the meantime too.
      const teams = knownTeams(space, newAudience.teams);
      const row = db.transaction(() => {
        const row = db
          .prepare(
            `INSERT INTO space_sources (space_id, kind, base, path, sealed_key, linked_by, new_audience, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          )
          .get(
            space.id,
            source.kind,
            source.base,
            source.path,
            secrets.seal(key, keyPurpose({ space_id: space.id, kind, base: source.base })),
            user.id,
            newAudience.who,
            new Date().toISOString(),
          ) as SpaceSourceRow;
        setAudience('source', row.id, newAudience.who, teams);
        saveKeyInfo(db, row.id, info);
        return row;
      })();
      audit(c, 'space.source.add', 'success', space.slug, {
        source: sourceUrl(source),
        who: newAudience.who,
        teams,
      });
      void reader.read(row.id);
      return c.json(sourceDto(sourceOf(space, row.id)), 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/v1/spaces/{slug}/sources/{id}',
      tags: ['Spaces'],
      summary: 'Replaces the key of linked repositories, or chooses who sees what is found next',
      description:
        'On GitHub there is no key: with `relink`, the repositories are read from now on by your rights, once you have signed in with the GitHub App (`…/github/sign-in`).',
      security,
      request: {
        params: z.object({ slug: Slug, id: id('id') }),
        ...body(
          z.object({
            key: Key.optional(),
            relink: z.literal(true).optional(),
            newAudience: AudienceChoice.optional(),
          }),
        ),
      },
      responses: {
        200: json(SourceSchema, 'Repositories'),
        400: errors[400],
        ...refusals,
        422: errors[422],
        429: errors[429],
      },
    }),
    async (c) => {
      const params = c.req.valid('param');
      const { space, user } = managed(c, params.slug, 'space.source.update');
      const { secrets, reader } = enabled();
      const source = sourceOf(space, params.id);
      const { key, relink, newAudience } = c.req.valid('json');
      const { kind, base, path } = source;
      if (kind === 'github' ? key !== undefined : relink)
        throw new HttpError(400, 'VALIDATION', 'GitHub is linked again with `relink`, the others with a key');
      if (newAudience) knownTeams(space, newAudience.teams);
      if (relink) {
        takeCheck(user);
        const { github, person, accounts } = await recognised(c);
        const kept = secrets.open(source.sealed_key, keyPurpose(source));
        const before = kept === undefined ? undefined : readLink(kept);
        const account = accounts.find((a) =>
          before?.repository === undefined
            ? a.login.toLowerCase() === path.toLowerCase() && a.repositories.length > 0
            : a.repositories.some((r) => r.id === before.repository),
        );
        if (!before || !account)
          throw new HttpError(422, 'NOT_YOURS', 'you do not administer these repositories on GitHub');
        managed(c, space.slug, 'space.source.update');
        sourceOf(space, source.id);
        const { repository } = before;
        const link = { installation: account.installation, person, ...(repository ? { repository } : {}) };
        db.prepare(
          'UPDATE space_sources SET sealed_key = ?, linked_by = ?, github_login = ?, problem = NULL WHERE id = ?',
        ).run(secrets.seal(writeLink(link), keyPurpose(source)), user.id, person.login, source.id);
        audit(c, 'space.source.relink', 'success', space.slug, {
          source: sourceUrl({ kind, base: github.site, path }),
          github: person.login,
        });
        void reader.readAgain(source.id);
      }
      if (key !== undefined && kind !== 'github') {
        takeCheck(user);
        const info = await checkKey({ kind, base, path }, key);
        managed(c, space.slug, 'space.source.update');
        sourceOf(space, source.id);
        db.prepare('UPDATE space_sources SET sealed_key = ?, linked_by = ?, problem = NULL WHERE id = ?').run(
          secrets.seal(key, keyPurpose(source)),
          user.id,
          source.id,
        );
        saveKeyInfo(db, source.id, info);
        audit(c, 'space.source.key', 'success', space.slug, { source: sourceUrl(source) });
        void reader.readAgain(source.id);
      }
      if (newAudience) {
        const { who } = newAudience;
        const teams = knownTeams(space, newAudience.teams);
        db.transaction(() => setAudience('source', source.id, who, teams))();
        audit(c, 'space.source.audience', 'success', space.slug, { source: sourceUrl(source), who, teams });
      }
      return c.json(sourceDto(sourceOf(space, source.id)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/spaces/{slug}/sources/{id}/read',
      tags: ['Spaces'],
      summary: 'Reads linked repositories again now',
      description: 'In the background: `reading` says when it is over.',
      security,
      request: { params: z.object({ slug: Slug, id: id('id') }) },
      responses: { 202: json(SourceSchema, 'Reading started'), ...refusals, 429: errors[429] },
    }),
    (c) => {
      const params = c.req.valid('param');
      const { space, user } = managed(c, params.slug, 'space.source.read');
      const { reader } = enabled();
      const source = sourceOf(space, params.id);
      if (!reader.isReading(source.id)) {
        takeCheck(user);
        void reader.read(source.id);
      }
      return c.json(sourceDto(source), 202);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/spaces/{slug}/sources/{id}',
      tags: ['Spaces'],
      summary: 'Unlinks repositories from a private space',
      description:
        'Their key and everything read from them are erased here. The repositories are not touched. If another link of the space reads one of them later, its extensions are for the administrators until someone decides.',
      security,
      request: { params: z.object({ slug: Slug, id: id('id') }) },
      responses: { 200: Done, ...refusals },
    }),
    (c) => {
      const params = c.req.valid('param');
      const { space } = managed(c, params.slug, 'space.source.remove');
      const source = sourceOf(space, params.id);
      db.transaction(() => {
        enabled().reader.erase(source);
        db.prepare('DELETE FROM space_sources WHERE id = ?').run(source.id);
      })();
      audit(c, 'space.source.remove', 'success', space.slug, { source: sourceUrl(source) });
      return c.json({ ok: true as const }, 200);
    },
  );

  // --- GitHub --------------------------------------------------------------------

  const linksGitHub = (): GitHubApp => {
    const { github } = enabled();
    if (!github) throw new HttpError(404, 'GITHUB_OFF', 'this server does not link GitHub repositories');
    return github;
  };
  /** The person that GitHub has recognised in this session, and what they administer there now. */
  const recognised = async (c: Context<Env>) => {
    const github = linksGitHub();
    const known = people.get(c.get('tokenHash'));
    if (!known) throw new HttpError(403, 'GITHUB_SIGN_IN_REQUIRED', 'sign in with the GitHub App first');
    try {
      return { github, person: known.person, accounts: await github.accounts(known.token) };
    } catch (e) {
      // Withdrawn on GitHub, or too old.
      if (e instanceof SourceError && e.code === 'GITHUB_REFUSED') {
        people.delete(c.get('tokenHash')!);
        throw new HttpError(403, 'GITHUB_SIGN_IN_REQUIRED', 'sign in with the GitHub App again');
      }
      return refused(e);
    }
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/github',
      tags: ['Spaces'],
      summary: 'GitHub repositories that can be linked to a private space (its administrators)',
      description:
        'Nothing until you have signed in with the GitHub App of this server. Then, of the repositories that each account shares with the app, only those that you administer on GitHub.',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: {
        200: json(
          z.object({
            clientId: z.string(),
            authorizeUrl: z.string(),
            login: z.string().nullable().openapi({ description: 'Your GitHub login, once signed in.' }),
            installUrl: z.string().nullable().openapi({
              description: 'Where to install the app on an account, or change the repositories it shares.',
            }),
            accounts: z.array(
              z.object({
                installation: z.number().int(),
                login: z.string(),
                linked: z.boolean().openapi({
                  description:
                    'Linked as a whole, by the rights of the person who did it: some of yours may not be.',
                }),
                suspended: z.boolean(),
                truncated: z.boolean(),
                repositories: z.array(
                  z.object({ id: z.number().int(), path: z.string(), linked: z.boolean() }),
                ),
              }),
            ),
          }),
          'GitHub',
        ),
        ...refusals,
        422: errors[422],
      },
    }),
    async (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.github.list');
      const github = linksGitHub();
      const { clientId, authorizeUrl, site } = github;
      if (!people.get(c.get('tokenHash')))
        return c.json({ clientId, authorizeUrl, login: null, installUrl: null, accounts: [] }, 200);
      const { person, accounts } = await recognised(c);
      const installUrl = await github.installUrl().catch(refused);
      return c.json(
        {
          clientId,
          authorizeUrl,
          login: person.login,
          installUrl,
          accounts: accounts.map((a) => ({
            ...a,
            linked: isLinked(space, { base: site, path: a.login }),
            repositories: a.repositories.map((r) => ({
              ...r,
              linked: isLinked(space, { base: site, path: r.path }),
            })),
          })),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/spaces/{slug}/github/sign-in',
      tags: ['Spaces'],
      summary: 'Recognises on GitHub the person who links repositories',
      description:
        'Takes the code that GitHub gave after the sign-in with the GitHub App, with its PKCE verifier. It has to be the GitHub account of your session here. What GitHub gives in exchange stays in memory for one hour at most, never stored.',
      security,
      request: {
        params: z.object({ slug: Slug }),
        ...body(
          z.object({
            code: z.string().min(1).max(200),
            verifier: z.string().regex(/^[\w.~-]{43,128}$/),
            redirectUri: z.string().url(),
          }),
        ),
      },
      responses: {
        200: json(z.object({ login: z.string() }), 'Recognised'),
        400: errors[400],
        ...refusals,
        422: errors[422],
        429: errors[429],
      },
    }),
    async (c) => {
      const { space, user } = managed(c, c.req.valid('param').slug, 'space.github.sign-in');
      const github = linksGitHub();
      const { code, verifier, redirectUri } = c.req.valid('json');
      takeCheck(user);
      const found = await github.signIn(code, verifier, redirectUri).catch(refused);
      const own = userRow(user.id)?.github_id ?? null;
      if (own !== null && own !== found.person.id) {
        audit(c, 'space.github.sign-in', 'denied', space.slug, { github: found.person.login });
        throw new HttpError(403, 'GITHUB_OTHER_ACCOUNT', 'this is not the GitHub account you signed in with');
      }
      managed(c, space.slug, 'space.github.sign-in');
      people.set(c.get('tokenHash')!, found);
      audit(c, 'space.github.sign-in', 'success', space.slug, { github: found.person.login });
      return c.json({ login: found.person.login }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/spaces/{slug}/github',
      tags: ['Spaces'],
      summary: 'Links GitHub repositories to a private space',
      description:
        'Those named in `repositories`, or without it every repository of the account that you administer, those shared later included. GitHub is asked again whether you administer them, now and at every reading.',
      security,
      request: {
        params: z.object({ slug: Slug }),
        ...body(
          z.object({
            installation: z.number().int().positive(),
            repositories: z.array(z.number().int().positive()).min(1).max(1000).optional(),
            newAudience: AudienceChoice.default({ who: 'admins', teams: [] }),
          }),
        ),
      },
      responses: {
        201: json(z.object({ items: z.array(SourceSchema) }), 'Repositories linked'),
        400: errors[400],
        ...refusals,
        409: errors[409],
        422: errors[422],
        429: errors[429],
      },
    }),
    async (c) => {
      const { space, user } = managed(c, c.req.valid('param').slug, 'space.source.add');
      const { secrets, reader } = enabled();
      const { installation, repositories, newAudience } = c.req.valid('json');
      knownTeams(space, newAudience.teams);
      takeCheck(user);
      const { github, person, accounts } = await recognised(c);
      const account = accounts.find((a) => a.installation === installation);
      const wanted = repositories && new Set(repositories);
      const chosen = account?.repositories.filter((r) => !wanted || wanted.has(r.id)) ?? [];
      // Never a part of what was asked for, and the same answer whatever the reason.
      if (!account || chosen.length === 0 || (wanted && chosen.length !== wanted.size)) {
        audit(c, 'space.source.add', 'denied', space.slug, { installation, github: person.login });
        throw new HttpError(422, 'NOT_YOURS', 'you do not administer these repositories on GitHub');
      }
      const base = github.site;
      const kind = 'github' as const;
      const added: Array<{ path: string; repository?: number }> = wanted
        ? chosen.map((r) => ({ path: r.path, repository: r.id }))
        : [{ path: account.login }];
      managed(c, space.slug, 'space.source.add');
      assertRoom(
        space,
        added.map(({ path }) => ({ base, path })),
      );
      const teams = knownTeams(space, newAudience.teams);
      const rows = db.transaction(() =>
        added.map(({ path, repository }) => {
          const link = { installation, person, ...(repository ? { repository } : {}) };
          const row = db
            .prepare(
              `INSERT INTO space_sources (space_id, kind, base, path, sealed_key, key_can_write, linked_by,
                 github_login, new_audience, created_at)
               VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?) RETURNING *`,
            )
            .get(
              space.id,
              kind,
              base,
              path,
              secrets.seal(writeLink(link), keyPurpose({ space_id: space.id, kind, base })),
              user.id,
              person.login,
              newAudience.who,
              new Date().toISOString(),
            ) as SpaceSourceRow;
          setAudience('source', row.id, newAudience.who, teams);
          // What a group had read by the rights of someone who has lost them: this link replaces it.
          db.prepare(
            `DELETE FROM space_repositories WHERE path = ? AND source_id IN (
               SELECT id FROM space_sources WHERE space_id = ? AND base = ? AND id <> ?)`,
          ).run(path, space.id, base, row.id);
          return row;
        }),
      )();
      for (const row of rows) {
        audit(c, 'space.source.add', 'success', space.slug, {
          source: sourceUrl(row),
          github: person.login,
          who: newAudience.who,
          teams,
        });
        void reader.read(row.id);
      }
      return c.json({ items: rows.map((row) => sourceDto(sourceOf(space, row.id))) }, 201);
    },
  );

  // --- People ------------------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/members',
      tags: ['Spaces'],
      summary: 'People of a private space',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: {
        200: json(z.object({ items: z.array(MemberSchema) }), 'People'),
        401: errors[401],
        404: errors[404],
      },
    }),
    (c) => {
      const { space, role } = spaceOf(c, c.req.valid('param').slug);
      const rows = db
        .prepare(
          `SELECT u.*, m.role AS space_role, m.joined_at FROM space_members m JOIN users u ON u.id = m.user_id
           WHERE m.space_id = ? ORDER BY m.role, m.joined_at, u.id`,
        )
        .all(space.id) as Array<UserRow & { space_role: SpaceRole; joined_at: string }>;
      return c.json(
        {
          items: rows.map((u) => ({
            userId: u.id,
            login: u.github_login,
            name: u.display_name,
            avatarUrl: u.avatar_url,
            role: u.space_role,
            joinedAt: u.joined_at,
            teams: role === 'admin' ? teamsOf('person', u.id, space.id) : null,
            email: role !== 'admin' ? null : space.company === 1 ? u.email : u.work_email,
            emailChecked: role === 'admin' && (space.company === 1 || u.work_email_checked === 1),
            work: role === 'admin' ? u.work_company_name : null,
            seenAt: role === 'admin' ? u.directory_seen_at : null,
          })),
        },
        200,
      );
    },
  );

  const memberOf = (space: SpaceRow, userId: number): SpaceRole => {
    const role = roleIn(space.id, userId);
    if (!role) throw new HttpError(404, 'NOT_FOUND', 'this person is not in the space');
    return role;
  };

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/v1/spaces/{slug}/members/{userId}',
      tags: ['Spaces'],
      summary: 'Changes the role of a person in a private space',
      security,
      request: {
        params: z.object({ slug: Slug, userId: id('userId') }),
        ...body(z.object({ role: RoleSchema })),
      },
      responses: { 200: Done, 400: errors[400], ...refusals, 409: errors[409] },
    }),
    (c) => {
      const params = c.req.valid('param');
      const { space } = managed(c, params.slug, 'space.member.role');
      assertNotCompany(space, 'the directory of the company says who administers its space');
      const { role } = c.req.valid('json');
      memberOf(space, params.userId);
      if (role !== 'admin') assertAnotherAdmin(space, params.userId);
      db.transaction(() => {
        // Whom an administrator has chosen is no longer there by the door of their company only.
        db.prepare(
          `UPDATE space_members SET role = @role, door_company = CASE @role WHEN 'admin' THEN NULL ELSE door_company END
           WHERE space_id = @space AND user_id = @user`,
        ).run({ role, space: space.id, user: params.userId });
        if (role !== 'admin') loseManagement(db, space.id, params.userId);
      })();
      audit(c, 'space.member.role', 'success', space.slug, { userId: params.userId, role });
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/spaces/{slug}/members/{userId}',
      tags: ['Spaces'],
      summary: 'Removes a person from a private space, or leaves it',
      description:
        'In the space of a company, erases the account of the person, with their sessions and the tokens of their computers. They come back, with a new account, if its directory still lets them in.',
      security,
      request: { params: z.object({ slug: Slug, userId: id('userId') }) },
      responses: { 200: Done, ...refusals, 409: errors[409] },
    }),
    (c) => {
      const params = c.req.valid('param');
      const own = spaceOf(c, params.slug);
      // Anyone can leave; only an administrator removes someone else.
      if (own.user.id === params.userId) requireSession(c);
      else managed(c, params.slug, 'space.member.remove');
      memberOf(own.space, params.userId);
      const company = own.space.company === 1;
      if (company && (own.user.id === params.userId || !userRow(params.userId)?.directory_id))
        assertNotCompany(own.space, 'everyone in the company is in its space, and so is its first account');
      if (!company) assertAnotherAdmin(own.space, params.userId);
      db.transaction(() => {
        if (company) return showOut(db, own.space.id, params.userId);
        db.prepare('DELETE FROM space_members WHERE space_id = ? AND user_id = ?').run(
          own.space.id,
          params.userId,
        );
        loseManagement(db, own.space.id, params.userId);
        if (own.user.id !== params.userId) closeDoorTo(db, own.space.id, userRow(params.userId)!);
      })();
      audit(c, 'space.member.remove', 'success', own.space.slug, { userId: params.userId });
      return c.json({ ok: true as const }, 200);
    },
  );

  // --- The door of a company -----------------------------------------------------

  /** To be called in a transaction. */
  const assertPlace = (spaceId: number): void => {
    if (count('SELECT COUNT(*) AS n FROM space_members WHERE space_id = ?', spaceId) >= MAX_MEMBERS)
      throw new HttpError(409, 'SPACE_FULL', `a space has ${MAX_MEMBERS} people at most`);
  };

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/v1/spaces/{slug}/door',
      tags: ['Spaces'],
      summary: 'Lets the people of your company join a private space by themselves, or no longer',
      description:
        'For an administrator with a work account: the door is for their own company, which Google or Microsoft has just recognised, and for no other. Those who come in are members. Closing it leaves those who are in.',
      security,
      request: { params: z.object({ slug: Slug }), ...body(z.object({ open: z.boolean() })) },
      responses: { 200: json(SpaceSchema, 'Space'), 400: errors[400], ...refusals, 409: errors[409] },
    }),
    (c) => {
      const { space, user } = managed(c, c.req.valid('param').slug, 'space.door');
      assertNotCompany(space, 'the directory of the company says who comes in its space');
      const { open } = c.req.valid('json');
      if (open && !user.work)
        throw new HttpError(
          409,
          'WORK_ACCOUNT_REQUIRED',
          'only an administrator signed in with the account of a company can open the space to it',
        );
      const [company, name] = open ? [user.work!.company, user.work!.companyName] : [null, null];
      db.prepare('UPDATE spaces SET door_company = ?, door_company_name = ? WHERE id = ?').run(
        company,
        name,
        space.id,
      );
      audit(c, 'space.door', 'success', space.slug, { company });
      const after = { ...space, door_company: company, door_company_name: name };
      return c.json(spaceDto(after, 'admin', user.id), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/spaces/{slug}/join',
      tags: ['Spaces'],
      summary: 'Joins a private space that is open to your company',
      description:
        'One of the `open` of `GET /api/v1/spaces`. For anyone else, the space does not exist. Someone who was removed from it needs an invitation.',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: { 200: json(SpaceSchema, 'Space joined'), ...refusals, 409: errors[409] },
    }),
    (c) => {
      enabled();
      const user = currentUser(c);
      const { slug } = c.req.valid('param');
      const space = db.transaction(() => {
        const found = openDoors(db, user.id).find((s) => s.slug === slug);
        if (!found) throw new HttpError(404, 'NOT_FOUND', `space "${slug}" not found`);
        requireSession(c);
        assertPlace(found.id);
        db.prepare(
          "INSERT INTO space_members (space_id, user_id, role, joined_at, door_company) VALUES (?, ?, 'member', ?, ?)",
        ).run(found.id, user.id, new Date().toISOString(), found.door_company);
        return found;
      })();
      audit(c, 'space.join', 'success', space.slug, { role: 'member', door: space.door_company });
      return c.json(spaceDto(space, 'member', user.id), 200);
    },
  );

  mountPublicCatalog(app, Slug, { db, packages, spaceOf, managed, memberOf, teamOf, audit });

  // --- Teams ---------------------------------------------------------------------

  const teamDto = (team: TeamRef): z.infer<typeof TeamSchema> => ({
    ...team,
    memberCount: count('SELECT COUNT(*) AS n FROM space_team_members WHERE team_id = ?', team.id),
    extensionCount: count('SELECT COUNT(*) AS n FROM space_extension_teams WHERE team_id = ?', team.id),
    group: groupOf(team),
  });
  const groupOf = (team: TeamRef): string | null =>
    db.prepare('SELECT directory_group FROM space_teams WHERE id = ?').pluck().get(team.id) as string | null;
  /** To be called in a transaction. Without a group any more, a team keeps its people. */
  const setGroup = (space: SpaceRow, team: TeamRef, group: string | null): void => {
    if (group !== null && space.company !== 1)
      throw new HttpError(409, 'NO_DIRECTORY', 'only the space of a company has groups of a directory');
    db.prepare('UPDATE space_teams SET directory_group = ? WHERE id = ?').run(group, team.id);
    followGroups(db, space.id);
  };
  const TeamGroup = z.string().trim().min(1).max(200).nullable().openapi({
    description: 'The group of the directory of the company that the team is, as the directory writes it.',
  });
  const TeamName = z.string().trim().min(1).max(60);
  const assertFreeName = (space: SpaceRow, name: string, except = 0): void => {
    if (
      db
        .prepare('SELECT 1 FROM space_teams WHERE space_id = ? AND name = ? AND id != ?')
        .get(space.id, name, except)
    )
      throw new HttpError(409, 'TEAM_EXISTS', `the space already has a team "${name}"`);
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/teams',
      tags: ['Spaces'],
      summary: 'Teams of a private space (its administrators)',
      description: 'A member finds their own teams in the space itself.',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: { 200: json(z.object({ items: z.array(TeamSchema) }), 'Teams'), ...refusals },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.teams.list');
      const rows = db
        .prepare('SELECT id, name FROM space_teams WHERE space_id = ? ORDER BY name, id')
        .all(space.id) as TeamRef[];
      return c.json({ items: rows.map(teamDto) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/spaces/{slug}/teams',
      tags: ['Spaces'],
      summary: 'Creates a team in a private space',
      security,
      request: {
        params: z.object({ slug: Slug }),
        ...body(z.object({ name: TeamName, group: TeamGroup.default(null) })),
      },
      responses: { 201: json(TeamSchema, 'Team created'), 400: errors[400], ...refusals, 409: errors[409] },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.team.create');
      const { name, group } = c.req.valid('json');
      assertFreeName(space, name);
      if (count('SELECT COUNT(*) AS n FROM space_teams WHERE space_id = ?', space.id) >= MAX_TEAMS)
        throw new HttpError(409, 'TOO_MANY_TEAMS', `a space has ${MAX_TEAMS} teams at most`);
      const team = db.transaction(() => {
        const row = db
          .prepare('INSERT INTO space_teams (space_id, name, created_at) VALUES (?, ?, ?) RETURNING id, name')
          .get(space.id, name, new Date().toISOString()) as TeamRef;
        if (group !== null) setGroup(space, row, group);
        return row;
      })();
      audit(c, 'space.team.create', 'success', space.slug, {
        team: team.id,
        name,
        ...(group !== null ? { group } : {}),
      });
      return c.json(teamDto(team), 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/v1/spaces/{slug}/teams/{id}',
      tags: ['Spaces'],
      summary: 'Renames a team, or changes who is in it',
      description:
        '`add` and `remove` name people of the space; a team that is a group of the directory of the company takes neither. What the team sees is chosen on the extensions.',
      security,
      request: {
        params: z.object({ slug: Slug, id: id('id') }),
        ...body(
          z.object({
            name: TeamName.optional(),
            group: TeamGroup.optional(),
            add: z.array(z.number().int().positive()).max(MAX_MEMBERS).default([]),
            remove: z.array(z.number().int().positive()).max(MAX_MEMBERS).default([]),
          }),
        ),
      },
      responses: { 200: json(TeamSchema, 'Team'), 400: errors[400], ...refusals, 409: errors[409] },
    }),
    (c) => {
      const params = c.req.valid('param');
      const { space } = managed(c, params.slug, 'space.team.update');
      const team = teamOf(space, params.id);
      const { name, group, add, remove } = c.req.valid('json');
      if (name !== undefined) assertFreeName(space, name, team.id);
      const before = groupOf(team);
      if ((group === undefined ? before : group) !== null && add.length + remove.length > 0)
        throw new HttpError(
          409,
          'DIRECTORY_MANAGED',
          'the people of this team are those of its group: change the group in the directory',
        );
      for (const userId of add) memberOf(space, userId);
      const changed = db.transaction(() => {
        if (name !== undefined) db.prepare('UPDATE space_teams SET name = ? WHERE id = ?').run(name, team.id);
        if (group !== undefined) setGroup(space, team, group);
        const take = db.prepare('DELETE FROM space_team_members WHERE team_id = ? AND user_id = ?');
        const put = db.prepare(
          'INSERT OR IGNORE INTO space_team_members (team_id, space_id, user_id) VALUES (?, ?, ?)',
        );
        return {
          removed: remove.filter((userId) => take.run(team.id, userId).changes > 0),
          added: add.filter((userId) => put.run(team.id, space.id, userId).changes > 0),
        };
      })();
      if (name !== undefined && name !== team.name)
        audit(c, 'space.team.rename', 'success', space.slug, { team: team.id, name });
      if (group !== undefined && group !== before)
        audit(c, 'space.team.group', 'success', space.slug, { team: team.id, group });
      if (changed.added.length + changed.removed.length > 0)
        audit(c, 'space.team.members', 'success', space.slug, { team: team.id, ...changed });
      return c.json(teamDto(teamOf(space, team.id)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/spaces/{slug}/teams/{id}',
      tags: ['Spaces'],
      summary: 'Deletes a team of a private space',
      description:
        'Its people stay in the space. What only this team saw is then seen by the administrators only.',
      security,
      request: { params: z.object({ slug: Slug, id: id('id') }) },
      responses: { 200: Done, ...refusals },
    }),
    (c) => {
      const params = c.req.valid('param');
      const { space } = managed(c, params.slug, 'space.team.delete');
      const team = teamOf(space, params.id);
      db.transaction(() => {
        db.prepare('DELETE FROM space_teams WHERE id = ?').run(team.id);
        db.prepare(
          `UPDATE space_extensions SET audience = 'admins' WHERE audience = 'teams'
             AND NOT EXISTS (SELECT 1 FROM space_extension_teams x WHERE x.extension_id = space_extensions.id)
             AND repository_id IN (SELECT r.id FROM space_repositories r JOIN space_sources s ON s.id = r.source_id
                                   WHERE s.space_id = ?)`,
        ).run(space.id);
        db.prepare(
          `UPDATE space_sources SET new_audience = 'admins' WHERE new_audience = 'teams' AND space_id = ?
             AND NOT EXISTS (SELECT 1 FROM space_source_teams x WHERE x.source_id = space_sources.id)`,
        ).run(space.id);
      })();
      audit(c, 'space.team.delete', 'success', space.slug, { team: team.id, name: team.name });
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/groups',
      tags: ['Spaces'],
      summary: 'Groups of the directory of the company, to make teams of them (administrators)',
      description:
        'Those of the people who have signed in: the directory does not give the others. Empty in the other spaces.',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: {
        200: json(
          z.object({ items: z.array(z.object({ name: z.string(), memberCount: z.number().int() })) }),
          'Groups',
        ),
        ...refusals,
      },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.groups.list');
      const items = db
        .prepare(
          `SELECT g.name, COUNT(*) AS memberCount FROM user_groups g
             JOIN space_members m ON m.user_id = g.user_id AND m.space_id = @space
           WHERE (SELECT company FROM spaces WHERE id = @space) = 1 GROUP BY g.name ORDER BY g.name`,
        )
        .all({ space: space.id }) as Array<{ name: string; memberCount: number }>;
      return c.json({ items }, 200);
    },
  );

  // --- Invitations ---------------------------------------------------------------

  const now = (): string => new Date().toISOString();
  const openInvitation = (token: string): (SpaceInvitationRow & { space: SpaceRow }) | undefined => {
    const row = db
      .prepare('SELECT * FROM space_invitations WHERE token_hash = ? AND expires_at > ?')
      .get(hashToken(token), now()) as SpaceInvitationRow | undefined;
    return (
      row && { ...row, space: db.prepare('SELECT * FROM spaces WHERE id = ?').get(row.space_id) as SpaceRow }
    );
  };
  const gone = (): HttpError =>
    new HttpError(404, 'INVITATION_INVALID', 'this invitation has expired, was used or was withdrawn');

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/invitations',
      tags: ['Spaces'],
      summary: 'Invitations nobody has used yet (administrators of the space)',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: { 200: json(z.object({ items: z.array(InvitationSchema) }), 'Invitations'), ...refusals },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.invitations.list');
      const rows = db
        .prepare('SELECT * FROM space_invitations WHERE space_id = ? AND expires_at > ? ORDER BY id')
        .all(space.id, now()) as SpaceInvitationRow[];
      return c.json({ items: rows.map(invitationDto) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/spaces/{slug}/invitations',
      tags: ['Spaces'],
      summary: 'Makes an invitation to a private space',
      description: `For one person, during ${INVITATION_DAYS} days. The token is returned only once: only its hash is kept. With \`login\`, only that GitHub account can use it; with \`email\`, only the work account that Google or Microsoft says has that address. An invitation that makes an administrator must have one of them.`,
      security,
      request: {
        params: z.object({ slug: Slug }),
        ...body(
          z.object({
            role: RoleSchema.default('member'),
            note: z.string().trim().max(80).optional().openapi({ description: 'Who it is for.' }),
            login: Login.optional(),
            email: Email.optional(),
            teams: z.array(z.number().int().positive()).max(MAX_TEAMS).default([]),
          }),
        ),
      },
      responses: {
        201: json(InvitationSchema.extend({ token: z.string() }), 'Invitation made'),
        400: errors[400],
        ...refusals,
        409: errors[409],
      },
    }),
    (c) => {
      const { space, user } = managed(c, c.req.valid('param').slug, 'space.invite');
      assertNotCompany(space, 'nobody is invited here: the directory of the company lets its people in');
      const { role, note, login, email, ...asked } = c.req.valid('json');
      if (role === 'admin' && !login && !email)
        throw new HttpError(
          400,
          'LOGIN_REQUIRED',
          'an invitation that makes an administrator names the account it is for',
        );
      if (login && email)
        throw new HttpError(400, 'VALIDATION', 'an invitation is for one account: `login` or `email`');
      const teams = knownTeams(space, asked.teams);
      db.prepare('DELETE FROM space_invitations WHERE expires_at <= ?').run(now());
      if (
        count('SELECT COUNT(*) AS n FROM space_invitations WHERE space_id = ?', space.id) >= MAX_INVITATIONS
      )
        throw new HttpError(409, 'TOO_MANY_INVITATIONS', 'too many invitations are waiting: withdraw some');
      const token = randomBytes(32).toString('base64url');
      const row = db.transaction(() => {
        const row = db
          .prepare(
            `INSERT INTO space_invitations (space_id, token_hash, role, note, login, email, created_by, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          )
          .get(
            space.id,
            hashToken(token),
            role,
            note || null,
            login ?? null,
            email ?? null,
            user.id,
            now(),
            new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000).toISOString(),
          ) as SpaceInvitationRow;
        const add = db.prepare('INSERT INTO space_invitation_teams (invitation_id, team_id) VALUES (?, ?)');
        for (const team of teams) add.run(row.id, team);
        return row;
      })();
      audit(c, 'space.invite', 'success', space.slug, {
        role,
        teams,
        ...(login ? { login } : {}),
        ...(email ? { email } : {}),
      });
      return c.json({ ...invitationDto(row), token }, 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/v1/spaces/{slug}/invitations/{id}',
      tags: ['Spaces'],
      summary: 'Withdraws an invitation',
      security,
      request: { params: z.object({ slug: Slug, id: id('id') }) },
      responses: { 200: Done, ...refusals },
    }),
    (c) => {
      const params = c.req.valid('param');
      const { space } = managed(c, params.slug, 'space.invitation.withdraw');
      const { changes } = db
        .prepare('DELETE FROM space_invitations WHERE id = ? AND space_id = ?')
        .run(params.id, space.id);
      if (changes === 0) throw new HttpError(404, 'NOT_FOUND', 'invitation not found');
      audit(c, 'space.invitation.withdraw', 'success', space.slug);
      return c.json({ ok: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/space-invitations/look',
      tags: ['Spaces'],
      summary: 'What an invitation is for, before signing in',
      description: 'A POST, so that the token stays out of the addresses, which are written in logs.',
      request: body(Invitation),
      responses: {
        200: json(
          z.object({
            space: z.string(),
            invitedBy: z.string().nullable(),
            role: RoleSchema,
            reserved: z.boolean().openapi({ description: 'Only one account can use it.' }),
            reservedFor: z
              .enum(['github', 'work'])
              .nullable()
              .openapi({ description: 'Whether this account is one of GitHub, or that of a company.' }),
            expiresAt: z.string(),
          }),
          'Invitation',
        ),
        400: errors[400],
        404: errors[404],
      },
    }),
    (c) => {
      enabled();
      const invitation = openInvitation(c.req.valid('json').token);
      if (!invitation) throw gone();
      const { invitedBy, role, login, email, expiresAt } = invitationDto(invitation);
      // Not whose it is: the link can have reached someone else.
      const reservedFor = login !== null ? ('github' as const) : email !== null ? ('work' as const) : null;
      const reserved = reservedFor !== null;
      const space = invitation.space.name;
      return c.json({ space, invitedBy, role, reserved, reservedFor, expiresAt }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/space-invitations/accept',
      tags: ['Spaces'],
      summary: 'Joins a private space with an invitation',
      description: 'The invitation is then used up. Someone already in the space keeps their role.',
      security,
      request: body(Invitation),
      responses: { 200: json(SpaceSchema, 'Space joined'), 400: errors[400], ...refusals, 409: errors[409] },
    }),
    (c) => {
      enabled();
      const user = currentUser(c);
      requireSession(c);
      const { space, role, joined } = db.transaction(() => {
        const invitation = openInvitation(c.req.valid('json').token);
        if (!invitation) throw gone();
        const before = roleIn(invitation.space_id, user.id);
        // Opened by the person who made it, or by a member: it stays for the one it is for.
        if (before) return { space: invitation.space, role: before, joined: false };
        if (invitation.login !== null && invitation.login.toLowerCase() !== user.login?.toLowerCase()) {
          audit(c, 'space.join', 'denied', invitation.space.slug);
          throw new HttpError(403, 'INVITATION_FOR_ANOTHER', 'this invitation is for another GitHub account');
        }
        // An address that the directory has not checked is what its administrator wrote: it opens nothing.
        if (
          invitation.email !== null &&
          !(user.work?.emailChecked && user.work.email?.toLowerCase() === invitation.email.toLowerCase())
        ) {
          audit(c, 'space.join', 'denied', invitation.space.slug);
          if (user.work && !user.work.emailChecked)
            throw new HttpError(
              403,
              'ADDRESS_NOT_CHECKED',
              'this invitation is for one address, and Microsoft does not say that yours is really yours: ask for an invitation without an address',
            );
          throw new HttpError(403, 'INVITATION_FOR_ANOTHER', 'this invitation is for another work account');
        }
        assertPlace(invitation.space_id);
        forgetShownOut(db, invitation.space_id, userRow(user.id)!);
        db.prepare('INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(
          invitation.space_id,
          user.id,
          invitation.role,
          now(),
        );
        db.prepare(
          `INSERT INTO space_team_members (team_id, space_id, user_id)
           SELECT team_id, ?, ? FROM space_invitation_teams WHERE invitation_id = ?`,
        ).run(invitation.space_id, user.id, invitation.id);
        db.prepare('DELETE FROM space_invitations WHERE id = ?').run(invitation.id);
        return { space: invitation.space, role: invitation.role, joined: true };
      })();
      if (joined) audit(c, 'space.join', 'success', space.slug, { role });
      return c.json(spaceDto(space, role, user.id), 200);
    },
  );
}

/** Page of a folder on its git host, as it was when it was read. */
function folderUrl(kind: HostKind, repository: string, commit: string | null, folder: string): string {
  if (!commit) return repository;
  const at = folder.split('/').map(encodeURIComponent).join('/');
  if (kind === 'github') return `${repository}/tree/${commit}/${at}`;
  if (kind === 'gitlab') return `${repository}/-/tree/${commit}/${at}`;
  if (kind === 'bitbucket') return `${repository}/src/${commit}/${at}`;
  return `${repository}/browse/${at}?at=${commit}`;
}

const canCreate = (creation: SpacesOptions['creation'], user: User): boolean =>
  creation === 'everyone' || (creation === 'admins' && user.role === 'admin');

/** Whether a person is in a space, or could create one: the site shows its page to them only. */
export function hasSpaces(db: Db, spaces: SpacesOptions | undefined, user: User): boolean {
  if (!spaces) return false;
  if (canCreate(spaces.creation, user)) return true;
  return db.prepare('SELECT 1 FROM space_members WHERE user_id = ?').get(user.id) !== undefined;
}

/**
 * What the end of an account does to its spaces: those where it is alone go with it, and one that has
 * other people but no other administrator has to be given to someone first.
 */
export function leaveSpaces(db: Db, userId: number): { remove: number[]; needsAdmin: string[] } {
  const rows = db
    .prepare(
      `SELECT s.id, s.name, (SELECT COUNT(*) FROM space_members o WHERE o.space_id = s.id AND o.user_id != m.user_id) AS others
       FROM spaces s JOIN space_members m ON m.space_id = s.id WHERE s.company = 0 AND m.user_id = ? AND m.role = 'admin'
       AND NOT EXISTS (SELECT 1 FROM space_members a WHERE a.space_id = s.id AND a.role = 'admin' AND a.user_id != m.user_id)`,
    )
    .all(userId) as Array<{ id: number; name: string; others: number }>;
  return {
    remove: rows.filter((r) => r.others === 0).map((r) => r.id),
    needsAdmin: rows.filter((r) => r.others > 0).map((r) => r.name),
  };
}
