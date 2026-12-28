import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { issueToken, toUser } from '../auth.js';
import type { Db, UserRow } from '../db.js';
import type { AuditEvent, User } from '../extensions.js';
import { RateLimiter } from '../github.js';
import { HttpError } from '../http-error.js';
import { type Env, ErrorSchema, errors, json, security } from '../schemas.js';
import type { CompanyOptions } from './config.js';
import { DeviceSignIns, POLL_SECONDS } from './device.js';
import { OidcError } from './oidc.js';
import { letIn, shut } from './people.js';

export interface CompanyContext {
  db: Db;
  company: CompanyOptions | undefined;
  /** Public addresses of the web site and of this API. */
  webUrl: string | undefined;
  apiUrl: string | undefined;
  currentUser(c: Context<Env>): User;
  /** Counts an attempt to sign in; gives what forgets it after a success. */
  signInAttempt(c: Context<Env>): () => void;
  userSchema: z.ZodType<{ login: string | null; email: string }>;
  userDto(user: User): { login: string | null; email: string };
  record(event: Omit<AuditEvent, 'at'>): void;
}

/** Name that `ahub` gives itself: there is no other program to tell apart. */
export const DEVICE_CLIENT = 'ahub';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/** What someone who is not signed in can still ask a company server. */
export const openToStrangers = (path: string): boolean =>
  path === '/healthz' || path === '/api/v1/openapi.json' || path.startsWith('/api/v1/auth/');

/** What `/api/v1/auth/providers` says of a company server. */
export const companyProvider = (
  company: CompanyOptions,
  webUrl: string,
  apiUrl: string,
): {
  company: { name: string; legalUrl: string | null; privacyUrl: string | null };
  github: { clientId: string; authorizeUrl: string; deviceCodeUrl: string; accessTokenUrl: string };
} => ({
  company: {
    name: company.name,
    legalUrl: company.legalUrl ?? null,
    privacyUrl: company.privacyUrl ?? null,
  },
  // Where `ahub`, the app and the extensions look for the sign-in with a code, whatever its server is.
  github: {
    clientId: DEVICE_CLIENT,
    authorizeUrl: `${webUrl}/auth/company`,
    deviceCodeUrl: `${apiUrl}/api/v1/auth/device/code`,
    accessTokenUrl: `${apiUrl}/api/v1/auth/device/token`,
  },
});

