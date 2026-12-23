import { describe, expect, test } from 'bun:test';

import { HttpError, request, requestJson } from '../src/http.ts';
import { FakeWorld, fakeServer, type Handler } from './fake-world.ts';

const URL_ = 'https://api.example.com/v1';

function served(handler: Handler) {
	const server = fakeServer(handler);
	return { server, world: new FakeWorld({ servers: { 'api.example.com': server } }) };
}

/** Each entry answers one request; the last one answers the rest. */
function inTurn(...answers: (() => Response)[]) {
	let n = 0;
	return served(() => (answers[n++] ?? answers.at(-1)!)());
}

const status =
	(code: number, headers: Record<string, string> = {}, body = 'x') =>
	() =>
		new Response(body, { status: code, headers });
const fail = (text: string) => () => {
	throw new Error(text);
};

describe('request', () => {
	test.each([503, 429])('a %i is asked again after 1 s, then 2 s', async (code) => {
		let n = 0;
		const { server, world } = served(() => new Response(`answer ${++n}`, { status: code }));

		const res = await request(world, URL_);

		expect(res.status).toBe(code);
		expect(await res.text()).toBe('answer 3');
		expect(server.calls).toHaveLength(3);
		expect(world.waits).toEqual([1000, 2000]);
	});

	test('Retry-After says how long to wait', async () => {
		const { world } = inTurn(status(429, { 'retry-after': '7' }), status(200));

		expect((await request(world, URL_)).status).toBe(200);
		expect(world.waits).toEqual([7000]);
	});

	test.each(['soon', '0', '-5', 'Infinity'])(
		'a Retry-After that is not a number of seconds is not used: %s',
		async (value) => {
			const { world } = inTurn(status(429, { 'retry-after': value }), status(200));

			expect((await request(world, URL_)).status).toBe(200);
			expect(world.waits).toEqual([1000]);
		},
	);

	test.each([429, 503])('a %i with a Retry-After of two minutes is waited out', async (code) => {
		const { server, world } = inTurn(status(code, { 'retry-after': '120' }), status(200));

		expect((await request(world, URL_)).status).toBe(200);
		expect(server.calls).toHaveLength(2);
		expect(world.waits).toEqual([120_000]);
	});

	test.each([
		[429, '121'],
		[429, '86400'],
		[503, '121'],
		[503, '86400'],
	])('a %i with a Retry-After of %s s is returned at once', async (code, seconds) => {
		const { server, world } = inTurn(
			status(code, { 'retry-after': seconds }, 'come back later'),
			status(200),
		);

		const res = await request(world, URL_);

		expect(res.status).toBe(code);
		expect(await res.text()).toBe('come back later');
		expect(server.calls).toHaveLength(1);
		expect(world.waits).toEqual([]);
	});

	test('a network failure is asked again the same way', async () => {
		const { server, world } = inTurn(fail('first'), fail('second'), status(200));

		expect((await request(world, URL_)).status).toBe(200);
		expect(server.calls).toHaveLength(3);
		expect(world.waits).toEqual([1000, 2000]);
	});

	test('the last network failure is thrown', async () => {
		const { server, world } = inTurn(fail('first'), fail('second'), fail('third'));

		await expect(request(world, URL_)).rejects.toThrow('third');
		expect(server.calls).toHaveLength(3);
		expect(world.waits).toEqual([1000, 2000]);
	});

	test.each([
		['a 404', 404, {}],
		['a 429 with retryOn429 off', 429, { retryOn429: false }],
		['a 503 with no retries', 503, { retries: 0 }],
	])('an answer that repeating cannot change is returned at once: %s', async (_, code, opts) => {
		const { server, world } = inTurn(status(code));

		expect((await request(world, URL_, opts)).status).toBe(code);
		expect(server.calls).toHaveLength(1);
		expect(world.waits).toEqual([]);
	});

	test("a JSON body names its type, and a caller's header wins", async () => {
		const seen: (string | null)[][] = [];
		const { server, world } = served((req) => {
			seen.push([req.headers.get('content-type'), req.headers.get('user-agent')]);
			return new Response('ok');
		});

		await request(world, URL_, {
			method: 'POST',
			json: { a: 1 },
			headers: { 'user-agent': 'x' },
		});
		await request(world, URL_);

		expect(server.calls[0]!.body).toEqual({ a: 1 });
		expect(seen).toEqual([
			['application/json', 'x'],
			[null, 'wf-sync/0.1'],
		]);
	});

	test('each attempt gets the timeout, half a minute unless said otherwise', async () => {
		const timeouts: number[] = [];
		const world = {
			fetch: async (_url: string, init: { timeoutMs: number }) => {
				timeouts.push(init.timeoutMs);
				return new Response('', { status: 503 });
			},
			sleep: async () => {},
		};

		await request(world, URL_);
		expect(timeouts).toEqual([30_000, 30_000, 30_000]);

		timeouts.length = 0;
		await request(world, URL_, { timeoutMs: 5, retries: 0 });
		expect(timeouts).toEqual([5]);
	});
});

describe('requestJson', () => {
	test('a refusal carries the status and the body', async () => {
		const { world } = inTurn(status(403, {}, 'no'));

		const error = await requestJson(world, URL_).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(HttpError);
		expect(error).toMatchObject({ status: 403, body: 'no', url: URL_ });
	});

	test('an answer is parsed, and an empty body is undefined', async () => {
		const { world } = inTurn(
			() => Response.json({ a: 1 }),
			() => new Response(null, { status: 204 }),
		);

		expect(await requestJson(world, URL_)).toEqual({ a: 1 });
		expect(await requestJson(world, URL_)).toBeUndefined();
	});
});
