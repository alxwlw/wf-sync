/** What the tests of the commands share: one command, or the daemon, run through `main` in a fake world. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format } from 'node:util';

import { type Host, main } from '../src/cli.ts';
import { type FakeServer, FakeWorld, NOW } from './fake-world.ts';
import { json } from './helpers.ts';
import { fakeWealthfolio, WEALTHFOLIO } from './wealthfolio-server.ts';

export interface Outcome {
	code: number;
	/** Lines, log lines without their time. `<wealthfolio>` and `<dir>` stand for the address and the directory of the case. */
	out: string[];
	err: string[];
}

export const wealthfolio = fakeWealthfolio;

/** Runs one command of wf-sync to its end. */
export async function cli(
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
		/** Before the command: the case gets the world, the way to ask for a stop, and <dir>. */
		setup?: (world: FakeWorld, stop: () => void, dir: string) => void;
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
		options.setup?.(world, () => stop?.(), dir);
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

export const CASH = '{ id: cash, type: manual, name: Cash, cash: { USD: 300 } }';
/** One cannot be loaded, the other refuses before it asks the network. */
export const BROKEN = ['{ id: broken, type: nope }', "{ id: tr, type: tron, address: '0x123' }"];

export const config = ({ password = 'pw', connectors = [CASH], extra = '' } = {}) =>
	[
		`wealthfolio: { url: <wealthfolio>, password: ${password} }`,
		'state_file: state.json',
		extra,
		'connectors:',
		...connectors.map((c) => `  - ${c}`),
	].join('\n');

export const CANNOT_LOAD =
	"ERROR [wf-sync] [broken] cannot load connector 'nope': Unknown connector type 'nope'. " +
	'Built-in: binance, okx, kraken, whitebit, ccxt, zerion, tron, bitcoin, monobank, manual. ' +
	'Plugins are referenced by path, e.g. ./my-bank.ts or ./my-bank.ts#MyBank';
export const WRITTEN = [
	'INFO  [wf-sync] Created Wealthfolio account "Cash" (HOLDINGS)',
	'INFO  [wf-sync] [cash] Cash: snapshot with 0 position(s), cash 300 USD',
	'INFO  [wf-sync] Done: 1 connector(s) ok, 1 account(s) written, 0 activit(ies) imported, crypto+USD ≈ $300',
];

export const STARTED = 'INFO  [wf-sync] Daemon started, interval 60 min';
export const STOPPING = 'INFO  [wf-sync] Stopping after the current run…';

/** Runs the daemon on a world where only the login takes time, and says when each pass began. */
export async function daemon(options: {
	connectors?: string[];
	/** What a pass takes. */
	passMinutes?: number;
	/** Asks to stop while this pass logs in, counted from 1. */
	stopAtPass?: number;
	/** Asks to stop this many minutes into a pause. */
	stopInPause?: number;
	/** The login of the first pass is refused. */
	firstLoginFails?: boolean;
	/** Before the daemon starts. */
	before?: (dir: string) => void;
	/** As a pass logs in, counted from 1. */
	atLogin?: (pass: number, dir: string) => void;
	/** After the daemon stopped, while <dir> is still there. */
	inspect?: (dir: string) => void;
}) {
	const wf = wealthfolio();
	const answer = wf.answer;
	/** When each pass logged in, in minutes from the start. */
	const starts: number[] = [];
	let world!: FakeWorld;
	let stop!: () => void;
	let stoppedAt = 0;
	let dir = '';
	const ask = () => {
		stoppedAt = world.time.getTime();
		stop();
	};
	const timed = {
		...wf,
		answer: async (req: Request) => {
			if (!req.url.endsWith('/auth/login')) return answer(req);
			starts.push((world.time.getTime() - NOW.getTime()) / 60_000);
			options.atLogin?.(starts.length, dir);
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
		setup: (w, s, d) => {
			world = w;
			stop = s;
			dir = d;
			options.before?.(d);
			world.beforeSleep = (ms) => {
				paused += ms;
				if (paused === (options.stopInPause ?? 0) * 60_000) ask();
			};
		},
		inspect: (run) => options.inspect?.(run.dir),
	});
	return { ...res, wf, starts, sinceStop: world.time.getTime() - stoppedAt };
}
