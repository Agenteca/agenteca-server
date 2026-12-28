import { secretFrom } from '../secret-file.js';
import { OidcClient } from './oidc.js';

/** A server that a company installs for itself: its people alone enter, recognised by its directory. */
export interface CompanyOptions {
  name: string;
  directory: OidcClient;
  /** Days during which what the directory said of someone is taken as true, without asking it again. */
  days: number;
  /** Pages of the company that the site links to, instead of those of agenteca.org. */
  legalUrl?: string;
  privacyUrl?: string;
}

const DAYS = 7;

/** Days before the directory is asked again about someone. */
export function signInDays(env: NodeJS.ProcessEnv): number {
  const days = Number(env.AGENTECA_SIGN_IN_DAYS?.trim() || DAYS);
  if (!Number.isInteger(days) || days < 1 || days > 90)
    throw new Error('AGENTECA_SIGN_IN_DAYS must be a number of days between 1 and 90');
  return days;
}

/** Reads the settings of a company server; undefined for the others. */
export function companyFromEnv(env: NodeJS.ProcessEnv): CompanyOptions | undefined {
  const get = (name: string): string | undefined => env[name]?.trim() || undefined;
  const list = (name: string): string[] =>
    (get(name) ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
  const name = get('AGENTECA_COMPANY');
  const issuer = get('AGENTECA_OIDC_ISSUER');
  if (!name && !issuer) return undefined;
  if (!name || !issuer) throw new Error('AGENTECA_COMPANY and AGENTECA_OIDC_ISSUER go together');
  if (name.length > 80) throw new Error('AGENTECA_COMPANY is too long: 80 characters at most');
  if (get('AGENTECA_GITHUB_CLIENT_ID'))
    throw new Error(
      'the people of a company sign in with its directory only: remove AGENTECA_GITHUB_CLIENT_ID',
    );
  if (get('AGENTECA_GOOGLE_CLIENT_ID') || get('AGENTECA_MICROSOFT_CLIENT_ID'))
    throw new Error(
      'the people of a company sign in with its directory only: give Google or Microsoft as AGENTECA_OIDC_ISSUER, and remove AGENTECA_GOOGLE_CLIENT_ID and AGENTECA_MICROSOFT_CLIENT_ID',
    );
  const clientId = get('AGENTECA_OIDC_CLIENT_ID');
  const clientSecret = secretFrom(env, 'AGENTECA_OIDC_CLIENT_SECRET');
  if (!clientId || !clientSecret)
    throw new Error('AGENTECA_OIDC_CLIENT_ID and AGENTECA_OIDC_CLIENT_SECRET (or its _FILE) are required');
  const page = (name: string): string | undefined => {
    const url = get(name);
    if (url !== undefined && !/^https?:\/\//.test(url)) throw new Error(`${name} must be a web address`);
    return url;
  };
  const legalUrl = page('AGENTECA_LEGAL_URL');
  const privacyUrl = page('AGENTECA_PRIVACY_URL');
  const scopes = get('AGENTECA_OIDC_SCOPES');
  const groupsClaim = get('AGENTECA_OIDC_GROUPS_CLAIM');
  const memberGroup = get('AGENTECA_OIDC_MEMBER_GROUP');
  const adminGroup = get('AGENTECA_OIDC_ADMIN_GROUP');
  return {
    name,
    days: signInDays(env),
    directory: new OidcClient({
      issuer,
      clientId,
      clientSecret,
      domains: list('AGENTECA_OIDC_DOMAINS'),
      adminEmails: list('AGENTECA_OIDC_ADMINS'),
      ...(scopes ? { scopes } : {}),
      ...(groupsClaim ? { groupsClaim } : {}),
      ...(memberGroup ? { memberGroup } : {}),
      ...(adminGroup ? { adminGroup } : {}),
    }),
    ...(legalUrl ? { legalUrl } : {}),
    ...(privacyUrl ? { privacyUrl } : {}),
  };
}
