import { describe, expect, test } from 'bun:test';

import { FakeWorld, fakeServer, NOW } from './fake-world.ts';

const get = { method: 'GET', headers: {}, timeoutMs: 1000 };

describe('the fake world', () => {
	test('a server answers for its host and logs what it was asked', async () => {
		const server = fakeServer(async (req, url) =>
			Response.json({
				method: req.method,
				path: url.pathname,
				key: req.headers.get('x-key'),
				sent: await req.json(),
			}),
		);
		const world = new FakeWorld({ servers: { 'api.example.com': server } });

		const res = await world.fetch('https://api.example.com/x?y=1', {
			method: 'POST',
			headers: { 'x-key': 'k' },
			body: '{"a":1}',
			timeoutMs: 1000,
		});

		expect(await res.json()).toEqual({ method: 'POST', path: '/x', key: 'k', sent: { a: 1 } });
		expect(server.calls).toEqual([{ method: 'POST', path: '/x?y=1', body: { a: 1 } }]);
	});

	test('a server the case did not name is an error, not an empty answer', async () => {
		await expect(new FakeWorld().fetch('https://api.example.com/x', get)).rejects.toThrow(
			'api.example.com',
		);
	});

	test.each(['GET', 'HEAD', 'get'])(
		'%s with a body is refused, as fetch refuses it, and no server hears of it',
		async (method) => {
			const server = fakeServer(() => new Response());
			const world = new FakeWorld({ servers: { 'api.example.com': server } });

			const refused = await world
				.fetch('https://api.example.com/x', { ...get, method, body: '{}' })
				.catch((e: Error) => e);

			expect(refused).toBeInstanceOf(TypeError);
			expect(refused).toHaveProperty(
				'message',
				'fetch() request with GET/HEAD method cannot have body.',
			);
			expect(server.calls).toEqual([]);
		},
	);

	test('a handler that throws is a network failure', async () => {
		const server = fakeServer(() => {
			throw new Error('connection reset');
		});
		const world = new FakeWorld({ servers: { 'api.example.com': server } });

		await expect(world.fetch('https://api.example.com/x', get)).rejects.toThrow('connection reset');
	});

	test('an exchange the case did not name is an error', () => {
		const binance = {};
		const world = new FakeWorld({ exchanges: { binance, nope: undefined } });

		expect(() => world.exchange('kraken')).toThrow('kraken');
		expect(world.exchange('nope')).toBeUndefined();
		expect(world.exchange('binance', { apiKey: 'k', secret: 's' }) as unknown).toBe(binance);
		expect(world.opened).toEqual([{ id: 'binance', credentials: { apiKey: 'k', secret: 's' } }]);
	});

	test('sleeping moves the clock', async () => {
		const world = new FakeWorld();
		expect(world.now()).toEqual(NOW);

		await world.sleep(61_000);

		expect(world.now().getTime() - NOW.getTime()).toBe(61_000);
		expect(world.waits).toEqual([61_000]);
	});

	test('a case sets the time, and what now() gave does not move it', () => {
		const world = new FakeWorld({ time: new Date('2029-03-04T05:06:07Z') });

		world.now().setTime(0);

		expect(world.now().toISOString()).toBe('2029-03-04T05:06:07.000Z');
	});
});
