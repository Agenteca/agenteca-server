import { createPublicKey, type JsonWebKey, type KeyObject, constants, verify } from 'node:crypto';

/** An application registered in a directory that signs people in with OpenID Connect. */
export interface OidcApplication {
  /** Address of the directory, exactly as it writes it itself. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes?: string;
  /** Injected in tests. */
  fetch?: typeof fetch;
}

/**
 * Sign-in with the directory of a company, through OpenID Connect: Microsoft Entra ID, Okta, Keycloak,
 * Google Workspace and the like. The directory alone says who the person is and which groups they are
 * in; nothing of what it gives is kept but that.
 */
export interface OidcOptions extends OidcApplication {
  /** Claim that lists the groups of a person. */
  groupsClaim?: string;
  /** Domains of the addresses that can sign in; required for a directory open to everyone (Google). */
  domains?: string[];
  /** Only the people of this group come in, with the administrators. Without it, all whom the directory lets in. */
  memberGroup?: string;
  /** People of this group administer the space of the company. */
  adminGroup?: string;
  /** So do these addresses, when the directory says that it has checked them. */
  adminEmails?: string[];
}

/** Someone, as the directory of the company describes them. */
export interface DirectoryPerson {
  /**
   * The address of the directory, then their number in it, which never changes and is never given to
   * someone else. The same number in another directory is another person.
   */
  id: string;
  /** To show, never to recognise someone: it can change hands. */
  email: string | null;
  name: string | null;
  groups: string[];
  /** The directory has more groups for this person than what it writes in an identity. */
  groupsCut: boolean;
  admin: boolean;
}

export class OidcError extends Error {
  constructor(
    readonly code:
      'DIRECTORY_UNAVAILABLE' | 'DIRECTORY_REFUSED' | 'ACCOUNT_NOT_ALLOWED' | 'WORK_ACCOUNT_REQUIRED',
    message: string,
    /** Whom the directory has recognised, and who cannot come in all the same. */
    readonly personId?: string,
  ) {
    super(message);
  }
}

/** How a request is answered when the sign-in failed. */
export const statusOf = (e: OidcError): 401 | 403 | 502 =>
  e.code === 'DIRECTORY_UNAVAILABLE' ? 502 : e.code === 'DIRECTORY_REFUSED' ? 401 : 403;

/** What the browser of the person brings back from the page of the directory, and what it was asked with. */
export interface SignInAnswer {
  code: string;
  redirectUri: string;
  verifier: string;
  nonce: string;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
}
export type Claims = Record<string, unknown>;
type PublishedKey = JsonWebKey & { issuer?: unknown };

/** How long the addresses and the keys of the directory are kept. */
const KEPT_MS = 60 * 60 * 1000;
/** An unknown key makes them be read again, but not at each try of a stranger. */
const AGAIN_MS = 60 * 1000;
/** Clocks are never quite the same. */
const LEEWAY_S = 60;
const MAX_GROUPS = 1000;
export const MAX_LENGTH = 200;
/** Directories where anyone can open an account. */
const OPEN_TO_ALL = ['https://accounts.google.com'];

const HASHES: Record<string, string> = { 256: 'sha256', 384: 'sha384', 512: 'sha512' };
const CURVES: Record<string, string> = { ES256: 'P-256', ES384: 'P-384', ES512: 'P-521' };

/** A claim that is a word or a sentence; null for anything else. */
export const text = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

/** The addresses of a directory carry the secret of this server and the sign-ins: never in clear. */
function isSafe(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname } = new URL(address);
  // The computer itself, to try the server.
  const here = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  return protocol === 'https:' || (here && protocol === 'http:');
}

/** What every sign-in with OpenID Connect does: authorization code flow, with PKCE. */
export class OidcSignIn<T extends OidcApplication = OidcApplication> {
  private readonly fetch: typeof fetch;
  protected readonly issuer: string;
  private discovery?: { value: Discovery; at: number };
  private keys?: { value: PublishedKey[]; at: number };

  constructor(readonly options: T) {
    this.fetch = options.fetch ?? fetch;
    this.issuer = options.issuer;
    if (!isSafe(this.issuer)) throw new Error('AGENTECA_OIDC_ISSUER must be an https address');
  }

