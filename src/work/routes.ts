import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { issueToken } from '../auth.js';
import { OidcError, statusOf } from '../company/oidc.js';
import { shut } from '../company/people.js';
import type { Db } from '../db.js';
import type { AuditEvent, User } from '../extensions.js';
import { HttpError } from '../http-error.js';
import { type Env, ErrorSchema, errors, json, Random } from '../schemas.js';
import type { WorkOptions } from './config.js';
import { WORK_PROVIDERS, type WorkDirectory, type WorkProvider } from './directories.js';
import { welcome } from './people.js';

export interface WorkContext {
  db: Db;
  work: WorkOptions | undefined;
  webUrl: string | undefined;
  signInAttempt(c: Context<Env>): () => void;
  userSchema: z.ZodType<{ login: string | null; email: string }>;
  userDto(user: User): { login: string | null; email: string };
  record(event: Omit<AuditEvent, 'at'>): void;
}

const Provider = z.object({
  provider: z.enum(WORK_PROVIDERS).openapi({ param: { name: 'provider', in: 'path' } }),
});

/** Sign-in with the account that a company gives its people at Google or at Microsoft. */
export function mountWork(
  app: OpenAPIHono<Env>,
  { db, work, webUrl, signInAttempt, userSchema, userDto, record }: WorkContext,
): void {
  if (work && !webUrl) throw new Error('AGENTECA_WEB_URL is required to sign in with Google or Microsoft');
  // Each provider has its own: an answer of one is never taken for an answer of the other.
  const redirectUri = (provider: WorkProvider): string => `${webUrl}/auth/${provider}/callback`;
  const directory = (provider: WorkProvider): WorkDirectory => {
    const found = work?.directories[provider];
    if (!found)
      throw new HttpError(404, 'NOT_FOUND', `sign-in with ${provider} is not configured on this server`);
    return found;
  };
  const via = async <T>(provider: WorkProvider, asked: () => Promise<T>): Promise<T> => {
    try {
      return await asked();
    } catch (e) {
      if (!(e instanceof OidcError)) throw e;
      // The company no longer manages this account: what it opened before is closed.
      if (e.personId !== undefined) shut(db, e.personId);
      record({ actor: null, action: `auth.${provider}`, outcome: 'failure', details: { why: e.message } });
      throw new HttpError(statusOf(e), e.code, e.message);
    }
  };
  const body = <T extends z.ZodTypeAny>(schema: T) => ({
    body: { required: true, content: { 'application/json': { schema } } },
  });
  const unavailable = json(ErrorSchema, 'Google or Microsoft does not answer');

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/work/{provider}/start',
      tags: ['Accounts'],
      summary: 'Page of Google or Microsoft where a person signs in with their work account',
      description:
        'The site keeps `state`, `nonce` and the verifier in the browser of the person, and compares `state` when they come back.',
      request: { params: Provider, ...body(z.object({ state: Random, nonce: Random, challenge: Random })) },
      responses: {
        200: json(z.object({ url: z.string() }), 'Where to send the browser'),
        400: errors[400],
        404: errors[404],
        502: unavailable,
      },
    }),
    async (c) => {
      const { provider } = c.req.valid('param');
      const asked = c.req.valid('json');
      const url = await via(provider, () =>
        directory(provider).authorizeUrl({ ...asked, redirectUri: redirectUri(provider) }),
      );
      return c.json({ url }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/v1/auth/work/{provider}',
      tags: ['Accounts'],
      summary: 'Opens a session with a work account of Google or Microsoft',
      description:
        'Takes the code that Google or Microsoft gave to the browser. The account is created at the first sign-in; it serves in the private spaces, and has no public side. An account that no company manages is refused (`WORK_ACCOUNT_REQUIRED`).',
      request: {
        params: Provider,
        ...body(z.object({ code: z.string().min(1).max(4096), verifier: Random, nonce: Random })),
      },
      responses: {
        200: json(
          z.object({ token: z.string(), expiresAt: z.string().nullable(), user: userSchema }),
          'Session opened',
        ),
        400: errors[400],
        401: errors[401],
        403: errors[403],
        404: errors[404],
        429: errors[429],
        502: unavailable,
      },
    }),
    async (c) => {
      const { provider } = c.req.valid('param');
      const at = directory(provider);
      const signedIn = signInAttempt(c);
      const person = await via(provider, () =>
        at.signIn({ ...c.req.valid('json'), redirectUri: redirectUri(provider) }),
      );
      const user = welcome(db, person, work!.days);
      signedIn();
      const t = issueToken(db, user.id, 'session', provider);
      record({
        actor: user.email,
        action: `auth.${provider}`,
        outcome: 'success',
        details: { company: person.company },
      });
      return c.json({ token: t.token, expiresAt: t.expiresAt, user: userDto(user) }, 200);
    },
  );
}
