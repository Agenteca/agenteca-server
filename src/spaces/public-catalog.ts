import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { CatalogRule, Db, SpaceRole, SpaceRow } from '../db.js';
import type { User } from '../extensions.js';
import { HttpError } from '../http-error.js';
import { type Env, errors, json, security, ToolSchema } from '../schemas.js';

/** From the narrowest to the widest. */
const RULES = ['nothing', 'accepted', 'everything'] as const satisfies readonly CatalogRule[];
const MAX_ACCEPTED = 2000;

export const CatalogRuleSchema = z.enum(RULES).openapi('SpaceCatalogRule', {
  description:
    'What the people of a space can install from the public catalog: `everything`, only what the space has `accepted`, or `nothing`.',
});
/** A package of the public catalog, in a few words. */
export const AcceptedPackageSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    title: z.string().nullable(),
    description: z.string().nullable(),
    source: z.string().openapi({ description: 'OpenAPM reference, whatever the version.' }),
    tools: z.array(ToolSchema),
    packs: z
      .array(
        z.object({
          slug: z.string(),
          selected: z
            .boolean()
            .openapi({ description: 'The pack installs it; otherwise it only offers it.' }),
        }),
      )
      .openapi({ description: 'The packs of the public catalog that have it.' }),
  })
  .openapi('SpaceAcceptedPackage');
export type AcceptedPackage = z.infer<typeof AcceptedPackageSchema>;

const PublicCatalogSchema = z
  .object({
    rule: CatalogRuleSchema.openapi({
      description:
        'The rule for you: that of your teams that have one, the widest when there are several, or that of the space. It never limits the administrators of the space.',
    }),
    space: CatalogRuleSchema.nullable().openapi({
      description: 'The rule of the space (told to its administrators only).',
    }),
    teams: z
      .array(z.object({ id: z.number().int(), name: z.string(), rule: CatalogRuleSchema.nullable() }))
      .nullable()
      .openapi({ description: 'Null rule: like the space. Told to the administrators of the space only.' }),
    accepted: z.array(AcceptedPackageSchema).openapi({
      description: 'What the space has accepted; empty for someone whose rule is not `accepted`.',
    }),
  })
  .openapi('SpacePublicCatalog');

/** What a person can install from the public catalog, because of one space. */
export function catalogRule(db: Db, space: SpaceRow, role: SpaceRole, userId: number): CatalogRule {
  // They choose the rule: it would not hold them.
  if (role === 'admin') return 'everything';
  const own = db
    .prepare(
      `SELECT t.public_catalog AS rule FROM space_teams t JOIN space_team_members m ON m.team_id = t.id
       WHERE t.space_id = ? AND m.user_id = ? AND t.public_catalog IS NOT NULL`,
    )
    .pluck()
    .all(space.id, userId) as CatalogRule[];
  // Rights add up from one team to another, as they do for the extensions of the space.
  return own.length > 0 ? RULES[Math.max(...own.map((r) => RULES.indexOf(r)))]! : space.public_catalog;
}

export interface PublicCatalogContext {
  db: Db;
  /** The published packages of the public catalogs among these, by name, in a language. */
  packages(ids: number[], lang?: string): AcceptedPackage[];
  spaceOf(c: Context<Env>, slug: string): { space: SpaceRow; user: User; role: SpaceRole };
  managed(c: Context<Env>, slug: string, action: string): { space: SpaceRow; user: User };
  /** Role of someone in the space, who must be in it. */
  memberOf(space: SpaceRow, userId: number): SpaceRole;
  /** A team of the space, which must be one of its own. */
  teamOf(space: SpaceRow, teamId: number): { id: number; name: string };
  audit(
    c: Context<Env>,
    action: string,
    outcome: 'success',
    target: string,
    details: Record<string, unknown>,
  ): void;
}

