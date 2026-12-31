import { describe, expect, it } from 'vitest';
import { network, perMinute, Throttle } from '../src/throttle.js';
import { harness } from './helpers.js';

describe('requests of one address', () => {
  it('lets a quarter of a minute through at once, then the pace set', () => {
    const throttle = new Throttle(1200);
    const at = 1_000_000;
    for (let i = 0; i < 300; i++) expect(throttle.wait('203.0.113.7', at)).toBe(0);
    expect(throttle.wait('203.0.113.7', at)).toBe(1);
    expect(throttle.wait('203.0.113.8', at)).toBe(0);
    let accepted = 0;
    for (let ms = 0; ms < 10_000; ms += 10) if (throttle.wait('203.0.113.7', at + ms) === 0) accepted++;
    expect(accepted).toBeGreaterThan(195);
    expect(accepted).toBeLessThan(202);
    expect(throttle.wait('203.0.113.7', at + 60_000)).toBe(0);
  });

  it('says how long to wait at a slow pace, and has no limit at 0', () => {
    const slow = new Throttle(4);
    expect(slow.wait('a', 0)).toBe(0);
    expect(slow.wait('a', 0)).toBe(15);
    expect(slow.wait('a', 15_000)).toBe(0);
    const none = new Throttle(0);
    for (let i = 0; i < 5000; i++) expect(none.wait('a', 0)).toBe(0);
  });

  it('counts as several a request that asks for a lot', () => {
    const throttle = new Throttle(1200);
    expect(throttle.wait('a', 0)).toBe(0);
    throttle.spend('a', 338, 0);
    // 39 more than what was left, at 20 a second.
    expect(throttle.wait('a', 0)).toBe(2);
    expect(throttle.wait('a', 2000)).toBe(0);
    const none = new Throttle(0);
    none.wait('a', 0);
    none.spend('a', 5000, 0);
    expect(none.wait('a', 0)).toBe(0);
  });

  it('forgets an address that slowed down, and stays small in a flood', () => {
    const throttle = new Throttle(1200, 100);
    throttle.wait('a', 0);
    for (let i = 0; i < 300; i++) throttle.wait('b', 0);
    throttle.sweep(1000);
    expect(throttle.size).toBe(1);
    throttle.sweep(60_000);
    expect(throttle.size).toBe(0);
    for (let i = 0; i < 1000; i++) throttle.wait(`x${i}`, 60_000);
    expect(throttle.size).toBeLessThanOrEqual(100);
  });

  it('counts the IPv6 addresses of one subscriber as one', () => {
    expect(network('2001:db8:12:34:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:12:34::/64');
    expect(network('2001:0DB8:0012:0034::1')).toBe('2001:db8:12:34::/64');
    expect(network('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(network('::1')).toBe('0:0:0:0::/64');
    expect(network('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(network('203.0.113.7')).toBe('203.0.113.7');
  });

  it('is set by AGENTECA_RATE_PER_MINUTE', () => {
    expect(perMinute(undefined)).toBe(1200);
    expect(perMinute('')).toBe(1200);
    expect(perMinute('0')).toBe(0);
    expect(perMinute('300')).toBe(300);
    expect(perMinute('many')).toBe(1200);
  });

  it('answers 429 to a program in a loop, never to the web site next to the server or to an editor', async () => {
    const h = await harness({}, undefined, {
      visitorAddress: (c) => c.req.header('x-forwarded-for'),
      limits: { requestsPerMinute: 12 },
    });
    const from = { headers: { 'x-forwarded-for': '203.0.113.7' } };
    const read = async (o = {}) => (await h.call('GET', '/api/v1/packages', { ...from, ...o })).status;
    expect([await read(), await read(), await read()]).toEqual([200, 200, 200]);
    const refused = await h.call('GET', '/api/v1/packages', from);
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect(await read({ token: h.tokens.reader })).toBe(429);
    expect(await read({ token: h.tokens.editor })).toBe(200);
    expect(await read({ headers: { 'x-forwarded-for': '203.0.113.8' } })).toBe(200);
    for (let i = 0; i < 20; i++) expect(await read({ headers: {} })).toBe(200);
    // An assistant asks for many people from one address.
    const mcp = async () => (await h.call('GET', '/mcp', from)).status;
    for (let i = 0; i < 30; i++) expect(await mcp()).not.toBe(429);
    expect(await mcp()).toBe(429);
  });

  it('counts each call of a request that holds several, for the assistants', async () => {
    const h = await harness({}, undefined, {
      visitorAddress: (c) => c.req.header('x-forwarded-for'),
      limits: { requestsPerMinute: 12 },
    });
    const search = (id: number) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'catalog_search', arguments: { query: 'pdf' } },
    });
    const send = async (body: unknown) =>
      (
        await h.call('POST', '/mcp', {
          body,
          headers: { 'x-forwarded-for': '203.0.113.7', accept: 'application/json, text/event-stream' },
        })
      ).status;
    expect(await send(search(1))).toBe(200);
    expect(await send(Array.from({ length: 40 }, (_, i) => search(i)))).toBe(200);
    expect(await send(search(1))).toBe(429);
  });
});
