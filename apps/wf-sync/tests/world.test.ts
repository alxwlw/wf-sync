/** The real world and the process around it, against local servers. The one test file that opens a socket. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';
import ccxt from 'ccxt';

import { realWorld } from '../src/world-real.ts';

const server = Bun.serve({
	port: 0,
	async fetch(req) {
		const { pathname } = new URL(req.url);
		if (pathname === '/silent') return new Promise<Response>(() => {});
		if (pathname === '/cookies') {
			return new Response(null, {
				headers: [
					['set-cookie', 'a=1; Path=/'],
					['set-cookie', 'b=2; HttpOnly'],
				],
			});
		}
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

	// The fake world has to refuse the same.
	test.each(['GET', 'HEAD', 'get'])('fetch refuses %s with a body', async (method) => {
		const refused = await realWorld
			.fetch(at('/echo'), { ...get, method, body: '{}', timeoutMs: 5000 })
			.catch((e: Error) => e);

		expect(refused).toBeInstanceOf(TypeError);
		expect(refused).toHaveProperty(
			'message',
			'fetch() request with GET/HEAD method cannot have body.',
		);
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

	// The login of Wealthfolio reads its session from these.
	test('an answer keeps its cookies', async () => {
		const res = await realWorld.fetch(at('/cookies'), { ...get, timeoutMs: 5000 });
		expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; HttpOnly']);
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

describe('the process', () => {
	const CLI = join(import.meta.dir, '../src/cli.ts');

	/** `bun src/cli.ts …` as the image runs it. It dies with this runner, and after 20 s in any case. */
	const spawn = (args: string[], cwd: string, env: Record<string, string> = {}) =>
		Bun.spawn([process.execPath, '--no-orphans', CLI, ...args], {
			cwd,
			env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 20_000,
			killSignal: 'SIGKILL',
		});

	test('bun src/cli.ts --help prints the usage and exits with 0', async () => {
		const child = spawn(['--help'], tmpdir());
		const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		expect(out).toBe(
			'Usage: wf-sync <run|daemon|dry-run|check|env|status|report <category>> [--config path] [--since time] [--verbose]\n',
		);
		expect(code).toBe(0);
	});

	// One config is named by WF_SYNC_CONFIG, the other is found under the default name.
	test.each([
		{ signal: 'SIGTERM', file: 'wf.yaml', named: true },
		{ signal: 'SIGINT', file: 'config.yaml', named: false },
	] as const)(
		'$signal stops the daemon over $file, which reads its environment and writes to both streams',
		async ({ signal, file, named }) => {
			const refusing = Bun.serve({
				port: 0,
				fetch: () => new Response('no', { status: 401 }),
			});
			const dir = mkdtempSync(join(tmpdir(), 'wfsync-process-'));
			// The password comes from the environment in both.
			const config = join(dir, file);
			await Bun.write(
				config,
				`wealthfolio: { url: http://localhost:${refusing.port}, password: '\${WF_PASSWORD}' }\nconnectors: []\n`,
			);
			const child = spawn(['daemon'], dir, {
				WF_PASSWORD: 'pw',
				...(named && { WF_SYNC_CONFIG: config }),
			});
			try {
				const printed = { out: '', err: '' };
				let asked = false;
				const read = async (name: 'out' | 'err', stream: ReadableStream<Uint8Array>) => {
					const decoder = new TextDecoder();
					for await (const chunk of stream) {
						printed[name] += decoder.decode(chunk, { stream: true });
						// In either stream: a line in the wrong one fails below, not at the time limit.
						if (!asked && printed[name].includes('Run failed:')) {
							asked = true;
							child.kill(signal);
						}
					}
				};
				const [code] = await Promise.all([
					child.exited,
					read('out', child.stdout),
					read('err', child.stderr),
				]);
				expect(printed.err).toContain('Run failed:');
				expect(printed.out).toContain('Daemon started, interval 60 min');
				expect(printed.out).toContain('Stopping after the current run…');
				expect(code).toBe(0);
			} finally {
				child.kill('SIGKILL');
				refusing.stop(true);
				rmSync(dir, { recursive: true, force: true });
			}
		},
		30_000,
	);
});
