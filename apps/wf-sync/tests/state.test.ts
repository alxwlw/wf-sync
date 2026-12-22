import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	existsSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import { State } from '../src/state.ts';

const dir = mkdtempSync(join(tmpdir(), 'wfsync-state-'));
let files = 0;
/** A state file of its own for every call, written with `content` unless it is omitted. */
function stateFile(content?: string): string {
	const file = join(dir, `${++files}.json`);
	if (content !== undefined) writeFileSync(file, content);
	return file;
}

const v1 = {
	accounts: { 'bank:card': 'acc1' },
	assets: { BTC: { id: 'as1', mode: 'MARKET', createdAt: 5 } },
	connectors: {
		bank: {
			cursors: { card: 1700 },
			lastCallAt: 42,
			books: { 'bank:card': { ids: { a: 1600 }, balance: '900' }, 'bank:new': { ids: {} } },
			spendingAccounts: { acc1: true },
			spendingRules: '123',
		},
		broker: {
			books: { 'broker:main': { ids: { z: 1800 }, balance: '-15' } },
			spendingAccounts: { acc2: true },
			spendingRules: '456',
		},
	},
};

const migratedBooks = {
	'bank:card': { ids: { a: 1600 }, balance: '900', nextAdjustment: 1 },
	'broker:main': { ids: { z: 1800 }, balance: '-15', nextAdjustment: 1 },
};

describe('state file', () => {
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("a version 1 file moves the engine's keys out of the connector", () => {
		const state = new State(stateFile(JSON.stringify(v1)));

		expect(state.books).toEqual(migratedBooks);
		expect(state.spending).toEqual({
			accounts: { acc1: true, acc2: true },
			rules: { bank: '123', broker: '456' },
		});
		expect(state.connector('broker')).toStrictEqual({});
		expect(state.connector('bank')).toStrictEqual({ cursors: { card: 1700 }, lastCallAt: 42 });
		expect(state.accounts).toEqual({ 'bank:card': 'acc1' });
		expect(state.assets).toEqual({ BTC: { id: 'as1', mode: 'MARKET', createdAt: 5 } });
	});

	test('a file that names version 1 is moved the same way', () => {
		const state = new State(stateFile(JSON.stringify({ version: 1, ...v1 })));

		expect(state.books).toEqual(migratedBooks);
	});

	test('the version 1 file is kept once, as state.json.v1', () => {
		const original = JSON.stringify(v1);
		const file = stateFile(original);
		const copy = `${file}.v1`;

		const state = new State(file);
		expect(existsSync(copy)).toBe(false);
		expect(readFileSync(file, 'utf8')).toBe(original);

		state.save();
		expect(readFileSync(copy, 'utf8')).toBe(original);
		expect(statSync(copy).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(2);
		// A copy removed by hand does not come back with the next save of the same run.
		rmSync(copy);
		state.save();
		expect(existsSync(copy)).toBe(false);

		writeFileSync(copy, original);
		writeFileSync(file, JSON.stringify({ connectors: { other: {} } }));
		new State(file).save();
		expect(readFileSync(copy, 'utf8')).toBe(original);
	});

	test('a copy that cannot be made stops the save and leaves the file alone', () => {
		const original = JSON.stringify(v1);
		const file = stateFile(original);
		// A directory where the copy is staged makes the write of the copy fail.
		const staging = `${file}.v1.tmp-${process.pid}`;
		mkdirSync(staging);
		const state = new State(file);

		expect(() => state.save()).toThrow();
		expect(() => state.save()).toThrow();
		expect(readFileSync(file, 'utf8')).toBe(original);
		expect(existsSync(`${file}.v1`)).toBe(false);
	});

	test('a version 2 file is read as it was saved', () => {
		const file = stateFile();
		const state = new State(file);
		state.accounts['p:1'] = 'acc1';
		state.books['p:1'] = { ids: { a: 1 }, balance: '5', nextAdjustment: 3 };
		state.spending.accounts.acc1 = true;
		state.spending.rules.p = '77';
		state.connector('p').cursor = 9;
		state.save();

		const read = new State(file);
		expect(read.accounts).toEqual({ 'p:1': 'acc1' });
		expect(read.books).toEqual({ 'p:1': { ids: { a: 1 }, balance: '5', nextAdjustment: 3 } });
		expect(read.spending).toEqual({ accounts: { acc1: true }, rules: { p: '77' } });
		expect(read.connector('p')).toEqual({ cursor: 9 });
		read.save();
		expect(existsSync(`${file}.v1`)).toBe(false);
	});

	test('a file of a newer version is refused and left alone', () => {
		const original = JSON.stringify({ version: 3 });
		const file = stateFile(original);

		expect(() => new State(file)).toThrow(
			`State file ${file} has version 3, this wf-sync reads up to 2`,
		);
		expect(readFileSync(file, 'utf8')).toBe(original);
	});

	for (const [name, content] of [
		['missing', undefined],
		['empty', ''],
		['bare', '{}'],
	] as const) {
		test(`a ${name} file starts empty`, () => {
			const state = new State(stateFile(content));

			expect(state.books).toEqual({});
			expect(state.spending).toEqual({ accounts: {}, rules: {} });
			state.save();
		});
	}

	test("a connector's own 'books' key does not touch the engine's", () => {
		const file = stateFile();
		const state = new State(file);
		state.connector('p').books = { x: 1 };
		state.books['p:1'] = { ids: {}, balance: '1', nextAdjustment: 1 };
		state.save();

		const read = new State(file);
		expect(read.connector('p')).toEqual({ books: { x: 1 } });
		expect(read.books).toEqual({ 'p:1': { ids: {}, balance: '1', nextAdjustment: 1 } });
	});
});
