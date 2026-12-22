import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';

import { Connector } from '../src/connectors/base.ts';
import { SyncEngine } from '../src/engine.ts';
import { createLogger } from '../src/log.ts';
import { type AccountData, type CashTransaction, HoldingsSnapshot } from '../src/models.ts';
import { FIRST_QUOTE_WAIT_MS } from '../src/pricing.ts';
import type { HoldingsAccount, TransactionsAccount } from '../src/sdk.ts';
import { State } from '../src/state.ts';
import {
	CategorizingConnector,
	enginePrices,
	makeConfig,
	StaticConnector,
} from './engine-fakes.ts';
import { FakeWorld, NOW } from './fake-world.ts';
import { ctx } from './helpers.ts';
import { MemoryWealthfolio } from './memory-wealthfolio.ts';

/** The fixed operations here are from 2026: at `NOW` their ids are past the retention term. */
const DAY = 86_400_000;
const daysFromNow = (days: number) => new Date(NOW.getTime() + days * DAY);

describe('engine', () => {
	const wf = new MemoryWealthfolio();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-'));
	const config = makeConfig(dir);
	const state = new State(config.stateFile);
	const log = createLogger('test');
	const world = new FakeWorld();

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test('holdings: stables → cash, dust dropped, one asset per symbol', async () => {
		const a = new StaticConnector('ex', 'x', undefined, {}, ctx(state.connector('ex')));
		const h1 = new HoldingsSnapshot();
		h1.addPosition({ symbol: 'BTC', quantity: '0.5', priceRef: 'coingecko:bitcoin' });
		h1.addPosition({ symbol: 'USDT', quantity: '100' });
		h1.addPosition({ symbol: 'BTC2', quantity: '0.000001', priceRef: 'coingecko:bitcoin' }); // $0.10 dust
		h1.addCash('EUR', '50');
		const h2 = new HoldingsSnapshot();
		h2.addPosition({ symbol: 'BTC', quantity: '0.1', priceRef: 'coingecko:bitcoin' });
		h2.addPosition({ symbol: 'JTO', quantity: '10', priceRef: 'solana:MintJTO' });
		a.accounts = [
			{ key: 'ex', name: 'Exchange', currency: 'USD', accountType: 'CRYPTOCURRENCY', holdings: h1 },
			{
				key: 'wallet',
				name: 'Wallet',
				currency: 'USD',
				accountType: 'CRYPTOCURRENCY',
				holdings: h2,
			},
		];

		const engine = new SyncEngine(config, state, wf, enginePrices(), world, log);
		const summary = await engine.run([a]);
		expect(summary.failed).toEqual([]);
		expect(summary.totalUsd).toBeCloseTo(50000 + 100 + 10000 + 20, 5);

		expect(wf.stored.map((x) => [x.name, x.mode, x.key])).toEqual([
			['Exchange', 'HOLDINGS', 'ex'],
			['Wallet', 'HOLDINGS', 'wallet'],
		]);
		expect(wf.coins.map((x) => x.symbol).sort()).toEqual(['BTC', 'JTO']);
		const btcId = wf.coins.find((x) => x.symbol === 'BTC')!.id;
		expect(wf.snapshots[0]).toMatchObject({
			positions: [{ assetId: btcId, symbol: 'BTC', quantity: '0.5' }],
			cash: { EUR: '50', USD: '100' },
		});
		expect(wf.snapshots[1]!.positions.map((h) => h.symbol)).toEqual(['BTC', 'JTO']);
		expect(wf.snapshots[1]!.positions[0]!.assetId).toBe(btcId);
		expect(a.synced).toBe(1);

		// Second run reuses accounts and assets.
		await new SyncEngine(config, new State(config.stateFile), wf, enginePrices(), world, log).run([
			a,
		]);
		expect(wf.stored).toHaveLength(2);
		expect(wf.coins).toHaveLength(2);
		expect(wf.snapshots).toHaveLength(4);
	});

	test('failed write: opening balance is retried, not lost', async () => {
		const st = new State(join(dir, 's2.json'));
		const bank = new StaticConnector('bank2', 'x', undefined, {}, ctx(st.connector('bank2')));
		bank.accounts = [
			{
				key: 'bank2:card',
				name: 'Card2',
				currency: 'UAH',
				accountType: 'CASH',
				currentBalance: '150',
				transactions: [
					{
						id: 'x1',
						time: new Date(Date.UTC(2026, 9, 2)),
						amount: '50',
						currency: 'UAH',
						balanceAfter: '150',
					},
				],
			},
		];
		const cfg = { ...config, stateFile: join(dir, 's2.json') };
		wf.failEntriesOnce();
		const s1 = await new SyncEngine(cfg, st, wf, enginePrices(), world, log).run([bank]);
		expect(s1.failed.map((f) => f.id)).toEqual(['bank2']);
		expect(bank.synced).toBe(0);

		await new SyncEngine(cfg, new State(cfg.stateFile), wf, enginePrices(), world, log).run([bank]);
		const acts = wf.entries.filter((x) => x.accountKey === 'bank2:card');
		expect(acts.map((x) => [x.id, x.amount])).toEqual([
			['opening', '100'],
			['x1', '50'],
		]);
		expect(wf.stored.find((x) => x.key === 'bank2:card')).toMatchObject({
			mode: 'TRANSACTIONS',
			accountType: 'CASH',
		});
	});

	test('activities already in Wealthfolio but missing from state are skipped, not a permanent error', async () => {
		const cfg = { ...config, stateFile: join(dir, 's3.json') };
		const mkBank = (st: State) => {
			const b = new StaticConnector('bank3', 'x', undefined, {}, ctx(st.connector('bank3')));
			b.accounts = [
				{
					key: 'bank3:card',
					name: 'Card3',
					currency: 'UAH',
					accountType: 'CASH',
					currentBalance: '70',
					transactions: [
						{
							id: 'y1',
							time: new Date(Date.UTC(2026, 9, 3, 1)),
							amount: '-30',
							currency: 'UAH',
							balanceAfter: '100',
						},
						{
							id: 'y2',
							time: new Date(Date.UTC(2026, 9, 3, 2)),
							amount: '-30',
							currency: 'UAH',
							balanceAfter: '70',
						},
					],
				},
			];
			return b;
		};
		await new SyncEngine(cfg, new State(cfg.stateFile), wf, enginePrices(), world, log).run([
			mkBank(new State(cfg.stateFile)),
		]);
		// Simulate a lost state.json, plus one new operation.
		const fresh = new State(join(dir, 's3-lost.json'));
		const b = mkBank(fresh);
		b.accounts[0]!.transactions!.push({
			id: 'y3',
			time: new Date(Date.UTC(2026, 9, 3, 3)),
			amount: '-20',
			currency: 'UAH',
			balanceAfter: '50',
		});
		b.accounts[0]!.currentBalance = '50';
		const s = await new SyncEngine(
			{ ...cfg, stateFile: join(dir, 's3-lost.json') },
			fresh,
			wf,
			enginePrices(),
			world,
			log,
		).run([b]);
		expect(s.failed).toEqual([]);
		const acts = wf.entries.filter((x) => x.accountKey === 'bank3:card');
		expect(acts.map((x) => x.id)).toEqual(['opening', 'y1', 'y2', 'y3']);
	});

	test("a failing connector doesn't stop the others", async () => {
		class Broken extends Connector {
			async fetch(): Promise<AccountData[]> {
				throw new Error('boom');
			}
		}
		const ok = new StaticConnector('ok', 'x', undefined, {}, ctx());
		ok.accounts = [
			{
				key: 'ok',
				name: 'OK',
				currency: 'USD',
				accountType: 'CASH',
				holdings: Object.assign(new HoldingsSnapshot(), { cash: { USD: '1' } }),
			},
		];
		const s = await new SyncEngine(
			config,
			new State(config.stateFile),
			wf,
			enginePrices(),
			world,
			log,
		).run([new Broken('broken', 'x', undefined, {}, ctx()), ok]);
		expect(s.failed).toEqual([{ id: 'broken', error: 'boom' }]);
		expect(s.ok).toEqual(['ok']);
	});

	describe('an account is a snapshot or operations', () => {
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
		const plugin = (id: string, account: object) => {
			class Plugin extends Connector {
				async fetch(): Promise<AccountData[]> {
					return [account as AccountData];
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
	});

	test('dry run writes nothing', async () => {
		wf.calls.length = 0;
		const ok = new StaticConnector('dry', 'x', undefined, {}, ctx());
		ok.accounts = [
			{
				key: 'dry',
				name: 'Dry',
				currency: 'USD',
				accountType: 'CASH',
				holdings: new HoldingsSnapshot(),
			},
		];
		await new SyncEngine(config, new State(config.stateFile), wf, enginePrices(), world, log).run(
			[ok],
			{
				dryRun: () => {},
			},
		);
		expect(wf.calls).toEqual([]);
	});

	test('a dry run says what it would write', async () => {
		wf.calls.length = 0;
		const coins = new StaticConnector('plan-ex', 'x', undefined, {}, ctx());
		const holdings = new HoldingsSnapshot();
		holdings.addPosition({ symbol: 'BTC', quantity: '0.5', priceRef: 'coingecko:bitcoin' });
		holdings.addCash('EUR', '50');
		coins.accounts = [
			{
				key: 'plan-ex',
				name: 'Exchange',
				currency: 'USD',
				accountType: 'CRYPTOCURRENCY',
				holdings,
			},
		];
		const bank = new StaticConnector('plan-bank', 'x', undefined, {}, ctx());
		const op = (hour: number, amount: string, description?: string): CashTransaction => ({
			id: `plan-${hour}`,
			time: new Date(Date.UTC(2028, 0, 10, hour, 30, 45)),
			amount,
			currency: 'UAH',
			description,
		});
		bank.accounts = [
			{
				key: 'plan-card',
				name: 'Card',
				currency: 'UAH',
				accountType: 'CASH',
				currentBalance: '390',
				transactions: [
					op(1, '-11', 'first'),
					op(2, '-12', 'second'),
					op(3, '-13', 'third'),
					op(4, '14', 'fourth'),
					op(5, '-1500.25', 'fifth'),
					op(6, '-16'),
				],
			},
		];
		const lines: string[] = [];

		await new SyncEngine(config, new State(config.stateFile), wf, enginePrices(), world, log).run(
			[coins, bank],
			{ dryRun: (line) => lines.push(line) },
		);

		expect(lines).toEqual([
			'\n■ Exchange  [plan-ex]  HOLDINGS USD',
			'    BTC        0.5',
			'    EUR        50 (cash)',
			'\n■ Card  [plan-card]  TRANSACTIONS UAH',
			'    6 operation(s) in window, balance 390 UAH',
			'    2028-01-10T02:30          -12  second',
			'    2028-01-10T03:30          -13  third',
			'    2028-01-10T04:30           14  fourth',
			'    2028-01-10T05:30     -1500.25  fifth',
			'    2028-01-10T06:30          -16  ',
		]);
		expect(wf.calls).toEqual([]);
	});

	test('a long pass: a quote carries the start of the pass, assets and operations their own moment', async () => {
		const slow = new FakeWorld();
		const store = new MemoryWealthfolio();
		const cfg = {
			...config,
			stateFile: join(dir, 'slow.json'),
			pricing: { manualSymbols: ['SLOW'], exchanges: [] },
		};
		class Slow extends StaticConnector {
			override async fetch() {
				slow.time = new Date(slow.time.getTime() + 42 * 60_000);
				return super.fetch();
			}
		}
		const connector = new Slow('slow', 'x', undefined, {}, ctx());
		connector.accounts = [
			{
				key: 'slow',
				name: 'Slow',
				currency: 'USD',
				accountType: 'CRYPTOCURRENCY',
				holdings: Object.assign(new HoldingsSnapshot(), {
					positions: [
						{ symbol: 'SLOW', quantity: '3', priceUsd: 7 },
						{ symbol: 'HELD', quantity: '4', priceUsd: 11 },
					],
				}),
			},
			{
				key: 'slow-card',
				name: 'Slow card',
				currency: 'UAH',
				accountType: 'CASH',
				transactions: [
					{
						id: 'slow-op',
						time: new Date('2028-01-14T09:00:00Z'),
						amount: '-9',
						currency: 'UAH',
						balanceAfter: '91',
					},
				],
			},
		];
		store.coins.push({ id: 'held', symbol: 'HELD', mode: 'MARKET' });
		const state = new State(cfg.stateFile);

		const summary = await new SyncEngine(cfg, state, store, enginePrices(), slow, log).run([
			connector,
		]);

		expect(summary.failed).toEqual([]);
		const made = store.coins.find((c) => c.symbol === 'SLOW')!;
		expect(store.prices).toEqual([{ assetId: made.id, usd: 7, at: NOW }]);
		const later = NOW.getTime() + 42 * 60_000;
		expect(state.assets.SLOW!.createdAt).toBe(later);
		expect(state.assets.HELD).toEqual({ id: 'held', mode: 'MARKET', createdAt: later });
		expect(state.books['slow-card']!.ids['slow-op']).toBe(later / 1000);
	});

	test('an asset is due by the clock of the audit, not by the start of the pass', async () => {
		const slow = new FakeWorld();
		const store = new MemoryWealthfolio();
		store.login = async () => {
			slow.time = new Date(slow.time.getTime() + 42 * 60_000);
		};
		store.coins.push({ id: 'due', symbol: 'DUE', mode: 'MARKET' });
		const state = new State(join(dir, 'due.json'));
		// At the start of the pass it has waited exactly the term, which is not yet longer than it.
		state.assets.DUE = {
			id: 'due',
			mode: 'MARKET',
			createdAt: NOW.getTime() - FIRST_QUOTE_WAIT_MS,
		};

		await new SyncEngine(config, state, store, enginePrices(), slow, log).run([]);

		expect(state.assets.DUE.mode).toBe('MANUAL');
		expect(store.coins[0]!.mode).toBe('MANUAL');
	});

	describe('spending reports', () => {
		const card = (key: string): AccountData => ({
			key,
			name: key,
			currency: 'UAH',
			accountType: 'CASH',
			transactions: [
				{
					id: `${key}-1`,
					time: new Date('2026-01-10T10:00:00Z'),
					amount: '-5',
					currency: 'UAH',
					balanceAfter: '95',
				},
			],
		});
		const jar = (key: string): AccountData => ({
			key,
			name: key,
			currency: 'UAH',
			accountType: 'CASH',
			holdings: new HoldingsSnapshot(),
		});
		const accountId = (key: string) => wf.stored.find((a) => a.key === key)!.id;
		// No pass over these cards may invent money: their one operation never changes.
		const run = async (c: Connector) => {
			const summary = await new SyncEngine(config, state, wf, enginePrices(), world, log).run([c]);
			expect(
				wf.entries.filter((x) => x.entry.kind === 'adjustment' && x.accountKey.startsWith('cat')),
			).toEqual([]);
			return summary;
		};
		const connector = (id: string) => new CategorizingConnector(id, 'x', undefined, {}, ctx());

		test('a card joins the reports before its operations arrive, a jar and others stay out', async () => {
			const c = connector('cat1');
			c.accounts = [card('cat1-card'), jar('cat1-jar')];
			const plain = new StaticConnector('cat1-plain', 'x', undefined, {}, ctx());
			plain.accounts = [card('cat1-plain-card')];
			wf.calls.length = 0;
			await run(c);
			await run(plain);

			expect([...wf.joined]).toContain('enrolled-by-hand');
			expect([...wf.joined]).toContain(accountId('cat1-card'));
			expect([...wf.joined]).not.toContain(accountId('cat1-jar'));
			expect([...wf.joined]).not.toContain(accountId('cat1-plain-card'));

			const enrol = wf.calls.indexOf('joinSpendingReports');
			const firstImport = wf.calls.indexOf('addEntries');
			expect(enrol).toBeGreaterThan(-1);
			expect(enrol).toBeLessThan(firstImport);
		});

		test('rules are seeded after the import', async () => {
			const c = connector('cat2');
			c.accounts = [card('cat2-card')];
			wf.calls.length = 0;
			await run(c);
			expect(wf.rules.at(-1)).toEqual(c.rules[0]!);
			const writes = wf.calls.filter((x) => x === 'addEntries' || x === 'putSpendingRule');
			expect(writes).toEqual(['addEntries', 'putSpendingRule']);
		});

		test('later runs leave what you changed in the UI, until the rule table changes', async () => {
			const c = connector('cat3');
			c.accounts = [card('cat3-card')];
			await run(c);
			const rules = wf.rules.length;
			wf.joined.delete(accountId('cat3-card'));

			await run(c);
			expect([...wf.joined]).not.toContain(accountId('cat3-card'));
			expect(wf.rules.length).toBe(rules);

			c.rules = [{ id: 'r1', name: 'One', pattern: 'y$', categoryId: 'cat_travel' }];
			await run(c);
			expect(wf.rules.length).toBe(rules + 1);
			expect(wf.rules.at(-1)!.pattern).toBe('y$');
		});

		test('a failure only warns: the balances still land, and the next run tries again', async () => {
			const c = connector('cat4');
			c.accounts = [card('cat4-card')];
			wf.spendingFails = true;
			const failed = await run(c);
			wf.spendingFails = false;
			expect(failed.failed).toEqual([]);
			expect(failed.ok).toEqual(['cat4']);
			expect(c.synced).toBe(1);
			expect(wf.entries.some((a) => a.id === 'cat4-card-1')).toBe(true);
			expect([...wf.joined]).not.toContain(accountId('cat4-card'));
			const rules = wf.rules.length;

			await run(c);
			expect([...wf.joined]).toContain(accountId('cat4-card'));
			expect(wf.rules.length).toBe(rules + 1);
		});
	});

	describe('operation ids', () => {
		afterEach(() => {
			world.time = NOW;
		});

		const op = (
			id: string,
			daysAgo: number,
			amount: string,
			balanceAfter: string,
		): CashTransaction => ({
			id,
			time: daysFromNow(-daysAgo),
			amount,
			currency: 'UAH',
			balanceAfter,
		});
		/** One account with its own state file; each pass reads it anew, as after a restart. */
		const account = (key: string) => {
			const stateFile = join(dir, `${key}.json`);
			const connector = new StaticConnector(key, 'x', undefined, {}, ctx());
			return {
				stateFile,
				async pass(day: number, transactions: CashTransaction[]) {
					world.time = daysFromNow(day);
					connector.accounts = [
						{ key, name: key, currency: 'UAH', accountType: 'CASH', transactions },
					];
					const cfg = { ...config, stateFile };
					const summary = await new SyncEngine(
						cfg,
						new State(stateFile),
						wf,
						enginePrices(),
						world,
						log,
					).run([connector]);
					expect(summary.failed).toEqual([]);
				},
				records: () => wf.entries.filter((x) => x.accountKey === key).map((x) => x.id),
				book: () => new State(stateFile).books[key]!,
			};
		};

		test('ids from a state file of the previous version still dedupe', async () => {
			const card = account('ids-upgrade');
			const known = op('old', 119, '-100', '900');
			// The previous version stored the time of the operation itself, in a file with no `version`.
			writeFileSync(
				card.stateFile,
				JSON.stringify({
					connectors: {
						'ids-upgrade': {
							books: {
								'ids-upgrade': {
									ids: { old: Math.floor(known.time.getTime() / 1000) },
									balance: '900',
								},
							},
						},
					},
				}),
			);
			// The previous code dropped the id at the end of the day 5 pass, so day 6 tells them apart.
			for (const day of [0, 5, 6]) await card.pass(day, [known]);

			expect(card.records()).toEqual([]);
			expect(card.book().balance).toBe('900');
		});
	});

	describe('the balance in Wealthfolio', () => {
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
		const op = (
			id: string,
			hour: number,
			amount: string,
			balanceAfter: string,
		): CashTransaction => ({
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

		test('a refusal keeps the old book: an operation deleted by hand stays deleted', async () => {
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

		test('a refusal that leaves nothing to write still stores the book', async () => {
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
	});
});
