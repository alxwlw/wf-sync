/** The daemon's record of its last pass, and what `status` answers about it. */

import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import {
	type DaemonRecord,
	lastPassAnswer,
	lastPassPath,
	type PassRecord,
	readRecord,
	writeRecord,
} from '../src/last-pass.ts';

const T = '2028-01-15T12:00:00.000Z';
const FINISHED = '2028-01-15T12:07:00.000Z';

const pass: PassRecord = { startedAt: T, finishedAt: FINISHED, ok: ['cash'], failed: [] };

const record = (changed: Partial<PassRecord> = {}): DaemonRecord => ({
	version: 1,
	startedAt: T,
	pass: { ...pass, ...changed },
});

const noPass: DaemonRecord = { version: 1, startedAt: T };

const minutes = (from: string, n: number, ms = 0): Date =>
	new Date(Date.parse(from) + n * 60_000 + ms);

/** Interval 180, so a pass is overdue after 240 minutes. */
const answer = (r: DaemonRecord, now = minutes(FINISHED, 1), since?: Date) =>
	lastPassAnswer(r, { now, since, intervalMinutes: 180 });

const failed = [{ id: 'kraken', error: 'HTTP 429' }];

describe('lastPassAnswer', () => {
	test('a pass without failures', () => {
		expect(answer(record())).toEqual({
			code: 0,
			lines: [`Last pass finished ${FINISHED}: 1 connector(s) ok`],
		});
	});

	test('a failed connector is named with its error', () => {
		expect(answer(record({ ok: ['cash', 'bank', 'wallet'], failed }))).toEqual({
			code: 2,
			lines: [`Last pass finished ${FINISHED}: 3 connector(s) ok, 1 failed`, '  kraken: HTTP 429'],
		});
	});

	test('every failed connector has its own line', () => {
		const two = [...failed, { id: 'bank', error: 'timed out' }];

		expect(answer(record({ failed: two }))).toEqual({
			code: 2,
			lines: [
				`Last pass finished ${FINISHED}: 1 connector(s) ok, 2 failed`,
				'  kraken: HTTP 429',
				'  bank: timed out',
			],
		});
	});

	test('an error of several lines takes one', () => {
		const got = answer(record({ failed: [{ id: 'kraken', error: 'a\n  b' }] }));
		expect(got.lines[1]).toBe('  kraken: a b');
	});

	test('a pass that broke off', () => {
		expect(answer(record({ error: 'HTTP 401', ok: [] }))).toEqual({
			code: 1,
			lines: [`Last pass finished ${FINISHED}: broke off: HTTP 401`],
		});
	});

	test('the error of a broken off pass takes one line', () => {
		expect(answer(record({ error: 'a\n  b', ok: [] })).lines).toEqual([
			`Last pass finished ${FINISHED}: broke off: a b`,
		]);
	});

	test('a pass that broke off with an empty message is still broken off', () => {
		expect(answer(record({ error: '', ok: [] })).code).toBe(1);
	});

	test('a pass that broke off wins over a failed connector', () => {
		expect(answer(record({ error: 'HTTP 401', ok: [], failed })).code).toBe(1);
	});

	test('no pass yet', () => {
		expect(answer(noPass, minutes(T, 5))).toEqual({
			code: 3,
			lines: [`No finished pass yet that began at ${T} or later`],
		});
	});

	test('240 minutes after the pass are in time', () => {
		expect(answer(record(), minutes(FINISHED, 240)).code).toBe(0);
		expect(answer(record(), minutes(FINISHED, 240, 1)).code).toBe(1);
	});

	test('a minute later the pass is overdue', () => {
		expect(answer(record(), minutes(FINISHED, 241))).toEqual({
			code: 1,
			lines: [`Pass overdue: the last pass finished ${FINISHED}, the limit is 240 min`],
		});
	});

	test('a first pass is overdue from the start of the daemon', () => {
		expect(answer(noPass, minutes(T, 241))).toEqual({
			code: 1,
			lines: [`Pass overdue: no pass since the daemon started ${T}, the limit is 240 min`],
		});
	});

	test('overdue wins over a failed connector', () => {
		const got = answer(record({ failed }), minutes(FINISHED, 241));
		expect(got.code).toBe(1);
		expect(got.lines[0]).toStartWith('Pass overdue:');
	});

	test('since does not move the deadline', () => {
		expect(answer(record(), minutes(FINISHED, 241), minutes(FINISHED, 240)).code).toBe(1);
		expect(answer(noPass, minutes(T, 241), minutes(T, 240)).code).toBe(1);
	});

	test('a pass that began at since counts', () => {
		expect(answer(record(), undefined, new Date(T)).code).toBe(0);
	});

	test('since is compared with the start of the pass, not of the daemon', () => {
		const later = record({
			startedAt: minutes(T, 10).toISOString(),
			finishedAt: minutes(T, 17).toISOString(),
		});

		expect(answer(later, minutes(T, 18), minutes(T, 5)).code).toBe(0);
	});

	test('a pass that began before since does not', () => {
		expect(answer(record(), undefined, minutes(T, 0, 1))).toEqual({
			code: 3,
			lines: ['No finished pass yet that began at 2028-01-15T12:00:00.001Z or later'],
		});
	});

	test('a pass that broke off before since does not count', () => {
		expect(answer(record({ error: 'HTTP 401' }), undefined, minutes(T, 0, 1)).code).toBe(3);
	});
});

describe('the record', () => {
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-last-pass-'));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test('is read back as written, in a directory that did not exist', () => {
		const path = join(dir, 'fresh', 'last-pass.json');
		const written = record({ failed, error: 'HTTP 401' });
		writeRecord(path, written);

		expect(readRecord(path)).toEqual(written);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readdirSync(join(dir, 'fresh'))).toEqual(['last-pass.json']);
	});

	test.each([
		['missing', undefined, 'ENOENT'],
		['empty', '', 'JSON'],
		['cut short', '{"version":1', 'JSON'],
		['of another version', '{"version":2}', 'not a version 1 record'],
		['not an object', 'null', 'not a version 1 record'],
	])('a file that is %s is refused with its path', (name, content, reason) => {
		const path = join(dir, `${name}.json`);
		if (content !== undefined) writeFileSync(path, content);

		expect(() => readRecord(path)).toThrow(`Cannot read ${path}: `);
		expect(() => readRecord(path)).toThrow(reason);
	});

	test('keeps what made a file unreadable as the cause', () => {
		expect(() => readRecord(join(dir, 'absent.json'))).toThrow(
			expect.objectContaining({ cause: expect.objectContaining({ code: 'ENOENT' }) }),
		);
	});

	test('lies next to the state file', () => {
		expect(lastPassPath('/x/state.json')).toBe('/x/last-pass.json');
	});
});
