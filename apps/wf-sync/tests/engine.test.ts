import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { Connector } from '../src/connectors/base.ts';
import { SyncEngine } from '../src/engine.ts';
import { type AccountData, type CashTransaction, HoldingsSnapshot } from '../src/models.ts';
import { FIRST_QUOTE_WAIT_MS } from '../src/pricing.ts';
import { State } from '../src/state.ts';
import {
	CategorizingConnector,
	enginePrices,
	makeConfig,
	StaticConnector,
} from './engine-fakes.ts';
import { FakeWorld, NOW } from './fake-world.ts';
import { ctx, quietLog } from './helpers.ts';
import { MemoryWealthfolio } from './memory-wealthfolio.ts';

/** The fixed operations here are from 2026: at `NOW` their ids are past the retention term. */
const DAY = 86_400_000;
const daysFromNow = (days: number) => new Date(NOW.getTime() + days * DAY);

describe('engine', () => {
	const wf = new MemoryWealthfolio();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-'));
	const config = makeConfig(dir);
	const state = new State(config.stateFile);
	const log = quietLog;
	const world = new FakeWorld();

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test('holdings: stables → cash, dust dropped, one asset per symbol', async () => {
		const wf = new MemoryWealthfolio();
		const cfg = { ...config, stateFile: join(dir, 's1.json') };
		const state = new State(cfg.stateFile);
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

		const engine = new SyncEngine(cfg, state, wf, enginePrices(), world, log);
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
		await new SyncEngine(cfg, new State(cfg.stateFile), wf, enginePrices(), world, log).run([a]);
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
});
