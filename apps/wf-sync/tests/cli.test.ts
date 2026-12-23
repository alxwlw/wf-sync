/** The commands of wf-sync from the outside: what each prints and the code it ends with. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';

import { describe, expect, test } from 'bun:test';

import { type Host, main } from '../src/cli.ts';
import { type FakeServer, fakeServer, FakeWorld, NOW } from './fake-world.ts';
import { json } from './helpers.ts';
import { fakeWealthfolio, WEALTHFOLIO } from './wealthfolio-server.ts';

interface Outcome {
	code: number;
	/** Lines, log lines without their time. `<wealthfolio>` and `<dir>` stand for the address and the directory of the case. */
	out: string[];
	err: string[];
}

const wealthfolio = fakeWealthfolio;

/** Runs one command of wf-sync to its end. */
async function cli(
	args: string[],
	options: {
		/** Written to <dir>/config.yaml. `<wealthfolio>` in it becomes the address of `wf`. */
		config?: string;
		/** Over WF_SYNC_CONFIG=<dir>/config.yaml. `<dir>` works here and in `args` too. */
		env?: Record<string, string>;
		/** A new one unless given. */
		wf?: ReturnType<typeof fakeWealthfolio>;
		/** The process is asked to stop once a line contains this. */
		stopAt?: string;
		/** Servers of the world beside Wealthfolio, by host. */
		servers?: Record<string, FakeServer>;
		/** Before the command: the case gets the world, and the way to ask for a stop. */
		setup?: (world: FakeWorld, stop: () => void) => void;
		/** After the command, while <dir> is still there. */
		inspect?: (run: { dir: string; printed: string; listened: boolean }) => Promise<void> | void;
	} = {},
): Promise<Outcome> {
	const wf = options.wf ?? wealthfolio();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-cli-'));
	const inDir = (text: string) => text.replaceAll('<dir>', dir);
	const address = WEALTHFOLIO;
	const world = new FakeWorld({
		servers: { [new URL(address).host]: wf, ...options.servers },
	});
	try {
		if (options.config !== undefined) {
			await Bun.write(
				join(dir, 'config.yaml'),
				options.config.replaceAll('<wealthfolio>', address),
			);
		}
		const env: Record<string, string> = { WF_SYNC_CONFIG: join(dir, 'config.yaml') };
		for (const [name, value] of Object.entries(options.env ?? {})) env[name] = inDir(value);

		let stop: (() => void) | undefined;
		options.setup?.(world, () => stop?.());
		// Nothing waits in a fake world, so a daemon that never stops would spin: let it fail instead.
		const hook = world.beforeSleep;
		let pauses = 0;
		world.beforeSleep = (ms) => {
			if (++pauses > 20_000) throw new Error('the daemon did not stop');
			hook?.(ms);
		};

		let asked = false;
		const printed = { out: '', err: '' };
		const print =
			(stream: 'out' | 'err') =>
			(...data: unknown[]) => {
				printed[stream] += `${format(...data)}\n`;
				if (!asked && options.stopAt !== undefined && printed[stream].includes(options.stopAt)) {
					asked = true;
					stop?.();
				}
			};
		const host: Host = {
			env,
			out: print('out'),
			err: print('err'),
			onStop: (handler) => {
				stop = handler;
			},
		};
		const code = await main(args.map(inDir), world, host);
		await options.inspect?.({ dir, printed: printed.out, listened: stop !== undefined });

		const lines = (text: string) =>
			(text === '' ? [] : text.replace(/\n$/, '').split('\n')).map((line) =>
				// A log line has to carry its time: one without it is marked, so no expectation matches.
				(/^(DEBUG|INFO |WARN |ERROR) \[/.test(line)
					? `UNSTAMPED ${line}`
					: line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /, '')
				)
					.replaceAll(address, '<wealthfolio>')
					.replaceAll(dir, '<dir>'),
			);
		return { code, out: lines(printed.out), err: lines(printed.err) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const CASH = '{ id: cash, type: manual, name: Cash, cash: { USD: 300 } }';
/** One cannot be loaded, the other refuses before it asks the network. */
const BROKEN = ['{ id: broken, type: nope }', "{ id: tr, type: tron, address: '0x123' }"];

const config = ({ password = 'pw', connectors = [CASH], extra = '' } = {}) =>
	[
		`wealthfolio: { url: <wealthfolio>, password: ${password} }`,
		'state_file: state.json',
		extra,
		'connectors:',
		...connectors.map((c) => `  - ${c}`),
	].join('\n');

const USAGE =
	'Usage: wf-sync <run|daemon|dry-run|check|env|report <category>> [--config path] [--verbose]';
const LOGIN_REFUSED = 'HTTP 401 for /auth/login: {"error":"bad"}';
const CANNOT_LOAD =
	"ERROR [wf-sync] [broken] cannot load connector 'nope': Unknown connector type 'nope'. " +
	'Built-in: binance, okx, kraken, whitebit, ccxt, zerion, tron, bitcoin, monobank, manual. ' +
	'Plugins are referenced by path, e.g. ./my-bank.ts or ./my-bank.ts#MyBank';
const PLAN = ['', '■ Cash  [cash]  HOLDINGS USD', '    USD        300 (cash)'];
const WRITTEN = [
	'INFO  [wf-sync] Created Wealthfolio account "Cash" (HOLDINGS)',
	'INFO  [wf-sync] [cash] Cash: snapshot with 0 position(s), cash 300 USD',
	'INFO  [wf-sync] Done: 1 connector(s) ok, 1 account(s) written, 0 activit(ies) imported, crypto+USD ≈ $300',
];

describe('usage', () => {
	test('--help prints the usage', async () => {
		expect(await cli(['--help'])).toEqual({ code: 0, out: [USAGE], err: [] });
	});

	test('no command prints the usage and fails', async () => {
		expect(await cli([])).toEqual({ code: 1, out: [USAGE], err: [] });
	});

	test('an unknown command prints the usage and fails', async () => {
		expect(await cli(['sync'], { config: config() })).toEqual({ code: 1, out: [], err: [USAGE] });
	});

	test('an unknown option fails', async () => {
		const res = await cli(['run', '--nope'], { config: config() });
		expect(res.code).toBe(1);
		expect(res.out).toEqual([]);
		expect(res.err.join('\n')).toContain('--nope');
	});
});

describe('config', () => {
	test('a missing config is named, and --config wins over WF_SYNC_CONFIG', async () => {
		expect(await cli(['check', '--config', '<dir>/nope.yaml'], { config: config() })).toEqual({
			code: 1,
			out: [],
			err: ['Config file not found: <dir>/nope.yaml'],
		});
	});

	test('a variable the config needs and the environment lacks is named', async () => {
		expect(await cli(['check'], { config: config({ password: "'${WF_PASSWORD}'" }) })).toEqual({
			code: 1,
			out: [],
			err: ['Environment variable WF_PASSWORD is not set'],
		});
	});

	test('a variable the config needs comes from the environment of the host', async () => {
		const res = await cli(['check'], {
			config: config({ password: "'${WF_PASSWORD}'" }),
			env: { WF_PASSWORD: 'pw' },
		});
		expect(res.code).toBe(0);
		expect(res.err).toEqual([]);
	});
});

describe('env', () => {
	test('prints the names a config needs without having them', async () => {
		const res = await cli(['env'], {
			config: config({
				password: "'${WF_PASSWORD}'",
				connectors: ["{ id: cash, type: manual, proxy: '${PROXY_URL:-}' }"],
			}),
		});
		expect(res).toEqual({
			code: 0,
			out: ['WF_PASSWORD required', 'PROXY_URL optional'],
			err: [],
		});
	});

	test('a config without references prints nothing', async () => {
		expect(await cli(['env'], { config: 'wealthfolio: { url: <wealthfolio> }' })).toEqual({
			code: 0,
			out: [],
			err: [],
		});
	});

	test('a missing config is named', async () => {
		expect(await cli(['env'])).toEqual({
			code: 1,
			out: [],
			err: ['Config file not found: <dir>/config.yaml'],
		});
	});

	test('a config that is not YAML prints no names', async () => {
		const res = await cli(['env'], { config: "a: '${A}'\nconnectors: [" });
		expect(res.code).toBe(1);
		expect(res.out).toEqual([]);
		expect(res.err.join('\n')).toContain('Flow sequence');
	});
});

describe('check', () => {
	test('check asks Wealthfolio and every connector', async () => {
		expect(await cli(['check'], { config: config() })).toEqual({
			code: 0,
			out: [
				'INFO  [wf-sync] Wealthfolio OK (<wealthfolio>), 0 account(s)',
				'INFO  [wf-sync] [cash] OK — 1 account(s): Cash',
			],
			err: [],
		});
	});

	test('check goes on after each failure', async () => {
		const res = await cli(['check'], {
			config: config({ password: 'wrong', connectors: [...BROKEN, CASH] }),
		});
		expect(res).toEqual({
			code: 2,
			out: ['INFO  [wf-sync] [cash] OK — 1 account(s): Cash'],
			err: [
				`ERROR [wf-sync] Wealthfolio: ${LOGIN_REFUSED}`,
				CANNOT_LOAD,
				'ERROR [wf-sync] [tr] [tr] invalid TRON address: 0x123',
			],
		});
	});

	test('one failure is enough for check to fail, whichever it is', async () => {
		const login = await cli(['check'], { config: config({ password: 'wrong' }) });
		expect(login.code).toBe(2);
		for (const connector of BROKEN) {
			const res = await cli(['check'], { config: config({ connectors: [connector] }) });
			expect(res.code).toBe(2);
		}
	});
});

describe('run', () => {
	test('run writes a pass and says what it did', async () => {
		const wf = wealthfolio();
		expect(await cli(['run'], { config: config(), wf })).toEqual({
			code: 0,
			out: WRITTEN,
			err: [],
		});
		expect(wf.db.snapshots).toEqual([
			{ accountId: 'acc1', holdings: [], cashBalances: { USD: '300' } },
		]);
	});

	test('run fails when a connector failed, and writes the others', async () => {
		const wf = wealthfolio();
		const res = await cli(['run'], { config: config({ connectors: [...BROKEN, CASH] }), wf });
		expect(res.code).toBe(2);
		expect(res.out.at(-1)).toBe(`${WRITTEN.at(-1)}; failed: broken, tr`);
		expect(res.err).toEqual([
			CANNOT_LOAD,
			'ERROR [wf-sync] [tr] fetch failed: [tr] invalid TRON address: 0x123',
		]);
		expect(wf.db.snapshots).toHaveLength(1);
	});

	test('a warning is written where errors are', async () => {
		const wf = wealthfolio();
		wf.db.settings = {};
		expect(await cli(['run'], { config: config(), wf })).toEqual({
			code: 0,
			out: WRITTEN,
			err: [
				'WARN  [wf-sync] Wealthfolio had no base currency; set it to USD (base_currency in config)',
			],
		});
	});

	test('a pass that could not log in fails', async () => {
		expect(await cli(['run'], { config: config({ password: 'wrong' }) })).toEqual({
			code: 1,
			out: [],
			err: [LOGIN_REFUSED],
		});
	});
});

describe('dry-run', () => {
	const DONE =
		'INFO  [wf-sync] Done: 1 connector(s) ok, 0 account(s) written, 0 activit(ies) imported, crypto+USD ≈ $300';

	test('dry-run prints the plan and asks Wealthfolio nothing', async () => {
		const wf = wealthfolio();
		expect(await cli(['dry-run'], { config: config(), wf })).toEqual({
			code: 0,
			out: [...PLAN, DONE],
			err: [],
		});
		expect(wf.calls).toEqual([]);
	});

	test('dry-run fails when a connector failed', async () => {
		const res = await cli(['dry-run'], { config: config({ connectors: [...BROKEN, CASH] }) });
		expect(res).toEqual({
			code: 2,
			out: [...PLAN, `${DONE}; failed: broken, tr`],
			err: [CANNOT_LOAD, 'ERROR [wf-sync] [tr] fetch failed: [tr] invalid TRON address: 0x123'],
		});
	});
});

describe('report', () => {
	const categories = [
		{ id: 'cat_bills', name: 'Bills', parentId: null },
		{ id: 'cat_bills_software', name: 'Software', parentId: 'cat_bills' },
	];

	test('report needs a category', async () => {
		expect(await cli(['report'], { config: config() })).toEqual({
			code: 1,
			out: [],
			err: [USAGE],
		});
	});

	test('report prints the table', async () => {
		const wf = wealthfolio();
		const now = NOW.toISOString();
		wf.db.categories = categories;
		wf.db.rules = [{ id: 'rule', pattern: 'licence', categoryId: 'cat_bills_software' }];
		wf.db.activities = [
			{
				accountId: 'enrolled-by-hand',
				activityType: 'WITHDRAWAL',
				activityDate: now,
				amount: '20',
				currency: 'USD',
				notes: 'licence',
			},
		];

		const res = await cli(['report', 'Bills'], { config: config(), wf });
		expect(res.code).toBe(0);
		expect(res.err).toEqual([]);
		expect(res.out[0]).toBe('Bills, by the month charged, in the currency charged');
		expect(res.out.slice(1).map((line) => line.trim().split(/\s{2,}/))).toEqual([
			[now.slice(0, 7), 'Total'],
			['Software', 'USD', '20.00', '20.00'],
			['Total', 'USD', '20.00', '20.00'],
		]);
	});

	test('report of a category Wealthfolio lacks fails', async () => {
		const wf = wealthfolio();
		wf.db.categories = categories;
		expect(await cli(['report', 'Nope'], { config: config(), wf })).toEqual({
			code: 1,
			out: [],
			err: ['No top-level category "Nope". There are: Bills'],
		});
	});
});

describe('log level', () => {
	test('--verbose shows debug lines, over LOG_LEVEL', async () => {
		// Half a dollar of a stablecoin is dust, and needs no price from the network.
		const dust =
			'{ id: cash, type: manual, name: Cash, cash: { USD: 300 }, positions: { USDT: 0.5 } }';
		const res = await cli(['run', '--verbose'], {
			config: config({ connectors: [dust], extra: 'stablecoins_as_cash: false' }),
			env: { LOG_LEVEL: 'error' },
		});
		expect(res.code).toBe(0);
		expect(res.out).toContain('DEBUG [wf-sync] Cash: dust 0.5 USDT (~$0.50) skipped');
		expect(res.out).toContain(WRITTEN.at(-1)!);
	});

	test('a LOG_LEVEL that names no level is info', async () => {
		for (const LOG_LEVEL of ['loud', 'toString']) {
			const dust =
				'{ id: cash, type: manual, name: Cash, cash: { USD: 300 }, positions: { USDT: 0.5 } }';
			const res = await cli(['run'], {
				config: config({ connectors: [dust], extra: 'stablecoins_as_cash: false' }),
				env: { LOG_LEVEL },
			});
			expect(res.out.filter((line) => line.startsWith('DEBUG'))).toEqual([]);
			expect(res.out).toContain(WRITTEN.at(-1)!);
		}
	});

	test('a part of the program logs at the level of the command', async () => {
		const res = await cli(['check', '--verbose'], { config: config({ password: "''" }) });
		expect(res.out).toContain(
			'DEBUG [wf-sync:wealthfolio] No password configured; auth status: {"requiresPassword":true}',
		);
	});

	test('LOG_LEVEL hides what is below it', async () => {
		expect(await cli(['run'], { config: config(), env: { LOG_LEVEL: 'error' } })).toEqual({
			code: 0,
			out: [],
			err: [],
		});
	});
});

/** A TRON wallet with a well-formed address, and the two servers a pass over it asks. */
const TRON = `{ id: tr, type: tron, address: 'T${'1'.repeat(33)}' }`;
const tronServers = () => ({
	'api.trongrid.io': fakeServer(() => json({ success: true, data: [{ balance: 5_000_000 }] })),
	'coins.llama.fi': fakeServer(() =>
		json({ coins: { 'coingecko:tron': { price: 0.25, confidence: 0.99 } } }),
	),
});

describe('the world of a command', () => {
	test('every command reaches the network through the world it was given', async () => {
		const asked: Record<string, [number, number, number]> = {};
		for (const command of ['check', 'dry-run', 'run']) {
			const servers = tronServers();
			const res = await cli([command], { config: config({ connectors: [TRON] }), servers });
			asked[command] = [
				res.code,
				servers['api.trongrid.io'].calls.length,
				servers['coins.llama.fi'].calls.length,
			];
		}
		// The exit code, the requests to TronGrid, the requests to DefiLlama.
		expect(asked).toEqual({ check: [0, 1, 0], 'dry-run': [0, 1, 1], run: [0, 1, 1] });
	});

	test('the clock of a pass is the clock of the world', async () => {
		let createdAt: unknown;
		const res = await cli(['run'], {
			config: config({ connectors: [TRON] }),
			servers: tronServers(),
			inspect: async ({ dir }) => {
				createdAt = (await Bun.file(join(dir, 'state.json')).json()).assets.TRX.createdAt;
			},
		});
		expect(res.code).toBe(0);
		expect(createdAt).toBe(NOW.getTime());
	});

	test("the report counts its months up to the world's now", async () => {
		const wf = wealthfolio();
		wf.db.categories = [{ id: 'cat_bills', name: 'Bills', parentId: null }];
		wf.db.rules = [{ id: 'rule', pattern: 'licence', categoryId: 'cat_bills' }];
		wf.db.activities = [
			{
				accountId: 'enrolled-by-hand',
				activityType: 'WITHDRAWAL',
				activityDate: '2027-12-05T00:00:00.000Z',
				amount: '20',
				currency: 'USD',
				notes: 'licence',
			},
		];

		const res = await cli(['report', 'Bills'], { config: config(), wf });
		expect(res.code).toBe(0);
		expect(res.out[1]!.trim().split(/\s{2,}/)).toEqual(['2027-12', '2028-01', 'Total']);
	});

	test('a log line carries the time of the world', async () => {
		let stamped: string[] = [];
		await cli(['run'], {
			config: config(),
			inspect: ({ printed }) => {
				stamped = printed.split('\n').filter((line) => line.includes('Done:'));
			},
		});
		expect(stamped).toEqual([
			expect.stringMatching(/^2028-01-15T12:00:00\.000Z INFO {2}\[wf-sync\] Done:/),
		]);
	});
});

/** Runs the daemon on a world where only the login takes time, and says when each pass began. */
async function daemon(options: {
	connectors?: string[];
	/** What a pass takes. */
	passMinutes?: number;
	/** Asks to stop while this pass logs in, counted from 1. */
	stopAtPass?: number;
	/** Asks to stop this many minutes into a pause. */
	stopInPause?: number;
	/** The login of the first pass is refused. */
	firstLoginFails?: boolean;
}) {
	const wf = wealthfolio();
	const answer = wf.answer;
	/** When each pass logged in, in minutes from the start. */
	const starts: number[] = [];
	let world!: FakeWorld;
	let stop!: () => void;
	let stoppedAt = 0;
	const ask = () => {
		stoppedAt = world.time.getTime();
		stop();
	};
	const timed = {
		...wf,
		answer: async (req: Request) => {
			if (!req.url.endsWith('/auth/login')) return answer(req);
			starts.push((world.time.getTime() - NOW.getTime()) / 60_000);
			world.time = new Date(world.time.getTime() + (options.passMinutes ?? 0) * 60_000);
			if (starts.length === options.stopAtPass) ask();
			if (starts.length === 1 && options.firstLoginFails) return json({ error: 'down' }, 500);
			return answer(req);
		},
	};

	let paused = 0;
	const res = await cli(['daemon'], {
		config: config({ connectors: options.connectors }),
		wf: timed,
		setup: (w, s) => {
			world = w;
			stop = s;
			world.beforeSleep = (ms) => {
				paused += ms;
				if (paused === (options.stopInPause ?? 0) * 60_000) ask();
			};
		},
	});
	return { ...res, wf, starts, sinceStop: world.time.getTime() - stoppedAt };
}

const STARTED = 'INFO  [wf-sync] Daemon started, interval 60 min';
const STOPPING = 'INFO  [wf-sync] Stopping after the current run…';

describe('the daemon', () => {
	test('a pass starts every interval, counted from the start of the one before', async () => {
		const res = await daemon({ passMinutes: 5, stopAtPass: 3 });
		expect(res.starts).toEqual([0, 60, 120]);
	});

	test('a pass longer than the interval is followed by a pause of ten seconds', async () => {
		const res = await daemon({ passMinutes: 90, stopAtPass: 2 });
		expect(res.starts).toHaveLength(2);
		expect(res.starts[1]).toBeCloseTo(90 + 10 / 60, 6);
	});

	test('a pass that failed does not stop the daemon', async () => {
		const res = await daemon({ firstLoginFails: true, stopAtPass: 2 });
		expect(res.code).toBe(0);
		expect(res.err).toEqual([
			'ERROR [wf-sync] Run failed: HTTP 500 for /auth/login: {"error":"down"}',
		]);
		expect(res.out).toEqual([STARTED, STOPPING, ...WRITTEN]);
		expect(res.starts).toEqual([0, 60]);
	});

	test('a stop in the middle of a pass lets it finish', async () => {
		const res = await daemon({ stopAtPass: 1 });
		expect(res.code).toBe(0);
		expect(res.out).toEqual([STARTED, STOPPING, ...WRITTEN]);
		expect(res.starts).toEqual([0]);
	});

	test('a stop during the pause ends it within a second', async () => {
		const res = await daemon({ stopInPause: 10 });
		expect(res.code).toBe(0);
		expect(res.out).toEqual([STARTED, ...WRITTEN, STOPPING]);
		expect(res.starts).toEqual([0]);
		expect(res.sinceStop).toBeLessThanOrEqual(1000);
	});

	test('each pass loads the connectors anew and keeps the state', async () => {
		const res = await daemon({ connectors: [CASH, BROKEN[0]!], stopAtPass: 2 });
		expect(res.code).toBe(0);
		expect(res.err).toEqual([CANNOT_LOAD, CANNOT_LOAD]);
		expect(res.starts).toEqual([0, 60]);
		expect(res.wf.db.accounts).toHaveLength(1);
	});

	test('only the daemon listens for a stop', async () => {
		const listening: string[] = [];
		for (const command of ['--help', 'check', 'run', 'dry-run', 'report']) {
			await cli([command], {
				config: config(),
				inspect: ({ listened }) => {
					if (listened) listening.push(command);
				},
			});
		}
		expect(listening).toEqual([]);
	});

	test('the daemon stops after the current pass', async () => {
		expect(await cli(['daemon'], { config: config(), stopAt: 'Done:' })).toEqual({
			code: 0,
			out: [
				'INFO  [wf-sync] Daemon started, interval 60 min',
				...WRITTEN,
				'INFO  [wf-sync] Stopping after the current run…',
			],
			err: [],
		});
	});
});
