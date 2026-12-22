/** What a pass does with the accounts, assets and settings Wealthfolio already has. */

import { mkdtempSync, rmSync } from 'node:fs';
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

import type { Connector } from '../src/connectors/base.ts';
import { SyncEngine } from '../src/engine.ts';
import { createLogger } from '../src/log.ts';
import { type AccountData, HoldingsSnapshot } from '../src/models.ts';
import { State } from '../src/state.ts';
import { WealthfolioClient } from '../src/wealthfolio-http.ts';
import { makeConfig, NOW, StaticConnector } from './engine-fakes.ts';
import { ctx } from './helpers.ts';
import { fakeWealthfolio } from './wealthfolio-server.ts';

describe('what Wealthfolio already holds', () => {
	const wf = fakeWealthfolio();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-existing-'));
	const config = makeConfig(wf.url, dir);
	const log = createLogger('test');
	const client = new WealthfolioClient(wf.url, 'pw', log);

	beforeAll(() => {
		setSystemTime(NOW);
	});
	afterAll(() => {
		setSystemTime();
		wf.stop();
		rmSync(dir, { recursive: true, force: true });
	});
	afterEach(() => {
		wf.db.latest = {};
		wf.failSettings(false);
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
			wf.db.activities.filter((x) => x.accountId === 'preset-notset').map((x) => x.sourceRecordId),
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

		const from = wf.calls.length;
		const summary = await new SyncEngine(config, state, client, log).run([]);

		expect(summary.failed).toEqual([]);
		expect(
			wf.calls
				.slice(from)
				.filter((c) => c.path === '/api/v1/market-data/quotes/latest')
				.map((c) => c.body),
		).toEqual([{ assetIds: ['odd'] }]);
		expect(state.assets.ODD?.mode).toBe('MARKET');
		expect(wf.db.modes.filter((m) => m.id === 'odd')).toEqual([]);
	});

	test('settings that cannot be read only warn: the accounts are still written', async () => {
		wf.failSettings(true);
		const warn = spyOn(log, 'warn');
		const summary = await pass(
			file('settings'),
			connector('settings', {
				key: 'settings',
				name: 'Settings down',
				currency: 'USD',
				accountType: 'CASH',
				holdings: Object.assign(new HoldingsSnapshot(), { cash: { USD: '3' } }),
			}),
		);
		const warnings = warn.mock.calls.map(([m]) => m);
		warn.mockRestore();

		expect(summary.failed).toEqual([]);
		expect(summary.ok).toEqual(['settings']);
		expect(warnings).toEqual([
			expect.stringMatching(/^Could not check Wealthfolio base currency: HTTP 500 /),
		]);
		const account = wf.db.accounts.find((a) => a.providerAccountId === 'settings');
		expect(wf.db.snapshots.filter((x) => x.accountId === account.id)).toMatchObject([
			{ cashBalances: { USD: '3' } },
		]);
	});
});
