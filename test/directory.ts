import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';

export interface DirectoryAccount {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  groups?: unknown;
  [claim: string]: unknown;
}

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');

/** The directory of a company, in memory: an OpenID provider that does all that this server asks for. */
export class FakeDirectory {
  readonly issuer: string;
  readonly clientId = 'agenteca';
  readonly clientSecret = 's3cret/with+signs';
  /** Changes what it answers, to play a directory that lies or that is broken. */
  tamper: {
    claims?: (c: Record<string, unknown>) => Record<string, unknown>;
    token?: (t: string) => string;
    discovery?: Record<string, unknown>;
    userinfo?: Record<string, unknown>;
  } = {};
  down = false;
  /** Whom its keys sign for, as Microsoft says it on each. */
  keyIssuer?: string;
  calls: string[] = [];
  private keys: Array<{ kid: string; privateKey: KeyObject; publicKey: KeyObject; alg: string }> = [];
  private readonly codes = new Map<
    string,
    { account: DirectoryAccount; nonce: string; challenge: string; redirect: string }
  >();

  constructor(issuer = 'https://login.acme.test/realms/acme') {
    this.issuer = issuer;
    this.newKey();
  }

  newKey(alg: 'RS256' | 'PS256' | 'ES256' = 'RS256'): void {
    const pair =
      alg === 'ES256'
        ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
        : generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.keys = [{ kid: randomBytes(4).toString('hex'), alg, ...pair }];
  }

  /** The person signs in on the page of the directory: gives what it sends back to the browser. */
  agree(address: string, account: DirectoryAccount): { code: string; state: string } {
    const q = new URL(address).searchParams;
    if (q.get('client_id') !== this.clientId || q.get('response_type') !== 'code')
      throw new Error('unknown client');
    const code = randomBytes(16).toString('hex');
    this.codes.set(code, {
      account,
      nonce: q.get('nonce')!,
      challenge: q.get('code_challenge')!,
      redirect: q.get('redirect_uri')!,
    });
    return { code, state: q.get('state')! };
  }

  signed(claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
    const key = this.keys[0]!;
    const head = { alg: key.alg, kid: key.kid, typ: 'JWT', ...header };
    const data = `${b64(head)}.${b64(claims)}`;
    const options =
      key.alg === 'ES256'
        ? { key: key.privateKey, dsaEncoding: 'ieee-p1363' as const }
        : key.alg === 'PS256'
          ? { key: key.privateKey, padding: 6, saltLength: 32 }
          : key.privateKey;
    return `${data}.${sign('sha256', Buffer.from(data), options).toString('base64url')}`;
  }

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    this.calls.push(url.pathname.slice(new URL(this.issuer).pathname.length));
    if (this.down) throw new Error('connect ECONNREFUSED');
    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const headers = new Headers(init.headers);
    switch (url.href.slice(this.issuer.length)) {
      case '/.well-known/openid-configuration':
        return json({
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize?tenant=acme`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/keys`,
          userinfo_endpoint: `${this.issuer}/userinfo`,
          ...this.tamper.discovery,
        });
      case '/keys':
        return json({
          keys: this.keys.map((k) => ({
            ...k.publicKey.export({ format: 'jwk' }),
            kid: k.kid,
            use: 'sig',
            ...(this.keyIssuer ? { issuer: this.keyIssuer } : {}),
          })),
        });
      case '/token': {
        const form = init.body as URLSearchParams;
        const [id, secret] = Buffer.from((headers.get('authorization') ?? '').slice(6), 'base64')
          .toString()
          .split(':')
          .map(decodeURIComponent);
        const code = this.codes.get(form.get('code') ?? '');
        this.codes.delete(form.get('code') ?? '');
        const challenge = createHash('sha256').update(form.get('code_verifier')!).digest('base64url');
        if (id !== this.clientId || secret !== this.clientSecret)
          return json({ error: 'invalid_client' }, 401);
        if (!code || code.challenge !== challenge || code.redirect !== form.get('redirect_uri'))
          return json({ error: 'invalid_grant' }, 400);
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: this.issuer,
          aud: this.clientId,
          iat: now,
          exp: now + 300,
          nonce: code.nonce,
          ...code.account,
        };
        const token = this.signed(this.tamper.claims?.(claims) ?? claims);
        return json({ id_token: this.tamper.token?.(token) ?? token, access_token: 'for-userinfo' });
      }
      case '/userinfo':
        return headers.get('authorization') === 'Bearer for-userinfo'
          ? json(this.tamper.userinfo ?? {})
          : json({}, 401);
    }
    return json({}, 404);
  }) as typeof fetch;
}
