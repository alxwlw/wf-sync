/**
 * Every request of a full pass and of a report, written out in full. These literals are what the
 * server gets: they are compared as they are, and never built by the code under test.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';

import { SyncEngine } from '../src/engine.ts';
import { createLogger } from '../src/log.ts';
import { HoldingsSnapshot } from '../src/models.ts';
import { spendingReport } from '../src/report.ts';
import { State } from '../src/state.ts';
import { WealthfolioClient } from '../src/wealthfolio-http.ts';
import { CategorizingConnector, makeConfig, StaticConnector } from './engine-fakes.ts';
import { FakeWorld, NOW } from './fake-world.ts';
import { ctx } from './helpers.ts';
import { fakeWealthfolio, WEALTHFOLIO } from './wealthfolio-server.ts';
import { TablePrices } from './table-prices.ts';

describe('requests to Wealthfolio', () => {
	const wf = fakeWealthfolio();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-requests-'));
	// Not the currency of the fixtures: the request below has to take it from here.
	const config = { ...makeConfig(dir), baseCurrency: 'EUR' };

	beforeAll(() => {
		setSystemTime(NOW);
	});
	afterAll(() => {
		setSystemTime();
		rmSync(dir, { recursive: true, force: true });
	});

	test('a full pass and a report send exactly these requests', async () => {
		wf.db.settings = {};
		wf.db.categories = [
			{ id: 'cat_bills', name: 'Bills', parentId: null },
			{ id: 'cat_bills_software', name: 'Software', parentId: 'cat_bills' },
		];
		wf.db.assets = [
			{
				id: 'obscure',
				instrumentSymbol: 'OBSCURE',
				instrumentType: 'CRYPTO',
				quoteCcy: 'USD',
				quoteMode: 'MARKET',
			},
			{
				id: 'quoted',
				instrumentSymbol: 'QUOTED',
				instrumentType: 'CRYPTO',
				quoteCcy: 'USD',
				quoteMode: 'MARKET',
			},
		];
		wf.db.latest = { quoted: { quote: { timestamp: NOW.toISOString() } } };

		const state = new State(config.stateFile);
		state.assets.OBSCURE = { id: 'obscure', mode: 'MARKET', createdAt: 0 };
		state.assets.QUOTED = { id: 'quoted', mode: 'MARKET', createdAt: 0 };

		const exchange = new StaticConnector('ex', 'x', undefined, {}, ctx(state.connector('ex')));
		const holdings = new HoldingsSnapshot();
		holdings.addPosition({ symbol: 'BTC', name: 'Bitcoin', quantity: '0.5', priceUsd: 100000 });
		holdings.addPosition({ symbol: 'OBSCURE', quantity: '10', priceUsd: 2 });
		holdings.addPosition({ symbol: 'USDT', quantity: '100' });
		holdings.addCash('EUR', '50');
		exchange.accounts = [
			{
				key: 'ex',
				name: 'Exchange',
				currency: 'USD',
				accountType: 'CRYPTOCURRENCY',
				group: 'Crypto',
				holdings,
			},
		];

		const bank = new CategorizingConnector(
			'bank',
			'x',
			undefined,
			{},
			ctx(state.connector('bank')),
		);
		bank.rules = [
			{ id: 'r1', name: 'One', pattern: '\\[mcc 5734\\]$', categoryId: 'cat_bills_software' },
		];
		bank.accounts = [
			{
				key: 'card',
				name: 'Card',
				currency: 'UAH',
				accountType: 'CASH',
				transactions: [
					{
						id: 'buy',
						time: new Date('2028-01-10T10:00:00Z'),
						amount: '-168',
						currency: 'UAH',
						description: 'Software [mcc 5734]',
						original: { amount: '-4', currency: 'USD' },
						metadata: { mcc: 5734 },
						balanceAfter: '832',
					},
					{
						id: 'move',
						time: new Date('2028-01-11T10:00:00Z'),
						amount: '-100',
						currency: 'UAH',
						transfer: { group: 'g1' },
						balanceAfter: '732',
					},
				],
			},
		];

		const world = new FakeWorld({ servers: { 'wealthfolio.test': wf } });
		const client = new WealthfolioClient(WEALTHFOLIO, 'pw', world, createLogger('test'));
		const summary = await new SyncEngine(
			config,
			state,
			client,
			new TablePrices(),
			createLogger('test'),
		).run([exchange, bank]);
		expect(summary.failed).toEqual([]);
		await spendingReport(client, 'Bills', NOW);

		expect(wf.calls).toEqual([
			{ method: 'GET', path: '/api/v1/auth/status', body: undefined },
			{ method: 'POST', path: '/api/v1/auth/login', body: { password: 'pw' } },
			{ method: 'GET', path: '/api/v1/settings', body: undefined },
			{ method: 'PUT', path: '/api/v1/settings', body: { baseCurrency: 'EUR' } },
			{
				method: 'POST',
				path: '/api/v1/market-data/quotes/latest',
				body: { assetIds: ['obscure', 'quoted'] },
			},
			{
				method: 'PUT',
				path: '/api/v1/assets/pricing-mode/obscure',
				body: { quoteMode: 'MANUAL' },
			},
			{ method: 'GET', path: '/api/v1/accounts', body: undefined },
			{
				method: 'POST',
				path: '/api/v1/accounts',
				body: {
					name: 'Exchange',
					accountType: 'CRYPTOCURRENCY',
					group: 'Crypto',
					currency: 'USD',
					providerAccountId: 'ex',
					trackingMode: 'HOLDINGS',
					isDefault: false,
					isActive: true,
					isArchived: false,
					provider: 'WF_SYNC',
				},
			},
			{ method: 'GET', path: '/api/v1/assets', body: undefined },
			{
				method: 'POST',
				path: '/api/v1/assets',
				body: {
					kind: 'INVESTMENT',
					name: 'Bitcoin',
					displayCode: 'BTC',
					isActive: true,
					quoteMode: 'MARKET',
					quoteCcy: 'USD',
					instrumentType: 'CRYPTO',
					instrumentSymbol: 'BTC',
					notes: 'Created by wf-sync',
				},
			},
			{
				method: 'POST',
				path: '/api/v1/snapshots',
				body: {
					accountId: 'acc1',
					holdings: [
						{ assetId: 'asset2', symbol: 'BTC', quantity: '0.5', currency: 'USD' },
						{ assetId: 'obscure', symbol: 'OBSCURE', quantity: '10', currency: 'USD' },
					],
					cashBalances: { EUR: '50', USD: '100' },
				},
			},
			{
				method: 'POST',
				path: '/api/v1/accounts',
				body: {
					name: 'Card',
					accountType: 'CASH',
					currency: 'UAH',
					providerAccountId: 'card',
					trackingMode: 'TRANSACTIONS',
					isDefault: false,
					isActive: true,
					isArchived: false,
					provider: 'WF_SYNC',
				},
			},
			{ method: 'GET', path: '/api/v1/spending/settings', body: undefined },
			{
				method: 'PUT',
				path: '/api/v1/spending/settings',
				body: { accountIds: ['enrolled-by-hand', 'acc3'] },
			},
			{
				method: 'POST',
				path: '/api/v1/activities/search',
				body: { page: 0, pageSize: 500, accountIdFilter: 'acc3' },
			},
			{
				method: 'POST',
				path: '/api/v1/activities/bulk',
				body: {
					creates: [
						{
							accountId: 'acc3',
							sourceSystem: 'WF_SYNC',
							sourceRecordId: 'opening',
							idempotencyKey: 'wfsync:card:opening',
							status: 'POSTED',
							activityType: 'CREDIT',
							activityDate: '2028-01-10T09:59:59.000Z',
							amount: '1000',
							currency: 'UAH',
							notes: 'Opening balance (wf-sync)',
							needsReview: false,
						},
						{
							accountId: 'acc3',
							sourceSystem: 'WF_SYNC',
							sourceRecordId: 'buy',
							idempotencyKey: 'wfsync:card:buy',
							status: 'POSTED',
							activityType: 'WITHDRAWAL',
							activityDate: '2028-01-10T10:00:00.000Z',
							amount: '168',
							currency: 'UAH',
							notes: 'Software [mcc 5734]',
							metadata: '{"mcc":5734,"operationAmount":"-4","operationCurrency":"USD"}',
						},
						{
							accountId: 'acc3',
							sourceSystem: 'WF_SYNC',
							sourceRecordId: 'move',
							idempotencyKey: 'wfsync:card:move',
							status: 'POSTED',
							activityType: 'TRANSFER_OUT',
							activityDate: '2028-01-11T10:00:00.000Z',
							amount: '100',
							currency: 'UAH',
							sourceGroupId: 'g1',
						},
					],
					updates: [],
					deleteIds: [],
				},
			},
			{
				method: 'POST',
				path: '/api/v1/spending/rules/upsert',
				body: {
					id: 'r1',
					name: 'One',
					pattern: '\\[mcc 5734\\]$',
					categoryId: 'cat_bills_software',
					matchType: 'regex',
					taxonomyId: 'spending_categories',
					activityType: 'WITHDRAWAL',
					priority: -100,
					isGlobal: true,
				},
			},
			{
				method: 'PUT',
				path: '/api/v1/market-data/quotes/obscure',
				body: {
					id: 'obscure_wfsync',
					assetId: 'obscure',
					timestamp: '2028-01-15T12:00:00.000Z',
					open: '2',
					high: '2',
					low: '2',
					close: '2',
					adjclose: '2',
					volume: '0',
					currency: 'USD',
					dataSource: 'MANUAL',
					createdAt: '2028-01-15T12:00:00.000Z',
					notes: 'wf-sync',
				},
			},
			{
				method: 'POST',
				path: '/api/v1/market-data/sync',
				body: { assetIds: ['asset2'], refetchAll: false },
			},
			{ method: 'GET', path: '/api/v1/taxonomies/spending_categories', body: undefined },
			{
				method: 'POST',
				path: '/api/v1/spending/cash-activities/search',
				body: {
					categoryIds: ['cat_bills', 'cat_bills_software'],
					activityTypes: ['WITHDRAWAL'],
					startDate: '2027-02-01T00:00:00.000Z',
					offset: 0,
					limit: 200,
				},
			},
		]);
	});
});