/** Sign-in on the server of a company: by its directory on the site, then by a code for `ahub`. */
export function mountCompany(
  app: OpenAPIHono<Env>,
  { db, company, webUrl, apiUrl, currentUser, signInAttempt, userSchema, userDto, record }: CompanyContext,
): void {
  if (company && (!webUrl || !apiUrl))
    throw new Error('AGENTECA_WEB_URL and AGENTECA_PUBLIC_URL are required on the server of a company');
  const redirectUri = `${webUrl}/auth/company/callback`;
  const devices = new DeviceSignIns();
  const tries = new RateLimiter(20, 15 * 60 * 1000);

  const enabled = (): CompanyOptions => {
    if (!company)
      throw new HttpError(404, 'NOT_FOUND', 'sign-in with the directory of a company is not configured here');
    return company;
  };
  const viaDirectory = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      if (!(e instanceof OidcError)) throw e;
      // What they opened before, when they could come in, is closed too.
      if (e.personId !== undefined) shut(db, e.personId);
      record({ actor: null, action: 'auth.company', outcome: 'failure', details: { why: e.message } });
      const status = {
        DIRECTORY_UNAVAILABLE: 502,
        DIRECTORY_REFUSED: 401,
        ACCOUNT_NOT_ALLOWED: 403,
      } as const;
      throw new HttpError(status[e.code], e.code, e.message);
    }
  };
  const body = <T extends z.ZodTypeAny>(schema: T) => ({
    body: { required: true, content: { 'application/json': { schema } } },
  });
  const form = <T extends z.ZodTypeAny>(schema: T) => ({
    body: { required: true, content: { 'application/x-www-form-urlencoded': { schema } } },
  });
  const unavailable = json(ErrorSchema, 'Directory unavailable');
  /** 256 bits at least, as the site draws them. */
  const Random = z.string().regex(/^[\w-]{43,128}$/);
  const Session = z.object({ token: z.string(), expiresAt: z.string().nullable(), user: userSchema });

  // What follows a sign-in is for one person only, once.
  app.use('/api/v1/auth/*', async (c, next) => {
    await next();
    if (c.req.method === 'POST') c.header('cache-control', 'no-store');
  });

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/company/start',
      tags: ['Accounts'],
      summary: 'Page of the directory of the company where a person signs in',
      description:
        'On the server of a company. The site keeps `state`, `nonce` and the verifier in the browser of the person, and compares `state` when they come back.',
      request: body(
        z.object({
          state: Random,
          nonce: Random,
          challenge: Random,
          another: z.boolean().optional().openapi({
            description: 'Ask the person who they are, even if an account is already open in the directory',
          }),
        }),
      ),
      responses: {
        200: json(z.object({ url: z.string() }), 'Where to send the browser'),
        400: errors[400],
        404: errors[404],
        502: unavailable,
      },
    }),
    async (c) => {
      const { directory } = enabled();
      const asked = c.req.valid('json');
      const url = await viaDirectory(() => directory.authorizeUrl({ ...asked, redirectUri }));
      return c.json({ url }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/company',
      tags: ['Accounts'],
      summary: 'Opens a session with the directory of the company',
      description:
        'Takes the code that the directory gave to the browser. The account is created at the first sign-in; its groups, and whether it administers the space of the company, are read again at each one.',
      request: body(z.object({ code: z.string().min(1).max(4096), verifier: Random, nonce: Random })),
      responses: {
        200: json(Session, 'Session opened'),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
        429: errors[429],
        502: unavailable,
      },
    }),
    async (c) => {
      const { directory, days } = enabled();
      const signedIn = signInAttempt(c);
      const person = await viaDirectory(() => directory.signIn({ ...c.req.valid('json'), redirectUri }));
      const user = letIn(db, person, days);
      signedIn();
      const t = issueToken(db, user.id, 'session', 'company');
      record({
        actor: user.email,
        action: 'auth.company',
        outcome: 'success',
        details: {
          admin: person.admin,
          groups: person.groups.length,
          // The directory did not write them all: the person can miss some of their teams.
          ...(person.groupsCut ? { groupsCut: true } : {}),
        },
      });
      return c.json({ token: t.token, expiresAt: t.expiresAt, user: userDto(user) }, 200);
    },
  );

  // --- Sign-in with a code -------------------------------------------------------

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/device/code',
      tags: ['Accounts'],
      summary: 'Begins the sign-in of the command line with a code',
      description:
        'On the server of a company. `ahub` shows `user_code`, which the person enters on the page `verification_uri` of the site (OAuth device flow, RFC 8628).',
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
      const begun = devices.begin();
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
      if (!devices.answer(code, agree ? user.id : null))
        throw new HttpError(404, 'CODE_INVALID', 'this code is unknown, has expired or was already used');
      tries.forget(`user:${user.id}`);
      record({ actor: user.email, action: 'auth.device', outcome: agree ? 'success' : 'denied' });
      return c.json({ ok: true as const }, 200);
    },
  );

  // `ahub` ends every sign-in with a code there, whatever gave the access token.
  if (company)
    app.post('/api/v1/auth/github/token', async (c) => {
      const signedIn = signInAttempt(c);
      const sent = (await c.req.json().catch(() => null)) as { accessToken?: unknown } | null;
      const userId = typeof sent?.accessToken === 'string' ? devices.redeem(sent.accessToken) : undefined;
      const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId ?? null) as UserRow | undefined;
      if (!row) throw new HttpError(401, 'SIGN_IN_INVALID', 'this sign-in has expired: start again');
      signedIn();
      const user = toUser(row);
      const t = issueToken(db, user.id, 'api', 'ahub');
      record({ actor: user.email, action: 'auth.company.cli', outcome: 'success' });
      // Nobody has a GitHub login here: `ahub` shows the address instead.
      const shown = { ...userDto(user), login: user.email };
      return c.json({ token: t.token, expiresAt: row.directory_until, user: shown }, 200);
    });
}
