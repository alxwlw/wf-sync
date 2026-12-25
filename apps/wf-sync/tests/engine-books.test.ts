import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';

import { SyncEngine } from '../src/engine.ts';
import type { CashTransaction } from '../src/models.ts';
import type { TransactionsAccount } from '../src/sdk.ts';
import { State } from '../src/state.ts';
import { enginePrices, makeConfig, StaticConnector } from './engine-fakes.ts';
import { FakeWorld, NOW } from './fake-world.ts';
import { ctx, quietLog } from './helpers.ts';
import { MemoryWealthfolio } from './memory-wealthfolio.ts';

const DAY = 86_400_000;
const daysFromNow = (days: number) => new Date(NOW.getTime() + days * DAY);

describe('the balance in Wealthfolio', () => {
	const wf = new MemoryWealthfolio();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-books-'));
	const config = makeConfig(dir);
	const log = quietLog;
	const world = new FakeWorld();

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	afterEach(() => {
		world.time = NOW;
	});
	const records = (key: string) => wf.entries.filter((x) => x.accountKey === key);
	const ids = (key: string) => records(key).map((x) => x.id);
	/** What the account holds in Wealthfolio: the records of wf-sync, added up. */
	const cash = (key: string) => records(key).reduce((sum, x) => sum + Number(x.amount), 0);
	/** One account with its own state file; each pass reads it anew, as after a restart. */
	const account = (key: string) => {
		const cfg = { ...config, stateFile: join(dir, `${key}.json`) };
		const connector = new StaticConnector(key, 'x', undefined, {}, ctx());
		return (source: Pick<TransactionsAccount, 'transactions' | 'currentBalance'>) => {
			connector.accounts = [{ key, name: key, currency: 'UAH', accountType: 'CASH', ...source }];
			return new SyncEngine(cfg, new State(cfg.stateFile), wf, enginePrices(), world, log).run([
				connector,
			]);
		};
	};
	const op = (id: string, hour: number, amount: string, balanceAfter: string): CashTransaction => ({
		id,
		time: new Date(Date.UTC(2026, 9, 1, hour)),
		amount,
		currency: 'UAH',
		balanceAfter,
	});

	test('follows the source when a balance comes back to an earlier value', async () => {
		const pass = account('back');
		const warn = spyOn(log, 'warn');
		for (const currentBalance of ['100', '50', '100', '50']) {
			const summary = await pass({ transactions: [], currentBalance });
			expect(summary.failed).toEqual([]);
		}

		// Every adjustment is announced, the opening balance is not.
		expect(warn.mock.calls.map(([m]) => m).filter((m) => m.startsWith('back:'))).toEqual(
			['-50', '50', '-50'].map(
				(drift) => `back: balance drift ${drift} UAH, adding an adjustment for review`,
			),
		);
		warn.mockRestore();
		expect(cash('back')).toBe(50);
		expect(ids('back')).toEqual(['opening', 'adj-1', 'adj-2', 'adj-3']);
	});

	test('a lost answer does not adjust twice', async () => {
		const pass = account('lost');
		const b = op('b', 11, '0', '850');
		await pass({ transactions: [op('a', 10, '-100', '900')] });
		wf.loseAnswerOnce();
		const failed = await pass({ transactions: [b] });
		expect(failed.failed.map((f) => f.id)).toEqual(['lost']);
		const retried = await pass({ transactions: [b, op('c', 12, '-20', '830')] });
		expect(retried.failed).toEqual([]);

		expect(cash('lost')).toBe(830);
		expect(ids('lost').sort()).toEqual(['a', 'adj-1', 'b', 'c', 'opening']);
	});

	/** The book the account's state file holds. */
	const book = (key: string) => new State(join(dir, `${key}.json`)).books[key];
	/** The warnings about one account, from here on. */
	const warnings = (key: string) => {
		const warn = spyOn(log, 'warn');
		return () => {
			const own = warn.mock.calls.map(([m]) => m).filter((m) => m.startsWith(`${key}:`));
			warn.mockRestore();
			return own;
		};
	};

	test('a difference that grew after a lost answer is adjusted in full', async () => {
		const pass = account('grown');
		const b = op('b', 11, '0', '850');
		await pass({ transactions: [op('a', 10, '-100', '900')] });
		wf.loseAnswerOnce();
		const failed = await pass({ transactions: [b] });
		expect(failed.failed.map((f) => f.id)).toEqual(['grown']);
		const said = warnings('grown');
		const retried = await pass({ transactions: [b, op('c', 12, '-20', '820')] });
		expect(retried.failed).toEqual([]);

		expect(cash('grown')).toBe(820);
		expect(records('grown').map((x) => [x.id, x.amount])).toEqual([
			['opening', '1000'],
			['a', '-100'],
			['b', '0'],
			['adj-1', '-50'],
			['c', '-20'],
			['adj-2', '-10'],
		]);
		expect(retried.activities).toBe(2);
		expect(book('grown')?.balance).toBe('820');
		// The refused batch wrote nothing, so only the adjustment that was written is announced.
		expect(said()).toEqual([
			'grown: 4 record(s) already in Wealthfolio, balance recalculated from them',
			'grown: balance drift -10 UAH, adding an adjustment for review',
		]);
	});

	test('an operation that comes back after its id was dropped changes nothing', async () => {
		const pass = account('returned');
		const gone = op('gone', 10, '-100', '900');
		const recent = op('recent', 11, '-50', '850');
		await pass({ transactions: [gone] });
		world.time = daysFromNow(121);
		await pass({ transactions: [recent] });
		world.time = daysFromNow(122);
		const summary = await pass({ transactions: [gone, recent] });
		expect(summary.failed).toEqual([]);

		expect(cash('returned')).toBe(850);
		expect(ids('returned')).toEqual(['opening', 'gone', 'recent']);
		expect(summary.activities).toBe(0);
		expect(book('returned')?.balance).toBe('850');
	});

	test('a lost state.json does not reuse the number of an adjustment', async () => {
		const pass = account('renumber');
		await pass({ transactions: [], currentBalance: '100' });
		await pass({ transactions: [], currentBalance: '50' });
		rmSync(join(dir, 'renumber.json'));
		const summary = await pass({ transactions: [], currentBalance: '30' });
		expect(summary.failed).toEqual([]);

		expect(cash('renumber')).toBe(30);
		expect(ids('renumber')).toEqual(['opening', 'adj-1', 'adj-2']);
	});

	test('a lost state.json does not book the opening balance twice', async () => {
		const pass = account('zero');
		// The opening balance is zero here, so no record holds it.
		await pass({ transactions: [op('a', 10, '100', '100')] });
		rmSync(join(dir, 'zero.json'));
		const summary = await pass({ transactions: [op('b', 11, '-20', '80')] });
		expect(summary.failed).toEqual([]);

		expect(cash('zero')).toBe(80);
		expect(ids('zero')).toEqual(['a', 'b']);
	});

	test('a new account asks Wealthfolio once', async () => {
		const pass = account('asks');
		const searches = async (currentBalance: string) => {
			wf.calls.length = 0;
			const said = warnings('asks');
			const summary = await pass({ transactions: [], currentBalance });
			expect(summary.failed).toEqual([]);
			expect(said()).toEqual([]);
			return wf.calls.filter((c) => c === 'heldEntries').length;
		};

		expect(await searches('70')).toBe(1);
		expect(await searches('70')).toBe(0);
	});

	test('an unconfirmed write keeps the old book: an operation deleted by hand stays deleted', async () => {
		const pass = account('deleted');
		const seen = [op('x', 10, '-100', '900'), op('y', 11, '-50', '850')];
		await pass({ transactions: seen });
		wf.entries.splice(
			wf.entries.findIndex((r) => r.accountKey === 'deleted' && r.id === 'x'),
			1,
		);
		seen.push(op('z', 12, '-20', '830'));
		wf.loseAnswerOnce();
		await pass({ transactions: seen });
		const summary = await pass({ transactions: seen });
		expect(summary.failed).toEqual([]);

		expect(ids('deleted')).toEqual(['opening', 'y', 'z', 'adj-1']);
		expect(cash('deleted')).toBe(830);
	});

	test('an unconfirmed write that leaves nothing to write still stores the book', async () => {
		const pass = account('nothing');
		await pass({ transactions: [], currentBalance: '100' });
		wf.loseAnswerOnce();
		await pass({ transactions: [], currentBalance: '50' });
		const summary = await pass({ transactions: [], currentBalance: '50' });
		expect(summary.failed).toEqual([]);

		expect(summary.activities).toBe(0);
		expect(book('nothing')).toMatchObject({ balance: '50', nextAdjustment: 2 });
	});

	test('a second refusal in a row fails the connector', async () => {
		const pass = account('refused');
		// The key is taken by a record of another account, so reading this one does not show it.
		const operation = op('a', 10, '-100', '900');
		wf.entries.push({
			accountId: 'elsewhere',
			accountKey: 'refused',
			id: 'a',
			amount: operation.amount,
			entry: { kind: 'operation', operation },
		});
		const summary = await pass({ transactions: [operation] });

		expect(summary.failed.map((f) => f.id)).toEqual(['refused']);
		expect(summary.failed[0]?.error).toContain('refused: a is already in Wealthfolio');
		expect(book('refused')).toBeUndefined();
		expect(summary.activities).toBe(0);
	});

	test('a refusal keeps the old book: an operation deleted by hand stays deleted', async () => {
		const pass = account('refusal');
		const gone = op('gone', 10, '-100', '900');
		const x = op('x', 11, '-50', '850');
		await pass({ transactions: [gone, x] });
		// The id of `gone` is dropped, `x` is stamped again.
		world.time = daysFromNow(121);
		await pass({ transactions: [x] });
		wf.entries.splice(
			wf.entries.findIndex((r) => r.accountKey === 'refusal' && r.id === 'x'),
			1,
		);
		world.time = daysFromNow(122);
		const summary = await pass({ transactions: [gone, x] });
		expect(summary.failed).toEqual([]);

		expect(ids('refusal')).toEqual(['opening', 'gone', 'adj-1']);
		expect(cash('refusal')).toBe(850);
	});

	test('a balance that comes back after a lost answer is followed', async () => {
		const pass = account('comeback');
		await pass({ transactions: [], currentBalance: '100' });
		wf.loseAnswerOnce();
		const failed = await pass({ transactions: [], currentBalance: '50' });
		expect(failed.failed.map((f) => f.id)).toEqual(['comeback']);
		const summary = await pass({ transactions: [], currentBalance: '100' });
		expect(summary.failed).toEqual([]);

		expect(cash('comeback')).toBe(100);
		expect(ids('comeback')).toEqual(['opening', 'adj-1', 'adj-2']);
	});

	test('an operation that left the source after a lost answer is not adjusted away', async () => {
		const pass = account('left');
		const a = op('a', 10, '-100', '900');
		await pass({ transactions: [a] });
		wf.loseAnswerOnce();
		const failed = await pass({ transactions: [a, op('b', 11, '-50', '850')] });
		expect(failed.failed.map((f) => f.id)).toEqual(['left']);
		const summary = await pass({ transactions: [], currentBalance: '850' });
		expect(summary.failed).toEqual([]);

		expect(cash('left')).toBe(850);
		expect(ids('left')).toEqual(['opening', 'a', 'b']);
	});

	test('a process killed after a write follows the source', async () => {
		const pass = account('killed');
		const stateFile = join(dir, 'killed.json');
		const atTheWrite = join(dir, 'killed.at-the-write.json');
		await pass({ transactions: [], currentBalance: '100' });
		const write = wf.addEntries.bind(wf);
		const addEntries = spyOn(wf, 'addEntries').mockImplementationOnce(async (...args) => {
			await write(...args);
			copyFileSync(stateFile, atTheWrite);
		});
		await pass({ transactions: [], currentBalance: '50' });
		addEntries.mockRestore();
		// Nothing the pass saved after the write survives the kill.
		copyFileSync(atTheWrite, stateFile);
		const summary = await pass({ transactions: [], currentBalance: '100' });
		expect(summary.failed).toEqual([]);

		expect(cash('killed')).toBe(100);
	});

	test('an unconfirmed write is looked up once', async () => {
		const pass = account('once');
		await pass({ transactions: [], currentBalance: '100' });
		wf.failEntriesOnce();
		const failed = await pass({ transactions: [], currentBalance: '50' });
		expect(failed.failed.map((f) => f.id)).toEqual(['once']);
		const searches = async () => {
			wf.calls.length = 0;
			const summary = await pass({ transactions: [], currentBalance: '50' });
			expect(summary.failed).toEqual([]);
			return wf.calls.filter((c) => c === 'heldEntries').length;
		};

		expect(await searches()).toBe(1);
		expect(await searches()).toBe(0);
		expect(cash('once')).toBe(50);
		expect(book('once')).not.toHaveProperty('unconfirmed');
	});

	test('records that cannot be read write nothing', async () => {
		const pass = account('unread');
		await pass({ transactions: [], currentBalance: '100' });
		wf.loseAnswerOnce();
		await pass({ transactions: [], currentBalance: '50' });
		const heldEntries = spyOn(wf, 'heldEntries').mockRejectedValueOnce(new Error('no records'));
		wf.calls.length = 0;
		const failed = await pass({ transactions: [], currentBalance: '100' });
		heldEntries.mockRestore();

		expect(failed.failed).toEqual([{ id: 'unread', error: 'no records' }]);
		expect(wf.calls).not.toContain('addEntries');
		expect(book('unread')?.unconfirmed).toBe(true);

		const summary = await pass({ transactions: [], currentBalance: '100' });
		expect(summary.failed).toEqual([]);
		expect(cash('unread')).toBe(100);
	});

	test('a pass that writes asks for no records', async () => {
		const pass = account('quiet');
		await pass({ transactions: [op('a', 10, '-100', '900')] });
		wf.calls.length = 0;
		const summary = await pass({ transactions: [op('b', 11, '-50', '850')] });
		expect(summary.failed).toEqual([]);

		expect(wf.calls).toEqual(['login', 'ensureBaseCurrency', 'accounts', 'addEntries']);
	});

	test('the state is saved before a write, not without one', async () => {
		const state = new State(join(dir, 'saves.json'));
		const connector = new StaticConnector('saves', 'x', undefined, {}, ctx());
		const save = spyOn(state, 'save');
		const saves = async (currentBalance: string) => {
			connector.accounts = [
				{
					key: 'saves',
					name: 'saves',
					currency: 'UAH',
					accountType: 'CASH',
					transactions: [],
					currentBalance,
				},
			];
			save.mockClear();
			const engine = new SyncEngine(config, state, wf, enginePrices(), world, log);
			const summary = await engine.run([connector]);
			expect(summary.failed).toEqual([]);
			return save.mock.calls.length;
		};
		await saves('100');

		expect(await saves('50')).toBe(2);
		expect(await saves('50')).toBe(1);
	});
});
