import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import { Connector } from '../src/connectors/base.ts';
import { ManualConnector } from '../src/connectors/manual.ts';
import { SyncEngine } from '../src/engine.ts';
import { type AccountData, type CashTransaction, HoldingsSnapshot } from '../src/models.ts';
import type { HoldingsAccount } from '../src/sdk.ts';
import { State } from '../src/state.ts';
import { enginePrices, makeConfig, StaticConnector } from './engine-fakes.ts';
import { FakeWorld, NOW } from './fake-world.ts';
import { ctx, quietLog } from './helpers.ts';
import { MemoryWealthfolio } from './memory-wealthfolio.ts';

describe('an account is a snapshot or operations', () => {
	const wf = new MemoryWealthfolio();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-'));
	const config = makeConfig(dir);
	const log = quietLog;
	const world = new FakeWorld();

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const snapshot = (key: string, name: string): HoldingsAccount => ({
		key,
		name,
		currency: 'USD',
		accountType: 'CASH',
		holdings: Object.assign(new HoldingsSnapshot(), { cash: { USD: '1' } }),
	});
	/** The types reject such an account; a plugin is loaded without them and can return one. */
	const both = (key: string, transactions: CashTransaction[]) =>
		({ ...snapshot(key, 'Both'), transactions }) as unknown as AccountData;
	const connector = (id: string, ...accounts: AccountData[]) => {
		const c = new StaticConnector(id, 'x', undefined, {}, ctx());
		c.accounts = accounts;
		return c;
	};
	const run = (connectors: Connector[], opts?: { dryRun?: (line: string) => void }) =>
		new SyncEngine(config, new State(config.stateFile), wf, enginePrices(), world, log).run(
			connectors,
			opts,
		);
	const written = (prefix: string) => wf.stored.filter((a) => a.key?.startsWith(prefix));
	const failed = (id: string) => [
		{ id, error: 'Account "Both" has both holdings and transactions: return one of them' },
	];
	const operation: CashTransaction = {
		id: 'm1',
		time: NOW,
		amount: '-1',
		currency: 'USD',
	};

	test('an account with both a snapshot and operations fails its connector, nothing of it is written', async () => {
		const s = await run([
			connector('mixed', snapshot('mixed:good', 'Good'), both('mixed:both', [operation])),
			connector('ok2', snapshot('ok2', 'OK2')),
		]);
		expect(s.failed).toEqual(failed('mixed'));
		expect(s.ok).toEqual(['ok2']);
		expect(written('mixed:')).toEqual([]);
		expect(written('ok2').map((a) => a.key)).toEqual(['ok2']);
	});

	test('an empty list of operations beside a snapshot is both too', async () => {
		const s = await run([connector('hollow', both('hollow:both', []))]);
		expect(s.failed).toEqual(failed('hollow'));
		expect(written('hollow:')).toEqual([]);
	});

	test('a dry run reports it as well', async () => {
		wf.calls.length = 0;
		const s = await run([connector('dryboth', both('dryboth', [operation]))], {
			dryRun: () => {},
		});
		expect(s.failed).toEqual(failed('dryboth'));
		expect(wf.calls).toEqual([]);
	});

	test('a field set to undefined is not set', async () => {
		const s = await run([
			connector('unset', { ...snapshot('unset', 'Unset'), transactions: undefined }),
		]);
		expect(s.failed).toEqual([]);
		expect(s.ok).toEqual(['unset']);
		const [account] = written('unset');
		expect(account!.mode).toBe('HOLDINGS');
		expect(wf.snapshots.filter((x) => x.accountId === account!.id)).toMatchObject([
			{ cash: { USD: '1' } },
		]);
	});

	/** Returns the account as it is: StaticConnector would turn a null list into undefined. */
	const plugin = (id: string, ...accounts: object[]) => {
		class Plugin extends Connector {
			async fetch(): Promise<AccountData[]> {
				return accounts as AccountData[];
			}
		}
		return new Plugin(id, 'x', undefined, {}, ctx());
	};

	test('a null snapshot beside operations is not set: the operations are imported', async () => {
		const s = await run([
			plugin('nosnap', {
				...snapshot('nosnap', 'No snapshot'),
				holdings: null,
				transactions: [{ ...operation, id: 'n1' }],
			}),
		]);
		expect(s.failed).toEqual([]);
		expect(s.ok).toEqual(['nosnap']);
		const [account] = written('nosnap');
		expect(account!.mode).toBe('TRANSACTIONS');
		expect(
			wf.entries.filter((x) => x.accountId === account!.id).map((x) => [x.id, x.amount]),
		).toEqual([['n1', '-1']]);
	});

	test('a null list of operations beside a snapshot is not set: the snapshot is written', async () => {
		const s = await run([
			plugin('noops', { ...snapshot('noops', 'No operations'), transactions: null }),
		]);
		expect(s.failed).toEqual([]);
		expect(s.ok).toEqual(['noops']);
		const [account] = written('noops');
		expect(account!.mode).toBe('HOLDINGS');
		expect(wf.snapshots.filter((x) => x.accountId === account!.id)).toMatchObject([
			{ cash: { USD: '1' } },
		]);
	});

	/** Runs the account beside a healthy connector: only its own connector fails, and writes nothing. */
	const rejects = async (bad: Connector, error: unknown) => {
		const ok = `${bad.id}-ok`;
		const stored = wf.stored.length;
		const snapshots = wf.snapshots.length;
		const entries = wf.entries.length;
		const s = await run([bad, connector(ok, snapshot(ok, 'OK'))]);
		expect(s.failed).toEqual([{ id: bad.id, error: error as string }]);
		expect(s.ok).toEqual([ok]);
		expect(wf.stored.slice(stored).map((a) => a.key)).toEqual([ok]);
		expect(wf.snapshots.slice(snapshots).map((x) => x.accountId)).toEqual([wf.stored.at(-1)!.id]);
		expect(wf.entries).toHaveLength(entries);
	};
	const holding = (key: string, positions: unknown, cash: unknown = {}) => ({
		...snapshot(key, 'Bad'),
		holdings: { positions, cash },
	});
	const operations = (key: unknown) => ({
		key,
		name: 'Bad',
		currency: 'USD',
		accountType: 'CASH',
		transactions: [{ ...operation, id: 'k1' }],
	});
	const NO_KEY = 'Account "Bad" has no key: it must be a non-empty string';
	const NO_SYMBOL = 'Account "Bad" has a position without a symbol';
	const noAmount = (of: string, value: string) =>
		`Account "Bad": the amount of ${of} is not a number: ${value}`;

	test.each([
		['missing', undefined],
		['null', null],
		['empty', ''],
		['numeric', 7],
	])('a snapshot with a %s key fails its connector', async (label, key) => {
		await rejects(plugin(`snapkey-${label}`, { ...holding('x', []), key }), NO_KEY);
	});

	test.each([
		['missing', undefined],
		['null', null],
		['empty', ''],
		['numeric', 7],
	])('operations with a %s key fail their connector', async (label, key) => {
		await rejects(plugin(`opskey-${label}`, operations(key)), NO_KEY);
	});

	test.each([
		['missing', undefined],
		['numeric', 7],
		['empty', ''],
	])('a position with a %s symbol fails its connector', async (label, symbol) => {
		const id = `symbol-${label}`;
		await rejects(plugin(id, holding(id, [{ symbol, quantity: '1' }])), NO_SYMBOL);
	});

	test.each([
		['comma', '0,5', '0,5'],
		['nan', Number.NaN, 'NaN'],
		['missing', undefined, 'undefined'],
	])('a %s quantity fails its connector', async (label, quantity, shown) => {
		const id = `quantity-${label}`;
		await rejects(plugin(id, holding(id, [{ symbol: 'BTC', quantity }])), noAmount('BTC', shown));
	});

	test('cash that is not a number fails its connector', async () => {
		await rejects(plugin('cash', holding('cash', [], { EUR: '1,5' })), noAmount('EUR', '1,5'));
	});

	test.each([
		['positions', { cash: {} }, 'no list of positions'],
		['cash', { positions: [] }, 'no cash by currency'],
	])('a snapshot without %s fails its connector', async (label, holdings, error) => {
		const id = `without-${label}`;
		await rejects(plugin(id, { ...snapshot(id, 'Bad'), holdings }), `Account "Bad" has ${error}`);
	});

	test.each([
		['a number', 100],
		['a list', ['5']],
		['a Map', new Map([['USD', '5']])],
		['null', null],
	])('cash that is %s fails its connector', async (label, cash) => {
		const id = `cash-${label}`;
		await rejects(plugin(id, holding(id, [], cash)), 'Account "Bad" has no cash by currency');
	});

	/** Such an account would be created empty: a misspelt field reads as this. */
	test('an account with neither a snapshot nor operations fails its connector', async () => {
		const { holdings, ...rest } = snapshot('neither', 'Bad');
		await rejects(
			plugin('neither', { ...rest, holding: holdings }),
			'Account "Bad" has neither holdings nor transactions',
		);
	});

	test('an empty list of operations is an account of operations', async () => {
		const s = await run([plugin('quiet', { ...operations('quiet'), transactions: [] })]);
		expect(s.failed).toEqual([]);
		expect(s.ok).toEqual(['quiet']);
		expect(written('quiet').map((a) => a.mode)).toEqual(['TRANSACTIONS']);
	});

	const sameKey = (key: string) => `Account "Bad" has the key of another account: ${key}`;

	test('two accounts of operations with one key fail their connector', async () => {
		const second = { ...operations('twice-ops'), transactions: [{ ...operation, id: 'k2' }] };
		await rejects(plugin('twice-ops', operations('twice-ops'), second), sameKey('twice-ops'));
	});

	test('two snapshots with one key fail their connector', async () => {
		const account = holding('twice-held', []);
		await rejects(plugin('twice-held', account, { ...account }), sameKey('twice-held'));
	});

	test('two connectors can use one key', async () => {
		const s = await run([
			plugin('first', snapshot('shared', 'Shared')),
			plugin('second', snapshot('shared', 'Shared')),
		]);
		expect(s.failed).toEqual([]);
		expect(s.ok).toEqual(['first', 'second']);
	});

	/** Wealthfolio takes a quantity as the arithmetic writes it: not a number, not padded text. */
	test.each([
		['a number', 2],
		['padded', ' 2 '],
	])('a quantity given as %s is written as plain text', async (label, quantity) => {
		const id = `plain-${label}`;
		const account = holding(id, [{ symbol: 'BTC', quantity }]);
		const s = await run([plugin(id, account)]);
		expect(s.failed).toEqual([]);
		const [stored] = written(id);
		expect(
			wf.snapshots
				.filter((x) => x.accountId === stored!.id)
				.map((x) => x.positions.map((p) => p.quantity)),
		).toEqual([['2']]);
		// What the plugin returned stays as it was.
		expect(account.holdings.positions).toEqual([{ symbol: 'BTC', quantity }]);
	});

	/** A Set can be walked like a list, but the valuation would not take it apart. */
	test('positions that are not a list fail their connector', async () => {
		const positions = new Set([{ symbol: 'BTC', quantity: '1' }]);
		await rejects(
			plugin('set', holding('set', positions)),
			'Account "Bad" has no list of positions',
		);
	});

	test('accounts that are not a list fail their connector', async () => {
		class SetPlugin extends Connector {
			async fetch(): Promise<AccountData[]> {
				return new Set([snapshot('setacc', 'Bad')]) as unknown as AccountData[];
			}
		}
		await rejects(
			new SetPlugin('setacc', 'x', undefined, {}, ctx()),
			'fetch() must return a list of accounts',
		);
	});

	test.each([
		[
			'kinds',
			{ key: '', transactions: [] },
			'Account "Bad" has both holdings and transactions: return one of them',
		],
		['key', { key: '' }, NO_KEY],
		['symbol', {}, NO_SYMBOL],
	])('the check of %s comes before the ones after it', async (label, over, error) => {
		const bad = holding(`order-${label}`, [{ symbol: '', quantity: 'x' }], { USD: 'y' });
		await rejects(plugin(`order-${label}`, { ...bad, ...over }), error);
	});

	test('positions are checked before cash', async () => {
		const bad = holding('order-cash', [{ symbol: 'BTC', quantity: 'x' }], { USD: 'y' });
		await rejects(plugin('order-cash', bad), noAmount('BTC', 'x'));
	});

	test('numbers, a negative and an empty amount are accepted', async () => {
		const positions = [
			{ symbol: 'BTC', quantity: 2 },
			{ symbol: 'DEBT', quantity: '-3' },
		];
		// A record without a prototype is a plain object too.
		const cash = Object.assign(Object.create(null), { USD: '', EUR: 4 });
		const s = await run([plugin('loose', holding('loose', positions, cash))]);
		expect(s.failed).toEqual([]);
		expect(s.ok).toEqual(['loose']);
		const [account] = written('loose');
		expect(wf.snapshots.filter((x) => x.accountId === account!.id)).toMatchObject([
			{ cash: { EUR: '4' } },
		]);
	});

	test('a dry run names the same errors', async () => {
		wf.calls.length = 0;
		const s = await run(
			[
				plugin('drykey', { ...holding('x', []), key: '' }),
				plugin('drysymbol', holding('drysymbol', [{ quantity: '1' }])),
				plugin('drycash', holding('drycash', [], { USD: 'abc' })),
				connector('dryok', snapshot('dryok', 'OK')),
			],
			{ dryRun: () => {} },
		);
		expect(s.failed).toEqual([
			{ id: 'drykey', error: NO_KEY },
			{ id: 'drysymbol', error: NO_SYMBOL },
			{ id: 'drycash', error: noAmount('USD', 'abc') },
		]);
		expect(s.ok).toEqual(['dryok']);
		expect(wf.calls).toEqual([]);
	});

	test('a comma in the positions of a manual connector fails it alone', async () => {
		const manual = new ManualConnector(
			'paper',
			'manual',
			'Bad',
			{ positions: { BTC: '0,5' } },
			ctx(),
		);
		await rejects(manual, noAmount('BTC', '0,5'));
	});
});
