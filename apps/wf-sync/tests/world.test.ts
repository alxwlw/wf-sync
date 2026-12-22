/** The real world, against a local server. The one test file that opens a socket for it. */

import { afterAll, describe, expect, test } from 'bun:test';
import ccxt from 'ccxt';

import { realWorld } from '../src/world-real.ts';

const server = Bun.serve({
	port: 0,
	async fetch(req) {
		const { pathname } = new URL(req.url);
		if (pathname === '/silent') return new Promise<Response>(() => {});
		if (pathname === '/stall') {
			return new Response(
				new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('part')) }),
			);
		}
		return Response.json(
			{ method: req.method, key: req.headers.get('x-key'), body: await req.text() },
			{ status: 500 },
		);
	},
});
afterAll(() => server.stop(true));
const at = (path: string) => `http://localhost:${server.port}${path}`;
const get = { method: 'GET', headers: {}, timeoutMs: 50 };

describe('the real world', () => {
	test('fetch sends the request as it is and takes any status for an answer', async () => {
		const res = await realWorld.fetch(at('/echo'), {
			method: 'PUT',
			headers: { 'x-key': 'k' },
			body: 'as is',
			timeoutMs: 5000,
		});

		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ method: 'PUT', key: 'k', body: 'as is' });
	});

	// Caught by hand: `expect().rejects` on a promise that never settles outlives the test's timeout.
	test('fetch gives up after its timeout, while the body is read too', async () => {
		const silent = await realWorld.fetch(at('/silent'), get).catch((e: Error) => e.name);
		expect(silent).toBe('TimeoutError');

		const res = await realWorld.fetch(at('/stall'), { ...get, timeoutMs: 1000 });
		expect(res.status).toBe(200);
		const body = await res.text().catch((e: Error) => e.name);
		expect(body).toBe('TimeoutError');
	});

	test('sleep and now are the real ones', async () => {
		const started = performance.now();
		await realWorld.sleep(20);
		expect(performance.now() - started).toBeGreaterThanOrEqual(15);

		expect(Math.abs(realWorld.now().getTime() - Date.now())).toBeLessThan(1000);
	});

	test("an exchange is opened with the keys, under ccxt's rate limit, for half a minute at most", () => {
		const ex = realWorld.exchange('okx', { apiKey: 'k', secret: 's', password: 'p' });

		expect(ex).toBeInstanceOf(ccxt.okx);
		expect(ex as unknown).toMatchObject({
			apiKey: 'k',
			secret: 's',
			password: 'p',
			enableRateLimit: true,
			timeout: 30_000,
		});
	});

	test('an exchange opened without keys has the same rate limit and timeout', () => {
		expect(realWorld.exchange('binance') as unknown).toMatchObject({
			enableRateLimit: true,
			timeout: 30_000,
		});
	});

	test('only an exchange of ccxt is an exchange', () => {
		for (const id of ['nope', 'version', 'Exchange']) {
			expect(realWorld.exchange(id)).toBeUndefined();
		}
	});
});
