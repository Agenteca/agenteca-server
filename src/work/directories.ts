import { type Claims, MAX_LENGTH, OidcError, OidcSignIn, type SignInAnswer, text } from '../company/oidc.js';

/** Where the work accounts come from. */
export const WORK_PROVIDERS = ['google', 'microsoft'] as const;
export type WorkProvider = (typeof WORK_PROVIDERS)[number];

/** The provider of a company, as `WorkPerson.company` writes it. */
export const providerOf = (company: string): WorkProvider =>
  company.startsWith('google:') ? 'google' : 'microsoft';

/** Someone who signs in with the account that their company gives them, whatever this company is. */
export interface WorkPerson {
  /** Address of the directory, then their number in it: never given to someone else. */
  id: string;
  /** The company that manages the account: `google:<domain>` or `microsoft:<number of the tenant>`. */
  company: string;
  /** To show only. */
  companyName: string;
  email: string | null;
  /** The directory says that this address is theirs. Without it, it is only what someone wrote. */
  emailChecked: boolean;
  name: string | null;
}

export interface WorkApplication {
  clientId: string;
  clientSecret: string;
  /** Injected in tests. */
  fetch?: typeof fetch;
}

/** The directory of all the companies that use the same provider. */
export abstract class WorkDirectory extends OidcSignIn {
  /** Who the person is, from the code that the provider gave to their browser. */
  async signIn(given: SignInAnswer): Promise<WorkPerson> {
    return this.person((await this.identify(given)).claims);
  }

  protected abstract person(claims: Claims): WorkPerson;

  // Many people have an account of their own open next to that of their company.
  protected override pageOptions(): Record<string, string> {
    return { prompt: 'select_account' };
  }

  protected personal(id: string): never {
    throw new OidcError('WORK_ACCOUNT_REQUIRED', 'this account is not managed by a company', id);
  }
}

const domainOf = (address: string | null): string | null =>
  /^[^@]+@([^@]+)$/.exec(address ?? '')?.[1] ?? null;
const cut = (s: string | null): string | null => s?.slice(0, MAX_LENGTH) ?? null;

const GOOGLE = 'https://accounts.google.com';

/** Google Workspace. An account that anyone opens at Google has no `hd`. */
export class GoogleDirectory extends WorkDirectory {
  constructor(application: WorkApplication) {
    super({ ...application, issuer: GOOGLE });
  }

  // `hd=*`: the page proposes the accounts of companies first. It checks nothing: `person` does.
  protected override pageOptions(): Record<string, string> {
    return { ...super.pageOptions(), hd: '*' };
  }

  protected person(claims: Claims): WorkPerson {
    const id = `${GOOGLE} ${claims.sub as string}`;
    const domain = text(claims.hd)?.toLowerCase();
    if (!domain) return this.personal(id);
    return {
      id,
      company: `google:${domain}`,
      companyName: domain,
      email: cut(text(claims.email)),
      emailChecked: claims.email_verified === true && domainOf(text(claims.email)) !== null,
      name: cut(text(claims.name)),
    };
  }
}

const MICROSOFT = 'https://login.microsoftonline.com';
/** Stands for the tenant in what Microsoft says of all of them. */
const ANY_TENANT = '{tenantid}';
/** The tenant of the accounts that anyone opens at Microsoft. */
const PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Microsoft Entra ID, for the accounts of any company (« organizations »). Each company has its own tenant,
 * where its administrators write what they want of their people, addresses included: a person is the number
 * of the tenant with the number of the person in it, and an address counts only with `xms_edov`, by which
 * Microsoft says that the tenant has proved its domain.
 */
export class MicrosoftDirectory extends WorkDirectory {
  constructor(application: WorkApplication) {
    super({ ...application, issuer: `${MICROSOFT}/organizations/v2.0` });
  }

  protected override get describedAs(): string {
    return `${MICROSOFT}/${ANY_TENANT}/v2.0`;
  }

  protected override issuerOf(claims: Claims): string | undefined {
    const tenant = text(claims.tid);
    return tenant && GUID.test(tenant) ? this.describedAs.replace(ANY_TENANT, tenant) : undefined;
  }

  // Some keys sign for one tenant only.
  protected override signsFor(key: { issuer?: unknown }, claims: Claims): boolean {
    const issuer = this.issuerOf(claims);
    return key.issuer === undefined || key.issuer === this.describedAs || key.issuer === issuer;
  }

  protected person(claims: Claims): WorkPerson {
    const tenant = claims.tid as string;
    const number = text(claims.oid);
    if (!number || !GUID.test(number))
      throw new OidcError('DIRECTORY_REFUSED', 'the identity given by the directory does not say who it is');
    const id = `${this.issuerOf(claims)!} ${number}`;
    if (tenant === PERSONAL_TENANT) return this.personal(id);
    const username = text(claims.preferred_username);
    // The name of someone invited from elsewhere is not an address.
    const own = username && !username.includes('#') && domainOf(username) ? username : null;
    const checked = [true, 1, '1', 'true'].includes(claims.xms_edov as never) ? text(claims.email) : null;
    const emailChecked = domainOf(checked) !== null;
    return {
      id,
      company: `microsoft:${tenant}`,
      companyName: cut(domainOf(own) ?? (emailChecked ? domainOf(checked) : null) ?? tenant)!.toLowerCase(),
      email: cut(emailChecked ? checked : (own ?? text(claims.email))),
      emailChecked,
      name: cut(text(claims.name) ?? own),
    };
  }
}