/** The routes by which a space says what its people can install from the public catalog. */
export function mountPublicCatalog(
  app: OpenAPIHono<Env>,
  Slug: z.ZodString,
  { db, packages, spaceOf, managed, memberOf, teamOf, audit }: PublicCatalogContext,
): void {
  const acceptedIds = (space: SpaceRow): number[] =>
    db
      .prepare('SELECT package_id FROM space_accepted_packages WHERE space_id = ?')
      .pluck()
      .all(space.id) as number[];
  const teamsOf = (space: SpaceRow) =>
    db
      .prepare(
        'SELECT id, name, public_catalog AS rule FROM space_teams WHERE space_id = ? ORDER BY name, id',
      )
      .all(space.id) as Array<{ id: number; name: string; rule: CatalogRule | null }>;
  /** `asAdmin`: with what only the administrators of the space are told. */
  const dto = (
    space: SpaceRow,
    rule: CatalogRule,
    asAdmin: boolean,
    lang?: string,
  ): z.infer<typeof PublicCatalogSchema> => ({
    rule,
    space: asAdmin ? space.public_catalog : null,
    teams: asAdmin ? teamsOf(space) : null,
    accepted: asAdmin || rule === 'accepted' ? packages(acceptedIds(space), lang) : [],
  });
  const params = z.object({ slug: Slug });
  const query = z.object({
    lang: z.enum(['en', 'fr', 'es', 'zh', 'hi']).optional(),
  });

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/v1/spaces/{slug}/catalog',
      tags: ['Spaces'],
      summary: 'What you can install from the public catalog, by the rule of a private space',
      description:
        '`ahub` follows it for the people signed in to the space. `as` gives an administrator what someone else can install, to check it.',
      security,
      request: {
        params,
        query: query.extend({
          as: z.coerce
            .number()
            .int()
            .positive()
            .optional()
            .openapi({ description: 'A person of the space (its administrators only).' }),
        }),
      },
      responses: {
        200: json(PublicCatalogSchema, 'Rule and accepted packages'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
      },
    }),
    (c) => {
      const { slug } = c.req.valid('param');
      const { as, lang } = c.req.valid('query');
      const { space, user, role } = spaceOf(c, slug);
      if (as === undefined)
        return c.json(dto(space, catalogRule(db, space, role, user.id), role === 'admin', lang), 200);
      managed(c, slug, 'space.catalog.as');
      return c.json(dto(space, catalogRule(db, space, memberOf(space, as), as), false, lang), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/v1/spaces/{slug}/catalog',
      tags: ['Spaces'],
      summary: 'Chooses what the people of a private space can install from the public catalog',
      description:
        '`accept` and `remove` name packages of the public catalog by their number. A package is accepted for its next versions too, with what it brings by itself.',
      security,
      request: {
        params,
        query,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({
                rule: CatalogRuleSchema.optional(),
                teams: z
                  .array(z.object({ id: z.number().int().positive(), rule: CatalogRuleSchema.nullable() }))
                  .max(100)
                  .default([]),
                accept: z.array(z.number().int().positive()).max(500).default([]),
                remove: z.array(z.number().int().positive()).max(MAX_ACCEPTED).default([]),
              }),
            },
          },
        },
      },
      responses: {
        200: json(PublicCatalogSchema, 'Rule and accepted packages'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
        409: errors[409],
      },
    }),
    (c) => {
      const { slug } = c.req.valid('param');
      const { space, user } = managed(c, slug, 'space.catalog.update');
      const { rule, teams, accept, remove } = c.req.valid('json');
      for (const team of teams) teamOf(space, team.id);
      const wanted = [...new Set(accept)];
      const known = new Set(packages(wanted).map((p) => p.id));
      const unknown = wanted.find((id) => !known.has(id));
      // Not one of a private catalog either: its name would be told here.
      if (unknown !== undefined)
        throw new HttpError(404, 'PACKAGE_NOT_FOUND', `package ${unknown} is not in the public catalog`);
      const changed = db.transaction(() => {
        const now = new Date().toISOString();
        const take = db.prepare('DELETE FROM space_accepted_packages WHERE space_id = ? AND package_id = ?');
        const put = db.prepare(
          `INSERT OR IGNORE INTO space_accepted_packages (space_id, package_id, accepted_by, accepted_at)
           VALUES (?, ?, ?, ?)`,
        );
        const removed = remove.filter((id) => take.run(space.id, id).changes > 0);
        const accepted = wanted.filter((id) => put.run(space.id, id, user.id, now).changes > 0);
        if (acceptedIds(space).length > MAX_ACCEPTED)
          throw new HttpError(409, 'TOO_MANY_ACCEPTED', `a space accepts ${MAX_ACCEPTED} packages at most`);
        if (rule) db.prepare('UPDATE spaces SET public_catalog = ? WHERE id = ?').run(rule, space.id);
        const ofTeam = db.prepare(
          'UPDATE space_teams SET public_catalog = ? WHERE id = ? AND public_catalog IS NOT ?',
        );
        return {
          removed,
          accepted,
          teams: teams.filter((x) => ofTeam.run(x.rule, x.id, x.rule).changes > 0),
        };
      })();
      if (rule && rule !== space.public_catalog)
        audit(c, 'space.catalog.rule', 'success', space.slug, { rule, before: space.public_catalog });
      if (changed.teams.length > 0)
        audit(c, 'space.catalog.teams', 'success', space.slug, { teams: changed.teams });
      if (changed.accepted.length + changed.removed.length > 0)
        audit(c, 'space.catalog.packages', 'success', space.slug, {
          accepted: changed.accepted,
          removed: changed.removed,
        });
      const after = { ...space, public_catalog: rule ?? space.public_catalog };
      return c.json(dto(after, 'everything', true, c.req.valid('query').lang), 200);
    },
  );
}
