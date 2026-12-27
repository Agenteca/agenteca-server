import { createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import type http from 'node:http';

export interface FakeAccount {
  id: number;
  login: string;
  /** Repositories that this account shares with the app. */
  shared: Set<string>;
  suspended?: boolean;
}
type Permission = 'admin' | 'write' | 'read';
interface FakeToken {
  installation: number;
  /** Undefined for all those of the installation. */
  repositories: string[] | undefined;
  permissions: Record<string, string>;
}

/**
 * Stands in for GitHub: its sign-in, and the parts of its API that a GitHub App uses to read the
 * repositories of a company. It checks what GitHub checks: the signature of the app, the proof that goes
 * with a code, what a token is for.
 */
export class FakeGitHub {
  readonly clientId = 'Iv23fake';
  readonly clientSecret = 'fake-client-secret';
  readonly privateKey: string;
  private readonly publicKey: string;
  /** Number of the installation → account. */
  readonly installations = new Map<number, FakeAccount>();
  /** Login → number, which never changes. */
  readonly people = new Map<string, number>();
  /** Repository → number, and what each person can do there. */
  readonly repositories = new Map<
    string,
    { id: number; archived?: boolean; people: Map<number, Permission> }
  >();
  readonly tokens = new Map<string, FakeToken>();
  readonly userTokens = new Map<string, number>();
  readonly codes = new Map<string, { person: number; challenge: string; redirectUri: string }>();
  /** Every token of the app that was asked for. */
  readonly asked: Array<{ installation: number; body: any }> = [];
  /** What an app with too many rights would be given. */
  extraRights: Record<string, string> = {};
  /** Who is signed in to GitHub in the browser. */
  browser: string | undefined;
  slowDown = false;
  private last = 1000;

  constructor() {
    const pair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;
  }

  person(login: string): number {
    if (!this.people.has(login)) this.people.set(login, ++this.last);
    return this.people.get(login)!;
  }
  /** A repository, and what people can do there. */
  repository(name: string, people: Record<string, Permission> = {}): number {
    const id = this.repositories.get(name)?.id ?? ++this.last;
    this.repositories.set(name, {
      id,
      people: new Map(Object.entries(people).map(([login, right]) => [this.person(login), right])),
    });
    return id;
  }
  install(login: string, shared: string[]): number {
    const id = ++this.last;
    this.installations.set(id, { id: ++this.last, login, shared: new Set(shared) });
    return id;
  }
  /** What GitHub gives to the browser of someone who agrees. */
  code(login: string, challenge: string, redirectUri: string): string {
    const code = randomBytes(10).toString('hex');
    this.codes.set(code, { person: this.person(login), challenge, redirectUri });
    return code;
  }

  private loginOf(id: number): string {
    return [...this.people].find(([, n]) => n === id)![0];
  }
  private sharedBy(account: FakeAccount): string[] {
    return [...account.shared].filter((r) => this.repositories.has(r)).sort();
  }
  private isApp(authorization: string): boolean {
    const [head, claims, signature] = authorization.replace(/^Bearer /, '').split('.');
    if (!head || !claims || !signature) return false;
    const { iss, iat, exp } = JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, any>;
    const now = Date.now() / 1000;
    return (
      iss === this.clientId &&
      iat <= now &&
      exp > now &&
      exp - now <= 600 &&
      verify(
        'RSA-SHA256',
        Buffer.from(`${head}.${claims}`),
        this.publicKey,
        Buffer.from(signature, 'base64url'),
      )
    );
  }

  /** Whether a token of the app reads the files of a repository. */
  canClone(token: string, repository: string): boolean {
    const t = this.tokens.get(token);
    const account = t && this.installations.get(t.installation);
    return (
      !!account &&
      !account.suspended &&
      t.permissions.contents === 'read' &&
      account.shared.has(repository) &&
      (t.repositories ?? [repository]).includes(repository)
    );
  }

  /** Undefined when the request is not for GitHub. */
  answer(req: http.IncomingMessage, url: URL, sent: any): { status: number; body: unknown } | undefined {
    const authorization = req.headers.authorization ?? '';
    const token = authorization.replace(/^Bearer /, '');
    const p = decodeURIComponent(url.pathname);
    const say = (status: number, body: unknown = { message: 'x' }) => ({ status, body });
    if (p === '/login/oauth/access_token') {
      const code = this.codes.get(sent.code);
      this.codes.delete(sent.code);
      const challenge = createHash('sha256')
        .update(sent.code_verifier ?? '')
        .digest('base64url');
      // GitHub says it with a 200.
      if (
        sent.client_id !== this.clientId ||
        sent.client_secret !== this.clientSecret ||
        code?.challenge !== challenge ||
        code.redirectUri !== sent.redirect_uri
      )
        return say(200, { error: 'bad_verification_code' });
      const given = `ghu_${randomBytes(12).toString('hex')}`;
      this.userTokens.set(given, code.person);
      return say(200, { access_token: given, token_type: 'bearer', scope: '', expires_in: 28800 });
    }
    if (!p.startsWith('/api/v3/')) return undefined;
    if (this.slowDown) return say(403, { message: 'API rate limit exceeded' });
    const at = p.slice('/api/v3'.length);
    const paged = <T>(field: string, all: T[]) => {
      const size = Number(url.searchParams.get('per_page'));
      const page = Number(url.searchParams.get('page'));
      return say(200, { total_count: all.length, [field]: all.slice((page - 1) * size, page * size) });
    };
    const repository = (name: string) => {
      const { id, archived } = this.repositories.get(name)!;
      return { id, full_name: name, private: true, archived: archived ?? false, default_branch: 'main' };
    };

    // The app itself
    if (at === '/app')
      return this.isApp(authorization)
        ? say(200, { slug: 'agenteca', html_url: `http://${req.headers.host}/apps/agenteca` })
        : say(401);
    const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(at)?.[1];
    if (mint) {
      if (!this.isApp(authorization) || req.method !== 'POST') return say(401);
      const installation = Number(mint);
      this.asked.push({ installation, body: sent });
      const account = this.installations.get(installation);
      if (!account) return say(404);
      if (account.suspended) return say(403, { message: 'This installation has been suspended' });
      const shared = this.sharedBy(account);
      const wanted =
        sent.repository_ids?.map((id: number) => shared.find((r) => this.repositories.get(r)!.id === id)) ??
        sent.repositories?.map((name: string) => shared.find((r) => r === `${account.login}/${name}`));
      if (wanted?.includes(undefined)) return say(422);
      const given = `ghs_${randomBytes(12).toString('hex')}`;
      const permissions = { ...sent.permissions, ...this.extraRights };
      this.tokens.set(given, { installation, repositories: wanted, permissions });
      return say(201, { token: given, expires_at: 'in an hour', permissions });
    }

    // Someone, through the app
    const person = this.userTokens.get(token);
    if (at === '/user') return person ? say(200, { id: person, login: this.loginOf(person) }) : say(401);
    if (at.startsWith('/user/installations')) {
      if (!person) return say(401);
      const mine = (a: FakeAccount) =>
        this.sharedBy(a).filter((r) => this.repositories.get(r)!.people.has(person));
      const of = /^\/user\/installations\/(\d+)\/repositories$/.exec(at)?.[1];
      if (!of)
        return paged(
          'installations',
          [...this.installations]
            .filter(([, a]) => mine(a).length > 0)
            .map(([id, a]) => ({
              id,
              account: { id: a.id, login: a.login },
              suspended_at: a.suspended ? 'yesterday' : null,
            })),
        );
      const account = this.installations.get(Number(of));
      if (!account || account.suspended) return say(403);
      return paged(
        'repositories',
        mine(account).map((r) => {
          const right = this.repositories.get(r)!.people.get(person);
          const permissions = { admin: right === 'admin', push: right !== 'read', pull: true };
          return { ...repository(r), permissions };
        }),
      );
    }

    // A token of the app on one account
    const app = this.tokens.get(token);
    const account = app && this.installations.get(app.installation);
    if (!account || account.suspended) return say(401);
    const seen = app.repositories ?? this.sharedBy(account);
    if (at === '/installation/repositories') return paged('repositories', seen.map(repository));
    const right = /^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/.exec(at);
    if (right) {
      const id = this.people.get(right[2]!);
      if (!seen.includes(right[1]!) || id === undefined) return say(404);
      const permission = this.repositories.get(right[1]!)!.people.get(id) ?? 'none';
      return say(200, { permission, role_name: permission, user: { id, login: right[2] } });
    }
    const user = /^\/user\/(\d+)$/.exec(at)?.[1];
    if (user) {
      const found = [...this.people].find(([, id]) => id === Number(user));
      return found ? say(200, { id: found[1], login: found[0] }) : say(404);
    }
    return say(404);
  }
}
