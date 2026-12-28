import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { issueToken, toUser } from '../auth.js';
import type { Db, UserRow } from '../db.js';
import type { AuditEvent, User } from '../extensions.js';
import { RateLimiter } from '../github.js';
import { HttpError } from '../http-error.js';
import { type Env, errors, json, security } from '../schemas.js';
import { type DeviceSignIns, POLL_SECONDS } from './device.js';

export interface DeviceContext {
  db: Db;
  devices: DeviceSignIns;
  /** Whether this server signs computers in itself, instead of sending them to GitHub. */
  on: boolean;
  webUrl: string | undefined;
  currentUser(c: Context<Env>): User;
  /** Whom to count the codes asked for by: nothing for the programs of the server itself. */
  caller(c: Context<Env>): string | undefined;
  record(event: Omit<AuditEvent, 'at'>): void;
}

/** Name that `ahub` gives itself: there is no other program to tell apart. */
export const DEVICE_CLIENT = 'ahub';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

export const devicePlaces = (apiUrl: string): { deviceCodeUrl: string; accessTokenUrl: string } => ({
  deviceCodeUrl: `${apiUrl}/api/v1/auth/device/code`,
  accessTokenUrl: `${apiUrl}/api/v1/auth/device/token`,
});

/** The API token of the computer of the person who entered the code, for what `ahub` was given. */
export function signInComputer(
  db: Db,
  devices: DeviceSignIns,
  accessToken: unknown,
): { token: string; expiresAt: string | null; user: User } {
  const person = typeof accessToken === 'string' ? devices.redeem(accessToken) : undefined;
  const row =
    person &&
    (db.prepare('SELECT * FROM users WHERE id = ? AND created_at = ?').get(person.id, person.createdAt) as
      UserRow | undefined);
  if (!row) throw new HttpError(401, 'SIGN_IN_INVALID', 'this sign-in has expired: start again');
  const { token } = issueToken(db, row.id, 'api', 'ahub');
  return { token, expiresAt: row.directory_until, user: toUser(row) };
}

/** Sign-in with a code that the person enters on the site, where they are signed in (RFC 8628). */
export function mountDevices(
  app: OpenAPIHono<Env>,
  { db, devices, on, webUrl, currentUser, caller, record }: DeviceContext,
): void {
  const tries = new RateLimiter(20, 15 * 60 * 1000);
  // One address alone must not take all the places where the others wait.
  const asked = new RateLimiter(20, 15 * 60 * 1000);
  const enabled = (): void => {
    if (!on) throw new HttpError(404, 'NOT_FOUND', 'computers do not sign in with a code of this server');
  };
  const body = <T extends z.ZodTypeAny>(schema: T) => ({
    body: { required: true, content: { 'application/json': { schema } } },
  });
  const form = <T extends z.ZodTypeAny>(schema: T) => ({
    body: { required: true, content: { 'application/x-www-form-urlencoded': { schema } } },
  });

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/device/code',
      tags: ['Accounts'],
      summary: 'Begins the sign-in of the command line with a code',
      description:
        '`ahub` shows `user_code`, which the person enters on the page `verification_uri` of the site (OAuth device flow, RFC 8628).',
      request: form(z.object({ client_id: z.string().max(100).optional() })),
      responses: {
        200: json(
          z.object({
            device_code: z.string(),
            user_code: z.string(),
            verification_uri: z.string(),
            expires_in: z.number().int(),
            interval: z.number().int(),
          }),
          'Code',
        ),
        404: errors[404],
        429: errors[429],
      },
    }),
    (c) => {
      enabled();
      const from = caller(c);
      const begun = from && !asked.take(from) ? undefined : devices.begin();
      if (!begun) throw new HttpError(429, 'RATE_LIMITED', 'too many sign-ins are waiting; try again soon');
      return c.json(
        {
          device_code: begun.deviceCode,
          user_code: begun.userCode,
          verification_uri: `${webUrl}/activate`,
          expires_in: begun.expiresIn,
          interval: POLL_SECONDS,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/device/token',
      tags: ['Accounts'],
      summary: 'Whether the person has entered the code',
      description:
        'The access token is given once, and only serves to sign in with `POST /api/v1/auth/github/token`.',
      request: form(z.object({ device_code: z.string().max(200), grant_type: z.string().max(200) })),
      responses: {
        200: json(z.object({ access_token: z.string(), token_type: z.string() }), 'Agreement given'),
        400: json(
          z.object({
            error: z.enum([
              'authorization_pending',
              'access_denied',
              'expired_token',
              'unsupported_grant_type',
            ]),
          }),
          'Not yet, or refused',
        ),
        404: errors[404],
      },
    }),
    (c) => {
      enabled();
      const { device_code, grant_type } = c.req.valid('form');
      if (grant_type !== DEVICE_GRANT) return c.json({ error: 'unsupported_grant_type' as const }, 400);
      const answer = devices.poll(device_code);
      if (typeof answer === 'object')
        return c.json({ access_token: answer.accessToken, token_type: 'bearer' }, 200);
      const said = { pending: 'authorization_pending', denied: 'access_denied', expired: 'expired_token' };
      return c.json({ error: said[answer] as 'authorization_pending' }, 400);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/device/answer',
      tags: ['Accounts'],
      summary: 'Signs `ahub` in with your account, or refuses',
      description: 'With the code that it shows. From a signed-in session only, never with an API token.',
      security,
      request: body(z.object({ code: z.string().min(1).max(20), agree: z.boolean() })),
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'Answer given'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
        429: errors[429],
      },
    }),
    (c) => {
      enabled();
      const user = currentUser(c);
      const token = db.prepare('SELECT kind FROM tokens WHERE token_hash = ?').get(c.get('tokenHash')) as
        { kind: string } | undefined;
      if (token?.kind !== 'session')
        throw new HttpError(403, 'SESSION_REQUIRED', 'sign in on the site to answer: an API token cannot');
      if (!tries.take(`user:${user.id}`))
        throw new HttpError(429, 'RATE_LIMITED', 'too many codes tried; try again in 15 minutes');
      const { code, agree } = c.req.valid('json');
      const createdAt = db
        .prepare('SELECT created_at FROM users WHERE id = ?')
        .pluck()
        .get(user.id) as string;
      if (!devices.answer(code, agree ? { id: user.id, createdAt } : null))
        throw new HttpError(404, 'CODE_INVALID', 'this code is unknown, has expired or was already used');
      tries.forget(`user:${user.id}`);
      record({ actor: user.email, action: 'auth.device', outcome: agree ? 'success' : 'denied' });
      return c.json({ ok: true as const }, 200);
    },
  );
}
