import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { SourceError } from './errors.js';

/**
 * The address of a git host is given by a person: without care, the server could be made to read what
 * only it can reach (its own database port, the other containers, the machine of the host). Every
 * address is looked up once, refused when it is not on the public internet, then used as it is: a name
 * that changes its answer in the meantime leads nowhere else.
 */
export interface NetworkRules {
  /** For a server installed inside a company: private addresses, and http. Off on a public server. */
  allowPrivate?: boolean;
  /** Stands in for bitbucket.org in the tests. */
  bitbucket?: { site: string; api: string };
}

const RESERVED = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  RESERVED.addSubnet(net, bits, 'ipv4');
/** The only IPv6 addresses given out on the internet, less the ranges in it that lead elsewhere. */
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const RESERVED_V6 = new BlockList();
for (const [net, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  RESERVED_V6.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !RESERVED.check(ip, 'ipv4');
  if (family === 6) return GLOBAL_V6.check(ip, 'ipv6') && !RESERVED_V6.check(ip, 'ipv6');
  return false;
}

/** Address to use for a host. When one of its addresses is not public, the host is refused whole. */
export async function resolveHost(hostname: string, rules: NetworkRules): Promise<string> {
  const name = hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  try {
    addresses = isIP(name) ? [name] : (await lookup(name, { all: true })).map((a) => a.address);
  } catch {
    throw new SourceError('HOST_UNREACHABLE', `no address for ${name}`);
  }
  if (addresses.length === 0) throw new SourceError('HOST_UNREACHABLE', `no address for ${name}`);
  if (!rules.allowPrivate && !addresses.every(isPublicAddress))
    throw new SourceError('ADDRESS_NOT_PUBLIC', `${name} is not on the public internet`);
  // IPv4 first: the containers of a server often have no other way out.
  return addresses.find((a) => isIP(a) === 4) ?? addresses[0]!;
}

export interface JsonAnswer {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** Undefined when the answer is not JSON. */
  body: unknown;
}

const TIMEOUT_MS = 20_000;
const MAX_ANSWER_BYTES = 10 * 1024 * 1024;

/** GET on the API of a git host. */
export const getJson = (
  url: URL,
  headers: Record<string, string>,
  rules: NetworkRules,
): Promise<JsonAnswer> => callJson(url, { headers }, rules);

/** Calls the API of a git host. A redirection is not followed: the key would go with it. */
export async function callJson(
  url: URL,
  {
    method = 'GET',
    headers = {},
    body,
  }: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: unknown },
  rules: NetworkRules = {},
): Promise<JsonAnswer> {
  const sent = body === undefined ? undefined : JSON.stringify(body);
  const address = await resolveHost(url.hostname, rules);
  return new Promise((resolve, reject) => {
    const failed = (why: string): void =>
      reject(new SourceError('HOST_UNREACHABLE', `${url.hostname}: ${why}`));
    const req = (url.protocol === 'http:' ? http : https).request(
      url,
      {
        method,
        headers: {
          accept: 'application/json',
          'user-agent': 'agenteca-server',
          ...(sent === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(sent)) }),
          ...headers,
        },
        agent: false,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // Not the name again: the address that was checked.
        lookup: (_name, options, done) => {
          const family = isIP(address);
          if (options.all)
            (done as unknown as (e: null, all: unknown[]) => void)(null, [{ address, family }]);
          else done(null, address, family);
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) {
            res.destroy();
            reject(new SourceError('HOST_ERROR', `${url.hostname}: answer too large`));
          } else chunks.push(chunk);
        });
        res.on('error', (e) => failed(e.message));
        res.on('end', () => {
          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', (e) => failed(e.name === 'TimeoutError' ? 'no answer in time' : e.message));
    req.end(sent);
  });
}
