import { randomBytes } from 'node:crypto';
import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { hashToken } from '../auth.js';
import type {
  Db,
  SpaceExtensionRow,
  SpaceInvitationRow,
  SpaceRepositoryRow,
  SpaceRole,
  SpaceRow,
  SpaceSourceRow,
  UserRow,
} from '../db.js';
import type { User } from '../extensions.js';
import { RateLimiter } from '../github.js';
import { HttpError } from '../http-error.js';
import {
  ContentCountsSchema,
  ContentsSchema,
  type Env,
  errors,
  FindingSchema,
  json,
  OwnerSchema,
  security,
  ToolSchema,
} from '../schemas.js';
import { SourceError } from './errors.js';
import {
  HOST_KINDS,
  type HostKind,
  type KeyInfo,
  listRepositories,
  parseAddress,
  sourceUrl,
} from './hosts.js';
import type { NetworkRules } from './network.js';
import { keyPurpose, saveKeyInfo, type SpaceReader } from './reader.js';
import type { SecretBox } from './secrets.js';

export interface SpacesOptions {
  /** Who can create a space. People invited to one always see it. */
  creation: 'admins' | 'everyone';
  secrets: SecretBox;
  reader: SpaceReader;
  rules?: NetworkRules;
}

export interface SpacesContext {
  db: Db;
  spaces: SpacesOptions | undefined;
  currentUser(c: Context<Env>): User;
  audit(
    c: Context<Env>,
    action: string,
    outcome: 'success' | 'denied' | 'failure',
    target?: string,
    details?: Record<string, unknown>,
  ): void;
}

const MAX_SPACES_PER_ACCOUNT = 3;
const MAX_SOURCES = 20;
const MAX_MEMBERS = 500;
const MAX_INVITATIONS = 100;
const INVITATION_DAYS = 7;

const RoleSchema = z.enum(['admin', 'member']).openapi('SpaceRole', {
  description:
    '`admin`: links the repositories, chooses what is shown, invites people. `member`: sees what is shown.',
});
const SpaceSchema = z
  .object({
    slug: z.string(),
    name: z.string(),
    role: RoleSchema.openapi({ description: 'Your role in it.' }),
    extensionCount: z.number().int().openapi({ description: 'Extensions you can see.' }),
    memberCount: z.number().int(),
    createdAt: z.string(),
  })
  .openapi('Space');
