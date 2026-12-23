/** The record the daemon keeps of its last pass, and what `status` answers from it. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { type DaemonRecord, type PassRecord, writeRecord } from '../src/last-pass.ts';
import {
	BROKEN,
	CANNOT_LOAD,
	CASH,
	cli,
	config,
	daemon,
	type Outcome,
	STARTED,
	STOPPING,
	wealthfolio,
	WRITTEN,
} from './cli-fakes.ts';
import { NOW } from './fake-world.ts';

const recordFile = (dir: string) => join(dir, 'last-pass.json');
const recordText = (dir: string) => readFileSync(recordFile(dir), 'utf8');
const recordIn = (dir: string): DaemonRecord => JSON.parse(recordText(dir));

/** The time of the world `minutes` after its start. */
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();

/** What the daemon left in its record once it stopped. */
async function recordedBy(options: Parameters<typeof daemon>[0]): Promise<DaemonRecord> {
	let record!: DaemonRecord;
	await daemon({
		...options,
		inspect: (dir) => {
			record = recordIn(dir);
		},
	});
	return record;
}

describe('the record of the daemon', () => {
	test('the start of the daemon is recorded before its first pass', async () => {
		let seen: DaemonRecord | undefined;
		await daemon({
			stopAtPass: 1,
			atLogin: (_, dir) => {
				seen = recordIn(dir);
			},
		});
		expect(seen).toEqual({ version: 1, startedAt: at(0) });
	});

	test('a finished pass is recorded', async () => {
		expect(await recordedBy({ passMinutes: 5, stopAtPass: 1 })).toEqual({
			version: 1,
			startedAt: at(0),
			pass: { startedAt: at(0), finishedAt: at(5), ok: ['cash'], failed: [] },
		});
	});

	test('the record follows the latest pass and keeps the start of the daemon', async () => {
		expect(await recordedBy({ passMinutes: 5, stopAtPass: 2 })).toEqual({
			version: 1,
			startedAt: at(0),
			pass: { startedAt: at(60), finishedAt: at(65), ok: ['cash'], failed: [] },
		});
	});

	test('a failed connector is recorded with its error', async () => {
		const { pass } = await recordedBy({ connectors: [CASH, BROKEN[0]!], stopAtPass: 1 });
		expect(pass?.ok).toEqual(['cash']);
		expect(pass?.failed).toEqual([
			{ id: 'broken', error: CANNOT_LOAD.slice(CANNOT_LOAD.indexOf('Unknown connector type')) },
		]);
	});

	test('a pass that broke off is recorded', async () => {
		const { pass } = await recordedBy({ firstLoginFails: true, passMinutes: 5, stopAtPass: 1 });
		expect(pass).toEqual({
			startedAt: at(0),
			finishedAt: at(5),
			ok: [],
			failed: [],
			error: 'HTTP 500 for /auth/login: {"error":"down"}',
		});
	});

	test('a new daemon forgets the pass of the one before', async () => {
		let seen: DaemonRecord | undefined;
		await daemon({
			stopAtPass: 1,
			before: (dir) =>
				writeRecord(recordFile(dir), {
					version: 1,
					startedAt: at(-600),
					pass: { startedAt: at(-590), finishedAt: at(-580), ok: ['old'], failed: [] },
				}),
			atLogin: (_, dir) => {
				seen = recordIn(dir);
			},
		});
		expect(seen).toEqual({ version: 1, startedAt: at(0) });
	});

	test('a daemon that dies on its state file still forgets the pass of the one before', async () => {
		let record: DaemonRecord | undefined;
		const res = await daemon({
			before: (dir) => {
				writeRecord(recordFile(dir), {
					version: 1,
					startedAt: at(-600),
					pass: { startedAt: at(-590), finishedAt: at(-580), ok: ['old'], failed: [] },
				});
				writeFileSync(join(dir, 'state.json'), '{broken');
			},
			inspect: (dir) => {
				record = recordIn(dir);
			},
		});
		expect(res.code).toBe(1);
		expect(res.starts).toEqual([]);
		expect(record).toEqual({ version: 1, startedAt: at(0) });
	});

	test('the record holds no sums', async () => {
		let text = '';
		await daemon({
			stopAtPass: 1,
			inspect: (dir) => {
				text = recordText(dir);
			},
		});
		expect(text).toContain('"cash"');
		expect(text).not.toContain('300');
	});

	test('a record that cannot be written is a warning', async () => {
		const res = await daemon({
			stopAtPass: 2,
			before: (dir) => mkdirSync(recordFile(dir)),
		});
		expect(res.code).toBe(0);
		expect(res.starts).toEqual([0, 60]);
		expect(res.out).toEqual([
			STARTED,
			...WRITTEN,
			STOPPING,
			expect.any(String),
			expect.any(String),
		]);
		// At the start and after each of the two passes.
		const warning = expect.stringMatching(
			/^WARN {2}\[wf-sync\] Cannot write <dir>\/last-pass\.json: /,
		);
		expect(res.err).toEqual([warning, warning, warning]);
	});

	test('only the daemon keeps a record', async () => {
		const kept: string[] = [];
		for (const command of ['run', 'dry-run', 'check']) {
			const res = await cli([command], {
				config: config(),
				inspect: ({ dir }) => {
					if (existsSync(recordFile(dir))) kept.push(command);
				},
			});
			expect(res.code).toBe(0);
		}
		expect(kept).toEqual([]);
	});
});