  private get scopes(): string {
    return this.options.scopes ?? 'openid profile email';
  }

  /** What is added to the address of its page; `another`: the person wants another account. */
  protected pageOptions(another: boolean): Record<string, string> {
    return another ? { prompt: 'login' } : {};
  }

  /** The address that the directory gives itself in its description. */
  protected get describedAs(): string {
    return this.issuer;
  }

  /** The address that an identity must be signed under. */
  protected issuerOf(_claims: Claims): string | undefined {
    return this.issuer;
  }

  /** Whether the directory lets this key sign that identity. */
  protected signsFor(_key: PublishedKey, _claims: Claims): boolean {
    return true;
  }

  /** The page of the directory where the person signs in. */
  async authorizeUrl(given: {
    redirectUri: string;
    state: string;
    nonce: string;
    /** SHA-256 of the verifier that `signIn` will be given. */
    challenge: string;
    /** Let the person say who they are again, instead of going on with the account already open there. */
    another?: boolean | undefined;
  }): Promise<string> {
    const url = new URL((await this.discover()).authorization_endpoint);
    for (const [name, value] of Object.entries({
      response_type: 'code',
      client_id: this.options.clientId,
      redirect_uri: given.redirectUri,
      scope: this.scopes,
      state: given.state,
      nonce: given.nonce,
      code_challenge: given.challenge,
      code_challenge_method: 'S256',
      ...this.pageOptions(given.another ?? false),
    }))
      url.searchParams.set(name, value);
    return url.href;
  }

