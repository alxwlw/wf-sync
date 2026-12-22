/** The commands of wf-sync from the outside: what each prints and the code it ends with. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';

import { fakeWealthfolio } from './wealthfolio-server.ts';

const CLI = join(import.meta.dir, '../src/cli.ts');
const DEADLINE_MS = 20_000;
setDefaultTimeout(DEADLINE_MS + 10_000);

interface Outcome {
	code: number;
	/** Lines, log lines without their time. `<wealthfolio>` and `<dir>` stand for the address and the directory of the case. */
	out: string[];
	err: string[];
}

const servers: ReturnType<typeof fakeWealthfolio>[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.stop();
});

function wealthfolio(): ReturnType<typeof fakeWealthfolio> {
	const wf = fakeWealthfolio();
	servers.push(wf);
	return wf;
}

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
	} = {},
): Promise<Outcome> {
	const wf = options.wf ?? wealthfolio();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-cli-'));
	const inDir = (text: string) => text.replaceAll('<dir>', dir);
	try {
		if (options.config !== undefined) {
			await Bun.write(join(dir, 'config.yaml'), options.config.replaceAll('<wealthfolio>', wf.url));
		}
		const env: Record<string, string> = {
			PATH: process.env.PATH ?? '',
			HOME: process.env.HOME ?? '',
			WF_SYNC_CONFIG: join(dir, 'config.yaml'),
		};
		for (const [name, value] of Object.entries(options.env ?? {})) env[name] = inDir(value);

		const child = Bun.spawn([process.execPath, CLI, ...args.map(inDir)], {
			cwd: dir,
			env,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		let expired = false;
		const deadline = setTimeout(() => {
			expired = true;
			child.kill('SIGKILL');
		}, DEADLINE_MS);

		let asked = false;
		const read = async (stream: ReadableStream<Uint8Array>) => {
			const decoder = new TextDecoder();
			let text = '';
			for await (const chunk of stream) {
				text += decoder.decode(chunk, { stream: true });
				if (!asked && options.stopAt !== undefined && text.includes(options.stopAt)) {
					asked = true;
					child.kill('SIGTERM');
				}
			}
			return text;
		};
		const [out, err, code] = await Promise.all([
			read(child.stdout),
			read(child.stderr),
			child.exited,
		]);
		clearTimeout(deadline);
		if (expired) throw new Error(`wf-sync ${args.join(' ')} did not exit in ${DEADLINE_MS} ms`);

		const lines = (text: string) =>
			(text === '' ? [] : text.replace(/\n$/, '').split('\n')).map((line) =>
				// A log line has to carry its time: one without it is marked, so no expectation matches.
				(/^(DEBUG|INFO |WARN |ERROR) \[/.test(line)
					? `UNSTAMPED ${line}`
					: line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /, '')
				)
					.replaceAll(wf.url, '<wealthfolio>')
					.replaceAll(dir, '<dir>'),
			);
		return { code, out: lines(out), err: lines(err) };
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
	'Usage: wf-sync <run|daemon|dry-run|check|report <category>> [--config path] [--verbose]';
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
		const now = new Date().toISOString();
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

	test('LOG_LEVEL hides what is below it', async () => {
		expect(await cli(['run'], { config: config(), env: { LOG_LEVEL: 'error' } })).toEqual({
			code: 0,
			out: [],
			err: [],
		});
	});
});

describe('daemon', () => {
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
