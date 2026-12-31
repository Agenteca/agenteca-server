/**
 * Keeps one address from taking the whole server: each may send `perMinute` requests a minute, a
 * quarter of them at once. High enough for a school or a company behind one address; a program that
 * reads the catalog in a loop is asked to slow down.
 *
 * Everything stays in memory, and an address is forgotten a minute or two after it slows down, as the
 * privacy page of the site says.
 */
export class Throttle {
  readonly #perSecond: number;
  readonly #burst: number;
  readonly #maxAddresses: number;
  readonly #left = new Map<string, { requests: number; at: number }>();

  /** `perMinute` 0: no limit. */
  constructor(perMinute: number, maxAddresses = 50_000) {
    this.#perSecond = perMinute / 60;
    this.#burst = Math.max(1, perMinute / 4);
    this.#maxAddresses = maxAddresses;
    if (perMinute > 0) setInterval(() => this.sweep(), 60_000).unref();
  }

  /** Counts a request: 0 when it may go on, else the seconds to wait. */
  wait(address: string, now = Date.now()): number {
    if (this.#perSecond <= 0) return 0;
    if (this.#left.size >= this.#maxAddresses) this.sweep(now);
    const key = network(address);
    const known = this.#left.get(key);
    const requests = known ? this.#refilled(known, now) : this.#burst;
    if (requests < 1) return Math.max(1, Math.ceil((1 - requests) / this.#perSecond));
    this.#left.set(key, { requests: requests - 1, at: now });
    return 0;
  }

  /** Counts what a request that went on really asked for: `more` requests besides itself. */
  spend(address: string, more: number, now = Date.now()): void {
    const key = network(address);
    const known = this.#left.get(key);
    if (this.#perSecond <= 0 || !known || more <= 0) return;
    this.#left.set(key, { requests: this.#refilled(known, now) - more, at: now });
  }

  #refilled(known: { requests: number; at: number }, now: number): number {
    return Math.min(this.#burst, known.requests + (Math.max(0, now - known.at) / 1000) * this.#perSecond);
  }

  /** Forgets the addresses that have all their requests again. */
  sweep(now = Date.now()): void {
    for (const [key, known] of this.#left)
      if (this.#refilled(known, now) >= this.#burst) this.#left.delete(key);
    // A flood from very many addresses: memory first.
    if (this.#left.size >= this.#maxAddresses) this.#left.clear();
  }

  /** Addresses known at this moment. */
  get size(): number {
    return this.#left.size;
  }
}

/** One subscriber has a whole /64 of IPv6 addresses: they count as one. */
export function network(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1]!;
  if (!address.includes(':')) return address;
  const [start = '', end] = address.toLowerCase().split('%')[0]!.split('::');
  const head = start.split(':').filter(Boolean);
  const tail = (end ?? '').split(':').filter(Boolean);
  const groups =
    end === undefined
      ? head
      : [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/** `AGENTECA_RATE_PER_MINUTE`: 1200 by default, 0 for no limit. */
export function perMinute(value: string | undefined): number {
  const n = Number(value || 1200);
  return Number.isFinite(n) && n >= 0 ? n : 1200;
}