describe('status', () => {
	const pass = (over: Partial<PassRecord> = {}): DaemonRecord => ({
		version: 1,
		startedAt: at(0),
		pass: { startedAt: at(0), finishedAt: at(0), ok: ['cash'], failed: [], ...over },
	});

	/** Runs `status` over a record, with the clock of the world `later` minutes on. */
	async function status(
		record: DaemonRecord | undefined,
		options: {
			args?: string[];
			config?: string;
			later?: number;
			wf?: ReturnType<typeof wealthfolio>;
			/** Written over <dir>/state.json. */
			state?: string;
		} = {},
	): Promise<Outcome> {
		return cli(['status', ...(options.args ?? [])], {
			config: options.config ?? config(),
			wf: options.wf,
			setup: (world, _, dir) => {
				world.time = new Date(at(options.later ?? 0));
				if (record) writeRecord(recordFile(dir), record);
				if (options.state !== undefined) writeFileSync(join(dir, 'state.json'), options.state);
			},
		});
	}

	const FINE = { code: 0, out: [`Last pass finished ${at(0)}: 1 connector(s) ok`], err: [] };

	test('a pass without failures is 0', async () => {
		expect(await status(pass())).toEqual(FINE);
	});

	test('a failed connector is 2, one line each', async () => {
		expect(await status(pass({ failed: [{ id: 'kraken', error: 'HTTP 429' }] }))).toEqual({
			code: 2,
			out: [`Last pass finished ${at(0)}: 1 connector(s) ok, 1 failed`, '  kraken: HTTP 429'],
			err: [],
		});
	});

	test('no finished pass yet is 3', async () => {
		expect(await status({ version: 1, startedAt: at(0) })).toEqual({
			code: 3,
			out: [`No finished pass yet that began at ${at(0)} or later`],
			err: [],
		});
	});

	test('a pass that broke off is 1', async () => {
		expect(await status(pass({ ok: [], error: 'HTTP 401' }))).toEqual({
			code: 1,
			out: [`Last pass finished ${at(0)}: broke off: HTTP 401`],
			err: [],
		});
	});

	test('--since takes a time with nanoseconds', async () => {
		const args = ['--since', '2028-01-15T12:00:00.000000001Z'];
		expect(await status(pass(), { args })).toEqual(FINE);
	});

	test('a pass that began before --since is answered with 3', async () => {
		expect(await status(pass(), { args: ['--since', at(1)] })).toEqual({
			code: 3,
			out: [`No finished pass yet that began at ${at(1)} or later`],
			err: [],
		});
	});

	test('a --since that is not a time is refused', async () => {
		for (const since of ['вчера', '']) {
			expect(await status(pass(), { args: ['--since', since] })).toEqual({
				code: 1,
				out: [],
				err: [`--since is not a time: ${since}`],
			});
		}
	});

	test('no record is named', async () => {
		expect(await status(undefined)).toEqual({
			code: 1,
			out: [],
			err: [expect.stringMatching(/^Cannot read <dir>\/last-pass\.json: ENOENT/)],
		});
	});

	test('a variable the config needs and the environment lacks is named', async () => {
		expect(await status(pass(), { config: config({ password: "'${WF_PASSWORD}'" }) })).toEqual({
			code: 1,
			out: [],
			err: ['Environment variable WF_PASSWORD is not set'],
		});
	});

	test('a broken state file does not change the answer', async () => {
		expect(await status(pass(), { state: 'not json' })).toEqual(FINE);
	});

	test('status asks Wealthfolio nothing', async () => {
		const wf = wealthfolio();
		expect(await status(pass(), { wf })).toEqual(FINE);
		expect(wf.calls).toEqual([]);
	});

	test('the limit of an overdue pass follows the interval of the config', async () => {
		const options = { config: config({ extra: 'interval_minutes: 5' }) };
		expect(await status(pass(), { ...options, later: 64 })).toEqual(FINE);
		expect(await status(pass(), { ...options, later: 66 })).toEqual({
			code: 1,
			out: [`Pass overdue: the last pass finished ${at(0)}, the limit is 65 min`],
			err: [],
		});
	});
});
