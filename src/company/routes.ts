import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { issueToken } from '../auth.js';
import type { Db } from '../db.js';
import type { AuditEvent, User } from '../extensions.js';
import { HttpError } from '../http-error.js';
import { type Env, ErrorSchema, errors, json, Random } from '../schemas.js';
import type { CompanyOptions } from './config.js';
import type { DeviceSignIns } from './device.js';
import { DEVICE_CLIENT, devicePlaces, signInComputer } from './device-routes.js';
import { OidcError, statusOf } from './oidc.js';
import { letIn, shut } from './people.js';

export interface CompanyContext {
  db: Db;
  company: CompanyOptions | undefined;
  devices: DeviceSignIns;
  /** Public addresses of the web site and of this API. */
  webUrl: string | undefined;
  apiUrl: string | undefined;
  /** Counts an attempt to sign in; gives what forgets it after a success. */
  signInAttempt(c: Context<Env>): () => void;
  userSchema: z.ZodType<{ login: string | null; email: string }>;
  userDto(user: User): { login: string | null; email: string };
  record(event: Omit<AuditEvent, 'at'>): void;
}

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
    ...devicePlaces(apiUrl),
  },
});

/** Sign-in on the server of a company: by its directory on the site, then by a code for `ahub`. */
export function mountCompany(
  app: OpenAPIHono<Env>,
  { db, company, devices, webUrl, apiUrl, signInAttempt, userSchema, userDto, record }: CompanyContext,
): void {
  if (company && (!webUrl || !apiUrl))
    throw new Error('AGENTECA_WEB_URL and AGENTECA_PUBLIC_URL are required on the server of a company');
  const redirectUri = `${webUrl}/auth/company/callback`;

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
      throw new HttpError(statusOf(e), e.code, e.message);
    }
  };
  const body = <T extends z.ZodTypeAny>(schema: T) => ({
    body: { required: true, content: { 'application/json': { schema } } },
  });
  const unavailable = json(ErrorSchema, 'Directory unavailable');
  const Session = z.object({ token: z.string(), expiresAt: z.string().nullable(), user: userSchema });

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

  // `ahub` ends every sign-in with a code there, whatever gave the access token.
  if (company)
    app.post('/api/v1/auth/github/token', async (c) => {
      const signedIn = signInAttempt(c);
      const sent = (await c.req.json().catch(() => null)) as { accessToken?: unknown } | null;
      const { token, expiresAt, user } = signInComputer(db, devices, sent?.accessToken);
      signedIn();
      record({ actor: user.email, action: 'auth.company.cli', outcome: 'success' });
      // Nobody has a GitHub login here: `ahub` shows the address instead.
      return c.json({ token, expiresAt, user: { ...userDto(user), login: user.email } }, 200);
    });
}
