import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';

import { Connector } from '../src/connectors/base.ts';
import { SyncEngine } from '../src/engine.ts';
import { createLogger } from '../src/log.ts';
import { type AccountData, type CashTransaction, HoldingsSnapshot } from '../src/models.ts';
import { State } from '../src/state.ts';
import { WealthfolioClient } from '../src/wealthfolio.ts';
import {
	CategorizingConnector,
	fakeLlama,
	fakeWealthfolio,
	makeConfig,
	NOW,
	StaticConnector,
} from './engine-fakes.ts';
import { ctx } from './helpers.ts';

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

	test('transactions: opening balance, dedupe, drift adjustment', async () => {
		const st = new State(config.stateFile);
		const bank = new StaticConnector('bank', 'x', undefined, {}, ctx(st.connector('bank')));
		const t = (
			id: string,
			h: number,
			amount: string,
			balanceAfter: string,
			extra: Partial<CashTransaction> = {},
		): CashTransaction => ({
			id,
			time: new Date(Date.UTC(2026, 9, 1, h)),
			amount,
			currency: 'UAH',
			balanceAfter,
			description: id,
			...extra,
		});
		const card: AccountData = {
			key: 'bank:card',
			name: 'Card',
			currency: 'UAH',
			accountType: 'CASH',
			currentBalance: '1300',
			transactions: [
				t('b', 11, '-100', '800', { metadata: { transfer: true, transferGroup: 'g1' } }),
				t('a', 10, '-100', '900'),
				t('c', 12, '500', '1300'),
			],
		};
		bank.accounts = [card];

		await new SyncEngine(config, st, client, log).run([bank]);
		const acts = wf.db.activities.filter((x) => x.idempotencyKey.startsWith('wfsync:bank:card'));
		expect(acts.map((x) => [x.activityType, x.amount, x.sourceRecordId])).toEqual([
			['CREDIT', '1000', 'opening'],
			['WITHDRAWAL', '100', 'a'],
			['TRANSFER_OUT', '100', 'b'],
			['DEPOSIT', '500', 'c'],
		]);
		expect(acts[2].sourceGroupId).toBe('g1');
		expect(acts[0].activityDate).toBe('2026-10-01T09:59:59.000Z');
		expect(wf.db.accounts.find((x) => x.providerAccountId === 'bank:card')).toMatchObject({
			trackingMode: 'TRANSACTIONS',
			accountType: 'CASH',
		});

		// Same window again + one new op: only the new one is imported.
		bank.accounts = [
			{ ...card, transactions: [...card.transactions!, t('d', 13, '-300', '1000')] },
		];
		await new SyncEngine(config, new State(config.stateFile), client, log).run([bank]);
		const after = wf.db.activities.filter((x) => x.idempotencyKey.startsWith('wfsync:bank:card'));
		expect(after.map((x) => x.sourceRecordId)).toEqual(['opening', 'a', 'b', 'c', 'd']);

		// Source says balance is 950 but our books say 1000 → adjustment flagged for review.
		bank.accounts = [{ ...card, currentBalance: '950', transactions: [t('e', 14, '0.00', '950')] }];
		await new SyncEngine(config, new State(config.stateFile), client, log).run([bank]);
		const adj = wf.db.activities
			.filter((x) => x.idempotencyKey.startsWith('wfsync:bank:card'))
			.at(-1);
		expect(adj).toMatchObject({ activityType: 'WITHDRAWAL', amount: '50', needsReview: true });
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
		const old = op('old', 200, '-100', '900');
		const recent = op('recent', 1, '-50', '850');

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

		test('an operation past the term is booked once, however often the source returns it', async () => {
			const card = account('ids-repeat');
			for (const day of [0, 1, 2]) await card.pass(day, [old, recent]);

			expect(card.records()).toEqual(['opening', 'old', 'recent']);
			expect(card.book().balance).toBe('850');
		});

		test('an id lives while the source returns the operation, whatever the gap between runs', async () => {
			const card = account('ids-gap');
			// Days 100 → 250: the daemon was off for longer than the term.
			for (const day of [0, 100, 250, 251]) await card.pass(day, [old, recent]);

			expect(card.records()).toEqual(['opening', 'old', 'recent']);
		});

		test('an id the source stopped returning is dropped 120 days later', async () => {
			const card = account('ids-drop');
			await card.pass(0, [op('gone', 119, '-100', '900'), recent]);
			await card.pass(120, [recent]);
			expect(Object.keys(card.book().ids).sort()).toEqual(['gone', 'recent']);

			await card.pass(121, [recent]);
			expect(Object.keys(card.book().ids)).toEqual(['recent']);
			expect(card.records()).toEqual(['opening', 'gone', 'recent']);
		});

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