const ProblemSchema = z.string().nullable().openapi({
  description:
    'Why it could not be read: `KEY_REFUSED`, `KEY_CAN_WRITE`, `KEY_MISSING_RIGHT`, `KEY_LOST`, `SOURCE_NOT_FOUND`, `HOST_UNREACHABLE`, `HOST_ERROR`, `ADDRESS_INVALID`, `ADDRESS_NOT_PUBLIC`, `REPOSITORY_TOO_LARGE` or `REPOSITORY_UNREADABLE`.',
});
const SourceSchema = z
  .object({
    id: z.number().int(),
    kind: z.enum(HOST_KINDS),
    url: z.string(),
    path: z.string(),
    keyCanWrite: z.boolean().nullable().openapi({ description: 'Null when the host does not say.' }),
    keyExpiresAt: z.string().nullable(),
    showNew: z
      .boolean()
      .openapi({ description: 'The extensions found from now on are shown to the whole space at once.' }),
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
    shown: z.boolean().openapi({
      description: 'Shown to the members. One that the security scan blocks is never shown to them.',
    }),
    repository: z.object({ path: z.string(), url: z.string() }),
    folder: z.string(),
    url: z.string().openapi({ description: 'Its folder on the git host.' }),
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
const MemberSchema = OwnerSchema.extend({
  userId: z.number().int(),
  role: RoleSchema,
  joinedAt: z.string(),
}).openapi('SpaceMember');
const InvitationSchema = z
  .object({
    id: z.number().int(),
    role: RoleSchema,
    note: z.string().nullable(),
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
export function mountSpaces(app: OpenAPIHono<Env>, { db, spaces, currentUser, audit }: SpacesContext): void {
  // Each address given by a person makes the server call another one.
  const checks = new RateLimiter(30, 60 * 60 * 1000);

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
  const VISIBLE = 'e.shown = 1 AND e.scan_blocked = 0';
  const FROM_SPACE = `FROM space_extensions e JOIN space_repositories r ON r.id = e.repository_id
     JOIN space_sources s ON s.id = r.source_id WHERE s.space_id = ?`;

  const spaceDto = (space: SpaceRow, role: SpaceRole): z.infer<typeof SpaceSchema> => ({
    slug: space.slug,
    name: space.name,
    role,
    extensionCount: count(
      `SELECT COUNT(*) AS n ${FROM_SPACE}${role === 'admin' ? '' : ` AND ${VISIBLE}`}`,
      space.id,
    ),
    memberCount: count('SELECT COUNT(*) AS n FROM space_members WHERE space_id = ?', space.id),
    createdAt: space.created_at,
  });
  const sourceDto = (s: SpaceSourceRow): z.infer<typeof SourceSchema> => ({
    id: s.id,
    kind: s.kind,
    url: sourceUrl(s),
    path: s.path,
    keyCanWrite: s.key_can_write === null ? null : s.key_can_write === 1,
    keyExpiresAt: s.key_expires_at,
    showNew: s.show_new === 1,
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
  };
  const LISTED = `SELECT e.*, r.path AS repository_path, r.web_url AS repository_url, r.commit_sha, s.kind ${FROM_SPACE}`;
  const extensionDto = (e: Listed): z.infer<typeof ExtensionSchema> => {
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
        hooks: contents.hooks.length,
        mcpServers: contents.mcpServers.length,
      },
      scan:
        e.scan_blocked === 1 ? 'blocked' : findings.some((f) => f.severity !== 'info') ? 'warnings' : 'clean',
      shown: e.shown === 1,
      repository: { path: e.repository_path, url: e.repository_url },
      folder: e.folder,
      url: folderUrl(e.kind, e.repository_url, e.commit_sha, e.folder),
      foundAt: e.found_at,
      changedAt: e.changed_at,
    };
  };
  const invitationDto = (i: SpaceInvitationRow): z.infer<typeof InvitationSchema> => {
    const by = i.created_by === null ? undefined : userRow(i.created_by);
    return {
      id: i.id,
      role: i.role,
      note: i.note,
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
  app.use('/api/v1/spaces/*', async (c, next) => {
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
        200: json(z.object({ items: z.array(SpaceSchema), canCreate: z.boolean() }), 'Spaces'),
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
          items: rows.map((r) => spaceDto(r, r.role)),
          canCreate: creation === 'everyone' || user.role === 'admin',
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
      if (creation === 'admins' && user.role !== 'admin') {
        audit(c, 'space.create', 'denied');
        throw new HttpError(403, 'FORBIDDEN', 'only an administrator of this server can create a space');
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
      return c.json(spaceDto(space, 'admin'), 201);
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
      const { space, role } = spaceOf(c, c.req.valid('param').slug);
      return c.json(spaceDto(space, role), 200);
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
      responses: { 200: json(SpaceSchema, 'Space'), 400: errors[400], ...refusals },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.rename');
      const { name } = c.req.valid('json');
      db.prepare('UPDATE spaces SET name = ? WHERE id = ?').run(name, space.id);
      audit(c, 'space.rename', 'success', space.slug);
      return c.json(spaceDto({ ...space, name }, 'admin'), 200);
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
      responses: { 200: Done, ...refusals },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.delete');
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
      description: 'A member sees those that are shown; an administrator, all of them.',
      security,
      request: { params: z.object({ slug: Slug }) },
      responses: {
        200: json(z.object({ items: z.array(ExtensionSchema) }), 'Extensions'),
        401: errors[401],
        404: errors[404],
      },
    }),
    (c) => {
      const { space, role } = spaceOf(c, c.req.valid('param').slug);
      const rows = db
        .prepare(`${LISTED}${role === 'admin' ? '' : ` AND ${VISIBLE}`} ORDER BY e.name COLLATE NOCASE, e.id`)
        .all(space.id) as Listed[];
      return c.json({ items: rows.map(extensionDto) }, 200);
    },
  );

  const extensionOf = (c: Context<Env>, slug: string, extensionId: number): Listed => {
    const { space, role } = spaceOf(c, slug);
    const row = db
      .prepare(`${LISTED} AND e.id = ?${role === 'admin' ? '' : ` AND ${VISIBLE}`}`)
      .get(space.id, extensionId) as Listed | undefined;
    if (!row) throw new HttpError(404, 'NOT_FOUND', `extension ${extensionId} not found`);
    return row;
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
      const e = extensionOf(c, params.slug, params.id);
      const { skills, agents, commands, instructions, hooks, mcpServers, scripts } = JSON.parse(
        e.summary,
      ) as z.infer<typeof ContentsSchema> & { scripts: string[] };
      return c.json(
        {
          ...extensionDto(e),
          contents: { skills, agents, commands, instructions, hooks, mcpServers },
          scripts,
          files: JSON.parse(e.files) as Array<{ path: string; size: number }>,
          findings: JSON.parse(e.findings) as Array<z.infer<typeof FindingSchema>>,
          commit: e.commit_sha,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/v1/spaces/{slug}/extensions',
      tags: ['Spaces'],
      summary: 'Shows extensions to the members of a private space, or hides them',
      security,
      request: {
        params: z.object({ slug: Slug }),
        ...body(z.object({ ids: z.array(z.number().int().positive()).min(1).max(5000), shown: z.boolean() })),
      },
      responses: {
        200: json(
          z.object({
            changed: z.number().int(),
            blocked: z.number().int().openapi({
              description: 'Those that the security check blocks: they stay hidden, even once corrected.',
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
      const { ids, shown } = c.req.valid('json');
      const found = db.prepare(`SELECT e.id, e.shown, e.scan_blocked ${FROM_SPACE} AND e.id = ?`);
      const write = db.prepare('UPDATE space_extensions SET shown = ? WHERE id = ?');
      const value = shown ? 1 : 0;
      const { changed, blocked } = db.transaction(() => {
        const rows = [...new Set(ids)]
          .map((one) => found.get(space.id, one) as Pick<SpaceExtensionRow, 'id' | 'shown' | 'scan_blocked'>)
          .filter(Boolean);
        // Showing one that is blocked would only take effect later, once its files have changed.
        const free = shown ? rows.filter((e) => e.scan_blocked === 0) : rows;
        const changed = free.filter((e) => e.shown !== value).map((e) => e.id);
        for (const one of changed) write.run(value, one);
        return { changed, blocked: rows.length - free.length };
      })();
      if (changed.length > 0)
        audit(c, 'space.extensions.show', 'success', space.slug, { shown, ids: changed });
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
      responses: { 200: json(z.object({ items: z.array(SourceSchema) }), 'Repositories'), ...refusals },
    }),
    (c) => {
      const { space } = managed(c, c.req.valid('param').slug, 'space.sources.list');
      const rows = db
        .prepare('SELECT * FROM space_sources WHERE space_id = ? ORDER BY id')
        .all(space.id) as SpaceSourceRow[];
      return c.json({ items: rows.map(sourceDto) }, 200);
    },
  );

  const sourceOf = (space: SpaceRow, sourceId: number): SpaceSourceRow => {
    const row = db
      .prepare('SELECT * FROM space_sources WHERE id = ? AND space_id = ?')
      .get(sourceId, space.id) as SpaceSourceRow | undefined;
    if (!row) throw new HttpError(404, 'NOT_FOUND', `source ${sourceId} not found`);
    return row;
  };
  /** Tries a key on its host, and refuses one that could change the repositories. */
  const checkKey = async (address: Parameters<typeof sourceUrl>[0], key: string): Promise<KeyInfo> => {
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
            kind: z.enum(HOST_KINDS),
            address: z.string().trim().min(1).max(1000),
            key: Key,
            showNew: z.boolean().default(false),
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
      const { kind, address, key, showNew } = c.req.valid('json');
      let source;
      try {
        source = parseAddress(kind, address, rules);
      } catch (e) {
        return refused(e);
      }
      const assertRoom = (): void => {
        if (
          db
            .prepare('SELECT 1 FROM space_sources WHERE space_id = ? AND base = ? AND path = ?')
            .get(space.id, source.base, source.path)
        )
          throw new HttpError(409, 'SOURCE_EXISTS', 'this address is already linked to the space');
        if (count('SELECT COUNT(*) AS n FROM space_sources WHERE space_id = ?', space.id) >= MAX_SOURCES)
          throw new HttpError(409, 'TOO_MANY_SOURCES', `a space links ${MAX_SOURCES} addresses at most`);
      };
      assertRoom();
      takeCheck(user);
      const info = await checkKey(source, key);
      // The space, and the rights of this person in it, can have changed while the host was answering.
      managed(c, space.slug, 'space.source.add');
      assertRoom();
      const row = db
        .prepare(
          `INSERT INTO space_sources (space_id, kind, base, path, sealed_key, show_new, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(
          space.id,
          source.kind,
          source.base,
          source.path,
          secrets.seal(key, keyPurpose({ space_id: space.id, kind, base: source.base })),
          showNew ? 1 : 0,
          new Date().toISOString(),
        ) as SpaceSourceRow;
      saveKeyInfo(db, row.id, info);
      audit(c, 'space.source.add', 'success', space.slug, { source: sourceUrl(source), showNew });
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
      security,
      request: {
        params: z.object({ slug: Slug, id: id('id') }),
        ...body(z.object({ key: Key.optional(), showNew: z.boolean().optional() })),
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
      const { key, showNew } = c.req.valid('json');
      if (key !== undefined) {
        takeCheck(user);
        const info = await checkKey(source, key);
        managed(c, space.slug, 'space.source.update');
        sourceOf(space, source.id);
        db.prepare('UPDATE space_sources SET sealed_key = ?, problem = NULL WHERE id = ?').run(
          secrets.seal(key, keyPurpose(source)),
          source.id,
        );
        saveKeyInfo(db, source.id, info);
        audit(c, 'space.source.key', 'success', space.slug, { source: sourceUrl(source) });
        void reader.readAgain(source.id);
      }
      if (showNew !== undefined) {
        db.prepare('UPDATE space_sources SET show_new = ? WHERE id = ?').run(showNew ? 1 : 0, source.id);
        audit(c, 'space.source.sharing', 'success', space.slug, { source: sourceUrl(source), showNew });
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
        'Their key and everything read from them are erased here. The repositories are not touched.',
      security,
      request: { params: z.object({ slug: Slug, id: id('id') }) },
      responses: { 200: Done, ...refusals },
    }),
    (c) => {
      const params = c.req.valid('param');
      const { space } = managed(c, params.slug, 'space.source.remove');
      const source = sourceOf(space, params.id);
      db.prepare('DELETE FROM space_sources WHERE id = ?').run(source.id);
      audit(c, 'space.source.remove', 'success', space.slug, { source: sourceUrl(source) });
      return c.json({ ok: true as const }, 200);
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
      const { space } = spaceOf(c, c.req.valid('param').slug);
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
          })),
        },
        200,
      );
    },
  );

  /** The links this person made and that nobody has used yet: they would let them back in. */
  const forgetInvitationsBy = (space: SpaceRow, userId: number): void =>
    void db
      .prepare('DELETE FROM space_invitations WHERE space_id = ? AND created_by = ?')
      .run(space.id, userId);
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
      const { role } = c.req.valid('json');
      memberOf(space, params.userId);
      if (role !== 'admin') assertAnotherAdmin(space, params.userId);
      db.transaction(() => {
        db.prepare('UPDATE space_members SET role = ? WHERE space_id = ? AND user_id = ?').run(
          role,
          space.id,
          params.userId,
        );
        if (role !== 'admin') forgetInvitationsBy(space, params.userId);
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
      assertAnotherAdmin(own.space, params.userId);
      db.transaction(() => {
        db.prepare('DELETE FROM space_members WHERE space_id = ? AND user_id = ?').run(
          own.space.id,
          params.userId,
        );
        forgetInvitationsBy(own.space, params.userId);
      })();
      audit(c, 'space.member.remove', 'success', own.space.slug, { userId: params.userId });
      return c.json({ ok: true as const }, 200);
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
      description: `For one person, during ${INVITATION_DAYS} days. The token is returned only once: only its hash is kept.`,
      security,
      request: {
        params: z.object({ slug: Slug }),
        ...body(
          z.object({
            role: RoleSchema.default('member'),
            note: z.string().trim().max(80).optional().openapi({ description: 'Who it is for.' }),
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
      const { role, note } = c.req.valid('json');
      db.prepare('DELETE FROM space_invitations WHERE expires_at <= ?').run(now());
      if (
        count('SELECT COUNT(*) AS n FROM space_invitations WHERE space_id = ?', space.id) >= MAX_INVITATIONS
      )
        throw new HttpError(409, 'TOO_MANY_INVITATIONS', 'too many invitations are waiting: withdraw some');
      const token = randomBytes(32).toString('base64url');
      const row = db
        .prepare(
          `INSERT INTO space_invitations (space_id, token_hash, role, note, created_by, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(
          space.id,
          hashToken(token),
          role,
          note || null,
          user.id,
          now(),
          new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000).toISOString(),
        ) as SpaceInvitationRow;
      audit(c, 'space.invite', 'success', space.slug, { role });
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
      const { invitedBy, role, expiresAt } = invitationDto(invitation);
      return c.json({ space: invitation.space.name, invitedBy, role, expiresAt }, 200);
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
        if (
          count('SELECT COUNT(*) AS n FROM space_members WHERE space_id = ?', invitation.space_id) >=
          MAX_MEMBERS
        )
          throw new HttpError(409, 'SPACE_FULL', `a space has ${MAX_MEMBERS} people at most`);
        db.prepare('INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(
          invitation.space_id,
          user.id,
          invitation.role,
          now(),
        );
        db.prepare('DELETE FROM space_invitations WHERE id = ?').run(invitation.id);
        return { space: invitation.space, role: invitation.role, joined: true };
      })();
      if (joined) audit(c, 'space.join', 'success', space.slug, { role });
      return c.json(spaceDto(space, role), 200);
    },
  );
}

/** Address of a space: its name, then a few characters so that no one learns which names exist. */
function newSlug(name: string): string {
  const words = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `${words || 'space'}-${randomBytes(4).toString('hex')}`;
}

/** Page of a folder on its git host, as it was when it was read. */
function folderUrl(kind: HostKind, repository: string, commit: string | null, folder: string): string {
  if (!commit) return repository;
  const at = folder.split('/').map(encodeURIComponent).join('/');
  if (kind === 'gitlab') return `${repository}/-/tree/${commit}/${at}`;
  if (kind === 'bitbucket') return `${repository}/src/${commit}/${at}`;
  return `${repository}/browse/${at}?at=${commit}`;
}

/** Whether a person is in a space, or could create one: the site shows its page to them only. */
export function hasSpaces(db: Db, spaces: SpacesOptions | undefined, user: User): boolean {
  if (!spaces) return false;
  if (spaces.creation === 'everyone' || user.role === 'admin') return true;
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
       FROM spaces s JOIN space_members m ON m.space_id = s.id WHERE m.user_id = ? AND m.role = 'admin'
       AND NOT EXISTS (SELECT 1 FROM space_members a WHERE a.space_id = s.id AND a.role = 'admin' AND a.user_id != m.user_id)`,
    )
    .all(userId) as Array<{ id: number; name: string; others: number }>;
  return {
    remove: rows.filter((r) => r.others === 0).map((r) => r.id),
    needsAdmin: rows.filter((r) => r.others > 0).map((r) => r.name),
  };
}