  /** The identity that the directory signed, from the code that it gave to the browser of the person. */
  protected async identify(given: SignInAnswer): Promise<{ claims: Claims; accessToken: string | null }> {
    const d = await this.discover();
    const { clientId, clientSecret } = this.options;
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: given.code,
      redirect_uri: given.redirectUri,
      code_verifier: given.verifier,
    });
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    };
    // As the directory asks for it; `client_secret_basic` is what it takes when it does not say.
    const methods = d.token_endpoint_auth_methods_supported;
    if (!methods || methods.includes('client_secret_basic')) {
      const encode = (s: string): string => new URLSearchParams({ s }).toString().slice(2);
      headers.authorization = `Basic ${Buffer.from(`${encode(clientId)}:${encode(clientSecret)}`).toString('base64')}`;
    } else {
      form.set('client_id', clientId);
      form.set('client_secret', clientSecret);
    }
    const { status, body } = await this.json(d.token_endpoint, { method: 'POST', headers, body: form });
    if (status !== 200 || typeof body.id_token !== 'string')
      throw new OidcError(
        'DIRECTORY_REFUSED',
        `the directory refused the sign-in (${text(body.error) ?? status})`,
      );
    return { claims: await this.verify(body.id_token, given.nonce), accessToken: text(body.access_token) };
  }

  /** What the directory says besides of the person that it has just recognised. */
  protected async more(accessToken: string, subject: string): Promise<Claims> {
    const { userinfo_endpoint: address } = await this.discover();
    if (!address) return {};
    const { status, body } = await this.json(address, {
      headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` },
    });
    // What is said of someone else is never mixed with this person.
    return status === 200 && body.sub === subject ? body : {};
  }

  /** The claims of an identity token that this directory signed, for this server and this sign-in. */
  private async verify(token: string, nonce: string): Promise<Claims> {
    const refuse = (why: string): never => {
      throw new OidcError('DIRECTORY_REFUSED', `the identity given by the directory is not valid: ${why}`);
    };
    const parts = token.split('.');
    if (parts.length !== 3) return refuse('not a signed token');
    const read = (part: string): Claims => {
      try {
        const v: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v as Claims;
      } catch {
        // Said below.
      }
      return refuse('unreadable');
    };
    const header = read(parts[0]!);
    const claims = read(parts[1]!);
    if (header.crit !== undefined) refuse('unknown extension');
    const alg = String(header.alg);
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2]!, 'base64url');
    const key = await this.key(alg, text(header.kid) ?? undefined, claims);
    if (!key || !isSigned(alg, signed, key, signature)) refuse('signature');
    const issuer = this.issuerOf(claims);
    if (issuer === undefined || claims.iss !== issuer) refuse('issuer');
    const { clientId } = this.options;
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience.includes(clientId)) refuse('audience');
    if ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== clientId) refuse('audience');
    const now = Date.now() / 1000;
    if (typeof claims.exp !== 'number' || claims.exp < now - LEEWAY_S) refuse('expired');
    if (typeof claims.nbf === 'number' && claims.nbf > now + LEEWAY_S) refuse('not valid yet');
    if (claims.nonce !== nonce) refuse('another sign-in');
    if (typeof claims.sub !== 'string' || claims.sub === '' || claims.sub.length > 255) refuse('nobody');
    return claims;
  }

  private async key(alg: string, kid: string | undefined, claims: Claims): Promise<KeyObject | undefined> {
    const type = /^[RP]S(256|384|512)$/.test(alg) ? 'RSA' : alg in CURVES ? 'EC' : undefined;
    // Neither `none` nor a shared secret: anyone could sign with them.
    if (!type) return undefined;
    const fits = (k: PublishedKey): boolean =>
      k.kty === type &&
      (kid === undefined || k.kid === kid) &&
      (k.use === undefined || k.use === 'sig') &&
      (k.alg === undefined || k.alg === alg) &&
      (type === 'RSA' || k.crv === CURVES[alg]) &&
      this.signsFor(k, claims);
    let found = (await this.readKeys(KEPT_MS)).filter(fits);
    // The directory changes its keys from time to time.
    if (found.length === 0) found = (await this.readKeys(AGAIN_MS)).filter(fits);
    // Without a name, only one key can be meant.
    if (found.length !== 1) return undefined;
    try {
      const key = createPublicKey({ key: found[0]!, format: 'jwk' });
      return type === 'RSA' && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ? undefined : key;
    } catch {
      return undefined;
    }
  }

  private async readKeys(keptMs: number): Promise<PublishedKey[]> {
    if (this.keys && Date.now() - this.keys.at < keptMs) return this.keys.value;
    const { status, body } = await this.json((await this.discover()).jwks_uri);
    if (status !== 200 || !Array.isArray(body.keys))
      throw new OidcError('DIRECTORY_UNAVAILABLE', `the keys of the directory cannot be read (${status})`);
    const value = body.keys as PublishedKey[];
    this.keys = { value, at: Date.now() };
    return value;
  }

  private async discover(): Promise<Discovery> {
    if (this.discovery && Date.now() - this.discovery.at < KEPT_MS) return this.discovery.value;
    const { status, body } = await this.json(
      `${this.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`,
    );
    const d = body as Partial<Discovery>;
    if (status !== 200 || !d.authorization_endpoint || !d.token_endpoint || !d.jwks_uri)
      throw new OidcError('DIRECTORY_UNAVAILABLE', `the directory does not describe itself (${status})`);
    if (d.issuer !== this.describedAs)
      throw new OidcError(
        'DIRECTORY_UNAVAILABLE',
        `the directory calls itself ${String(d.issuer)}: write AGENTECA_OIDC_ISSUER the same way`,
      );
    for (const address of [d.authorization_endpoint, d.token_endpoint, d.jwks_uri, d.userinfo_endpoint])
      if (address !== undefined && !isSafe(address))
        throw new OidcError(
          'DIRECTORY_UNAVAILABLE',
          `the directory gives an address without https: ${address}`,
        );
    this.discovery = { value: d as Discovery, at: Date.now() };
    return this.discovery.value;
  }

  private async json(url: string, init: RequestInit = {}): Promise<{ status: number; body: Claims }> {
    try {
      const res = await this.fetch(url, {
        ...init,
        // It would take the secret elsewhere.
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      const body: unknown = await res.json().catch(() => undefined);
      return {
        status: res.status,
        body: body !== null && typeof body === 'object' ? (body as Claims) : {},
      };
    } catch (e) {
      const cause = (e as Error & { cause?: Error }).cause?.message;
      throw new OidcError(
        'DIRECTORY_UNAVAILABLE',
        `${new URL(url).host} does not answer: ${cause ?? (e as Error).message}`,
      );
    }
  }
}

/** The directory of the company that installed this server. */
export class OidcClient extends OidcSignIn<OidcOptions> {
  constructor(options: OidcOptions) {
    super(options);
    if (this.openToAll && !options.domains?.length)
      throw new Error(
        'AGENTECA_OIDC_DOMAINS is required with this directory: anyone could sign in otherwise',
      );
    if (!options.adminGroup && !options.adminEmails?.length)
      throw new Error('name the administrators with AGENTECA_OIDC_ADMIN_GROUP or AGENTECA_OIDC_ADMINS');
  }

  /** Who the person is, from the code that the directory gave to their browser. */
  async signIn(given: SignInAnswer): Promise<DirectoryPerson> {
    const { claims, accessToken } = await this.identify(given);
    const subject = claims.sub as string;
    // Some directories give the address or the groups only when they are asked for them apart.
    const groupsClaim = this.options.groupsClaim ?? 'groups';
    let all: Claims = claims;
    if (accessToken && (claims[groupsClaim] === undefined || claims.email === undefined)) {
      all = { ...(await this.more(accessToken, subject)), ...claims };
      // Whether an address was checked goes with that address.
      if (claims.email !== undefined) all.email_verified = claims.email_verified;
    }
    return this.person(subject, all, groupsClaim);
  }

  // Google has a word of its own for it.
  protected override pageOptions(another: boolean): Record<string, string> {
    return another && this.openToAll ? { prompt: 'select_account' } : super.pageOptions(another);
  }

  private get openToAll(): boolean {
    return OPEN_TO_ALL.includes(this.issuer.replace(/\/+$/, ''));
  }

  private person(subject: string, claims: Claims, groupsClaim: string): DirectoryPerson {
    const { domains, memberGroup, adminGroup, adminEmails } = this.options;
    const id = `${this.issuer} ${subject}`;
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    // An address that the directory has not checked is what the person wrote: it opens nothing.
    const checked = verified ? text(claims.email) : null;
    if (domains?.length) {
      // `hd`: the company of a Google account, which its address alone does not prove.
      const domain = this.openToAll ? text(claims.hd) : (checked?.split('@').at(-1) ?? null);
      if (!domain || !domains.some((d) => d.toLowerCase() === domain.toLowerCase()))
        throw new OidcError('ACCOUNT_NOT_ALLOWED', 'this account is not one of the company', id);
    }
    const listed = claims[groupsClaim];
    const groups = (Array.isArray(listed) ? listed : [listed])
      .map(text)
      .filter((g): g is string => g !== null && g.length <= MAX_LENGTH)
      .slice(0, MAX_GROUPS);
    const username = text(claims.preferred_username);
    const elsewhere = claims._claim_names;
    const groupsCut =
      typeof elsewhere === 'object' && elsewhere !== null && Object.hasOwn(elsewhere, groupsClaim);
    const admin =
      (adminGroup !== undefined && groups.includes(adminGroup)) ||
      (checked !== null && (adminEmails ?? []).some((a) => a.toLowerCase() === checked.toLowerCase()));
    if (memberGroup !== undefined && !admin && !groups.includes(memberGroup))
      throw new OidcError(
        'ACCOUNT_NOT_ALLOWED',
        `this account is not in the group ${memberGroup}` +
          (groupsCut ? ': the directory did not write all its groups' : ''),
        id,
      );
    return {
      id,
      email:
        (text(claims.email) ?? (username?.includes('@') ? username : null))?.slice(0, MAX_LENGTH) ?? null,
      name: (text(claims.name) ?? username)?.slice(0, MAX_LENGTH) ?? null,
      groups: [...new Set(groups)],
      groupsCut,
      admin,
    };
  }
}

function isSigned(alg: string, data: Buffer, key: KeyObject, signature: Buffer): boolean {
  const hash = HASHES[alg.slice(2)]!;
  try {
    if (alg.startsWith('ES')) return verify(hash, data, { key, dsaEncoding: 'ieee-p1363' }, signature);
    if (alg.startsWith('PS'))
      return verify(
        hash,
        data,
        { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST },
        signature,
      );
    return verify(hash, data, key, signature);
  } catch {
    return false;
  }
}
