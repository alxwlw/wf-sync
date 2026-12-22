import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	setSystemTime,
	spyOn,
	test,
} from 'bun:test';

import { Connector } from '../src/connectors/base.ts';
import { SyncEngine } from '../src/engine.ts';
import { createLogger } from '../src/log.ts';
import { type AccountData, type CashTransaction, HoldingsSnapshot } from '../src/models.ts';
import type { HoldingsAccount, TransactionsAccount } from '../src/sdk.ts';
import { State } from '../src/state.ts';
import { WealthfolioClient } from '../src/wealthfolio.ts';
import {
	CategorizingConnector,
	fakeLlama,
	makeConfig,
	NOW,
	StaticConnector,
} from './engine-fakes.ts';
import { ctx } from './helpers.ts';
import { fakeWealthfolio } from './wealthfolio-server.ts';

/** The fixed operations here are from 2026: at `NOW` their ids are past the retention term. */
const DAY = 86_400_000;
const daysFromNow = (days: number) => new Date(NOW.getTime() + days * DAY);

describe('engine', () => {
	const wf = fakeWealthfolio();
	const llama = fakeLlama();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-'));
	const config = makeConfig(wf.url, dir);
	const state = new State(config.stateFile);
	const log = createLogger('test');
	const client = new WealthfolioClient(wf.url, 'pw', log);

	beforeAll(() => {
		setSystemTime(NOW);
		process.env.WF_SYNC_LLAMA_URL = llama.url;
	});
	afterAll(() => {
		setSystemTime();
		wf.stop();
		llama.stop();
		delete process.env.WF_SYNC_LLAMA_URL;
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

		const engine = new SyncEngine(config, state, client, log);
		const summary = await engine.run([a]);
		expect(summary.failed).toEqual([]);
		expect(summary.totalUsd).toBeCloseTo(50000 + 100 + 10000 + 20, 5);

		expect(
			wf.db.accounts.map((x) => [x.name, x.trackingMode, x.provider, x.providerAccountId]),
		).toEqual([
			['Exchange', 'HOLDINGS', 'WF_SYNC', 'ex'],
			['Wallet', 'HOLDINGS', 'WF_SYNC', 'wallet'],
		]);
		expect(wf.db.assets.map((x) => x.instrumentSymbol).sort()).toEqual(['BTC', 'JTO']);
		const btcId = wf.db.assets.find((x) => x.instrumentSymbol === 'BTC')!.id;
		expect(wf.db.snapshots[0]).toMatchObject({
			holdings: [{ assetId: btcId, symbol: 'BTC', quantity: '0.5', currency: 'USD' }],
			cashBalances: { EUR: '50', USD: '100' },
		});
		expect(wf.db.snapshots[1].holdings.map((h: any) => h.symbol)).toEqual(['BTC', 'JTO']);
		expect(wf.db.snapshots[1].holdings[0].assetId).toBe(btcId);
		expect(a.synced).toBe(1);

		// Second run reuses accounts and assets.
		await new SyncEngine(config, new State(config.stateFile), client, log).run([a]);
		expect(wf.db.accounts).toHaveLength(2);
		expect(wf.db.assets).toHaveLength(2);
		expect(wf.db.snapshots).toHaveLength(4);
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
		wf.failBulkOnce();
		const s1 = await new SyncEngine(cfg, st, client, log).run([bank]);
		expect(s1.failed.map((f) => f.id)).toEqual(['bank2']);
		expect(bank.synced).toBe(0);

		await new SyncEngine(cfg, new State(cfg.stateFile), client, log).run([bank]);
		const acts = wf.db.activities.filter((x) => x.idempotencyKey.startsWith('wfsync:bank2:card'));
		expect(acts.map((x) => [x.activityType, x.amount])).toEqual([
			['CREDIT', '100'],
			['DEPOSIT', '50'],
		]);
		expect(wf.db.accounts.find((x) => x.providerAccountId === 'bank2:card')).toMatchObject({
			trackingMode: 'TRANSACTIONS',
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
		await new SyncEngine(cfg, new State(cfg.stateFile), client, log).run([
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
			client,
			log,
		).run([b]);
		expect(s.failed).toEqual([]);
		const acts = wf.db.activities.filter((x) => x.idempotencyKey.startsWith('wfsync:bank3:card'));
		expect(acts.map((x) => x.sourceRecordId)).toEqual(['opening', 'y1', 'y2', 'y3']);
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
		const s = await new SyncEngine(config, new State(config.stateFile), client, log).run([
			new Broken('broken', 'x', undefined, {}, ctx()),
			ok,
		]);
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
		const run = (connectors: Connector[], opts?: { dryRun?: boolean }) =>
			new SyncEngine(config, new State(config.stateFile), client, log).run(connectors, opts);
		const written = (prefix: string) =>
			wf.db.accounts.filter((a) => a.providerAccountId.startsWith(prefix));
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
			expect(written('ok2').map((a) => a.providerAccountId)).toEqual(['ok2']);
		});

		test('an empty list of operations beside a snapshot is both too', async () => {
			const s = await run([connector('hollow', both('hollow:both', []))]);
			expect(s.failed).toEqual(failed('hollow'));
			expect(written('hollow:')).toEqual([]);
		});

		test('a dry run reports it as well', async () => {
			const before = wf.calls.length;
			const s = await run([connector('dryboth', both('dryboth', [operation]))], { dryRun: true });
			expect(s.failed).toEqual(failed('dryboth'));
			expect(wf.calls.length).toBe(before);
		});

		test('a field set to undefined is not set', async () => {
			const s = await run([
				connector('unset', { ...snapshot('unset', 'Unset'), transactions: undefined }),
			]);
			expect(s.failed).toEqual([]);
			expect(s.ok).toEqual(['unset']);
			const [account] = written('unset');
			expect(account.trackingMode).toBe('HOLDINGS');
			expect(wf.db.snapshots.filter((x) => x.accountId === account.id)).toMatchObject([
				{ cashBalances: { USD: '1' } },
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
			expect(account.trackingMode).toBe('TRANSACTIONS');
			expect(
				wf.db.activities
					.filter((x) => x.accountId === account.id)
					.map((x) => [x.sourceRecordId, x.activityType, x.amount]),
			).toEqual([['n1', 'WITHDRAWAL', '1']]);
		});

		test('a null list of operations beside a snapshot is not set: the snapshot is written', async () => {
			const s = await run([
				plugin('noops', { ...snapshot('noops', 'No operations'), transactions: null }),
			]);
			expect(s.failed).toEqual([]);
			expect(s.ok).toEqual(['noops']);
			const [account] = written('noops');
			expect(account.trackingMode).toBe('HOLDINGS');
			expect(wf.db.snapshots.filter((x) => x.accountId === account.id)).toMatchObject([
				{ cashBalances: { USD: '1' } },
			]);
		});
	});

	test('dry run writes nothing', async () => {
		const before = wf.calls.length;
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
		const orig = console.log;
		console.log = () => {};
		try {
			await new SyncEngine(config, new State(config.stateFile), client, log).run([ok], {
				dryRun: true,
			});
		} finally {
			console.log = orig;
		}
		expect(wf.calls.length).toBe(before);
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
		const accountId = (key: string) => wf.db.accounts.find((a) => a.providerAccountId === key).id;
		// No pass over these cards may invent money: their one operation never changes.
		const run = async (c: Connector) => {
			const summary = await new SyncEngine(config, state, client, log).run([c]);
			expect(
				wf.db.activities.filter((x) => x.needsReview && x.idempotencyKey.startsWith('wfsync:cat')),
			).toEqual([]);
			return summary;
		};
		const connector = (id: string) => new CategorizingConnector(id, 'x', undefined, {}, ctx());

		test('a card joins the reports before its operations arrive, a jar and others stay out', async () => {
			const c = connector('cat1');
			c.accounts = [card('cat1-card'), jar('cat1-jar')];
			const plain = new StaticConnector('cat1-plain', 'x', undefined, {}, ctx());
			plain.accounts = [card('cat1-plain-card')];
			const from = wf.calls.length;
			await run(c);
			await run(plain);

			expect(wf.db.spending.accountIds).toContain('enrolled-by-hand');
			expect(wf.db.spending.accountIds).toContain(accountId('cat1-card'));
			expect(wf.db.spending.accountIds).not.toContain(accountId('cat1-jar'));
			expect(wf.db.spending.accountIds).not.toContain(accountId('cat1-plain-card'));

			const paths = wf.calls.slice(from).map((x) => `${x.method} ${x.path}`);
			const enrol = paths.indexOf('PUT /api/v1/spending/settings');
			const firstImport = paths.indexOf('POST /api/v1/activities/bulk');
			expect(enrol).toBeGreaterThan(-1);
			expect(enrol).toBeLessThan(firstImport);
		});

		test('rules are seeded as low-priority regex rules, after the import', async () => {
			const c = connector('cat2');
			c.accounts = [card('cat2-card')];
			const from = wf.calls.length;
			await run(c);
			const rule = wf.db.rules.at(-1);
			expect(rule).toEqual({
				id: 'r1',
				name: 'One',
				pattern: 'x$',
				categoryId: 'cat_groceries',
				matchType: 'regex',
				taxonomyId: 'spending_categories',
				activityType: 'WITHDRAWAL',
				priority: -100,
				isGlobal: true,
			});
			const paths = wf.calls.slice(from).map((x) => x.path);
			expect(paths.indexOf('/api/v1/spending/rules/upsert')).toBeGreaterThan(
				paths.indexOf('/api/v1/activities/bulk'),
			);
		});

		test('later runs leave what you changed in the UI, until the rule table changes', async () => {
			const c = connector('cat3');
			c.accounts = [card('cat3-card')];
			await run(c);
			const rules = wf.db.rules.length;
			wf.db.spending.accountIds = wf.db.spending.accountIds.filter(
				(a) => a !== accountId('cat3-card'),
			);

			await run(c);
			expect(wf.db.spending.accountIds).not.toContain(accountId('cat3-card'));
			expect(wf.db.rules.length).toBe(rules);

			c.rules = [{ id: 'r1', name: 'One', pattern: 'y$', categoryId: 'cat_travel' }];
			await run(c);
			expect(wf.db.rules.length).toBe(rules + 1);
			expect(wf.db.rules.at(-1).pattern).toBe('y$');
		});

		test('a failure only warns: the balances still land, and the next run tries again', async () => {
			const c = connector('cat4');
			c.accounts = [card('cat4-card')];
			wf.failSpending(true);
			const failed = await run(c);
			wf.failSpending(false);
			expect(failed.failed).toEqual([]);
			expect(failed.ok).toEqual(['cat4']);
			expect(c.synced).toBe(1);
			expect(wf.db.activities.some((a) => a.sourceRecordId === 'cat4-card-1')).toBe(true);
			expect(wf.db.spending.accountIds).not.toContain(accountId('cat4-card'));
			const rules = wf.db.rules.length;

			await run(c);
			expect(wf.db.spending.accountIds).toContain(accountId('cat4-card'));
			expect(wf.db.rules.length).toBe(rules + 1);
		});
	});

	describe('operation ids', () => {
		afterEach(() => {
			setSystemTime(NOW);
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
					setSystemTime(daysFromNow(day));
					connector.accounts = [
						{ key, name: key, currency: 'UAH', accountType: 'CASH', transactions },
					];
					const cfg = { ...config, stateFile };
					const summary = await new SyncEngine(cfg, new State(stateFile), client, log).run([
						connector,
					]);
					expect(summary.failed).toEqual([]);
				},
				records: () =>
					wf.db.activities
						.filter((x) => x.idempotencyKey.startsWith(`wfsync:${key}:`))
						.map((x) => x.sourceRecordId),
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
			setSystemTime(NOW);
		});
		const PLUS = ['CREDIT', 'DEPOSIT', 'TRANSFER_IN'];
		const records = (key: string) =>
			wf.db.activities.filter((x) => x.idempotencyKey.startsWith(`wfsync:${key}:`));
		const ids = (key: string) => records(key).map((x) => x.sourceRecordId);
		/** What the account holds in Wealthfolio: the records of wf-sync, added up. */
		const cash = (key: string) =>
			records(key).reduce(
				(sum, x) => sum + (PLUS.includes(x.activityType) ? 1 : -1) * Number(x.amount),
				0,
			);
		/** One account with its own state file; each pass reads it anew, as after a restart. */
		const account = (key: string) => {
			const cfg = { ...config, stateFile: join(dir, `${key}.json`) };
			const connector = new StaticConnector(key, 'x', undefined, {}, ctx());
			return (source: Pick<TransactionsAccount, 'transactions' | 'currentBalance'>) => {
				connector.accounts = [{ key, name: key, currency: 'UAH', accountType: 'CASH', ...source }];
				return new SyncEngine(cfg, new State(cfg.stateFile), client, log).run([connector]);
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
			expect(records('grown').map((x) => [x.sourceRecordId, x.amount])).toEqual([
				['opening', '1000'],
				['a', '100'],
				['b', '0'],
				['adj-1', '50'],
				['c', '20'],
				['adj-2', '10'],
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
			setSystemTime(daysFromNow(121));
			await pass({ transactions: [recent] });
			setSystemTime(daysFromNow(122));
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
				const from = wf.calls.length;
				const said = warnings('asks');
				const summary = await pass({ transactions: [], currentBalance });
				expect(summary.failed).toEqual([]);
				expect(said()).toEqual([]);
				return wf.calls.slice(from).filter((c) => c.path === '/api/v1/activities/search').length;
			};

			expect(await searches('70')).toBe(1);
			expect(await searches('70')).toBe(0);
		});

		test('a refusal keeps the old book: an operation deleted by hand stays deleted', async () => {
			const pass = account('deleted');
			const seen = [op('x', 10, '-100', '900'), op('y', 11, '-50', '850')];
			await pass({ transactions: seen });
			wf.db.activities.splice(
				wf.db.activities.findIndex((r) => r.idempotencyKey === 'wfsync:deleted:x'),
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
			wf.db.activities.push({ accountId: 'elsewhere', idempotencyKey: 'wfsync:refused:a' });
			const summary = await pass({ transactions: [op('a', 10, '-100', '900')] });

			expect(summary.failed.map((f) => f.id)).toEqual(['refused']);
			expect(summary.failed[0]?.error).toContain('Duplicate activity detected');
			expect(book('refused')).toBeUndefined();
			expect(summary.activities).toBe(0);
		});
	});

	describe('what Wealthfolio already holds', () => {
		afterEach(() => {
			wf.db.latest = {};
		});
		const file = (name: string) => join(dir, `held-${name}.json`);
		const pass = (stateFile: string, connector: Connector) =>
			new SyncEngine({ ...config, stateFile }, new State(stateFile), client, log).run([connector]);
		const connector = (id: string, account: AccountData) => {
			const c = new StaticConnector(id, 'x', undefined, {}, ctx());
			c.accounts = [account];
			return c;
		};
		const card = (key: string, name: string): AccountData => ({
			key,
			name,
			currency: 'UAH',
			accountType: 'CASH',
			transactions: [
				{ id: `${key}-1`, time: NOW, amount: '-5', currency: 'UAH', balanceAfter: '95' },
			],
		});
		/** An account wf-sync finds by its provider, as the server holds it. */
		const onServer = (key: string, name: string, trackingMode: string) =>
			wf.db.accounts.push({
				id: `preset-${key}`,
				name,
				provider: 'WF_SYNC',
				providerAccountId: key,
				trackingMode,
			});

		test('an account known by id is used even when its provider is gone', async () => {
			const stateFile = file('known');
			const c = connector('known', {
				key: 'known',
				name: 'Known',
				currency: 'USD',
				accountType: 'CASH',
				holdings: Object.assign(new HoldingsSnapshot(), { cash: { USD: '7' } }),
			});
			expect((await pass(stateFile, c)).failed).toEqual([]);
			const account = wf.db.accounts.find((a) => a.name === 'Known');
			account.provider = null;
			account.providerAccountId = null;

			const summary = await pass(stateFile, c);
			// Later tests look accounts up by these two fields.
			account.provider = 'WF_SYNC';
			account.providerAccountId = 'known';

			expect(summary.failed).toEqual([]);
			expect(wf.db.accounts.filter((a) => a.name === 'Known')).toHaveLength(1);
			expect(wf.db.snapshots.filter((x) => x.accountId === account.id)).toHaveLength(2);
		});

		test('an account in the other mode fails its connector', async () => {
			onServer('mode', 'Mode', 'HOLDINGS');
			const summary = await pass(file('mode'), connector('mode', card('mode', 'Mode')));
			expect(summary.failed).toEqual([
				{ id: 'mode', error: 'Account "Mode" is in HOLDINGS mode, wf-sync needs TRANSACTIONS' },
			]);
			expect(wf.db.activities.filter((x) => x.accountId === 'preset-mode')).toEqual([]);
		});

		test('an account whose mode is not set is used', async () => {
			onServer('notset', 'Not set', 'NOT_SET');
			const summary = await pass(file('notset'), connector('notset', card('notset', 'Not set')));
			expect(summary.failed).toEqual([]);
			expect(summary.ok).toEqual(['notset']);
			expect(wf.db.accounts.filter((a) => a.name === 'Not set')).toHaveLength(1);
			expect(
				wf.db.activities
					.filter((x) => x.accountId === 'preset-notset')
					.map((x) => x.sourceRecordId),
			).toEqual(['opening', 'notset-1']);
		});

		test('an asset known by id is used even when it is no longer a coin in USD', async () => {
			const stateFile = file('kept');
			const seed = new State(stateFile);
			seed.assets.KEPT = { id: 'kept', mode: 'MANUAL' };
			seed.save();
			wf.db.assets.push({
				id: 'kept',
				instrumentSymbol: 'KEPT',
				instrumentType: 'EQUITY',
				quoteCcy: 'EUR',
				quoteMode: 'MANUAL',
			});
			const holdings = new HoldingsSnapshot();
			holdings.addPosition({ symbol: 'KEPT', quantity: '10', priceUsd: 3 });

			const summary = await pass(
				stateFile,
				connector('kept', {
					key: 'kept',
					name: 'Kept',
					currency: 'USD',
					accountType: 'CRYPTOCURRENCY',
					holdings,
				}),
			);

			expect(summary.failed).toEqual([]);
			const account = wf.db.accounts.find((a) => a.providerAccountId === 'kept');
			const snapshot = wf.db.snapshots.find((x) => x.accountId === account.id);
			expect(snapshot.holdings.map((h: any) => h.assetId)).toEqual(['kept']);
			expect(wf.db.assets.filter((a) => a.instrumentSymbol === 'KEPT')).toHaveLength(1);
		});

		test('a last quote with an unreadable time leaves the asset to Wealthfolio', async () => {
			const state = new State(file('odd'));
			state.assets.ODD = { id: 'odd', mode: 'MARKET', createdAt: 0 };
			wf.db.latest = { odd: { quote: { timestamp: 'soon' } } };

			const summary = await new SyncEngine(config, state, client, log).run([]);

			expect(summary.failed).toEqual([]);
			expect(state.assets.ODD?.mode).toBe('MARKET');
			expect(wf.db.modes.filter((m) => m.id === 'odd')).toEqual([]);
		});
	});
});
