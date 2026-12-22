/** What a pass does with the accounts, assets and settings Wealthfolio already has. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	spyOn,
	test,
} from 'bun:test';

import type { Connector } from '../src/connectors/base.ts';
import { SyncEngine } from '../src/engine.ts';
import { createLogger } from '../src/log.ts';
import { type AccountData, HoldingsSnapshot, type TrackingMode } from '../src/models.ts';
import { State } from '../src/state.ts';
import { makeConfig, NOW, StaticConnector } from './engine-fakes.ts';
import { ctx } from './helpers.ts';
import { MemoryWealthfolio } from './memory-wealthfolio.ts';
import { TablePrices } from './table-prices.ts';

describe('what Wealthfolio already holds', () => {
	let wf: MemoryWealthfolio;
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-existing-'));
	const config = makeConfig(dir);
	const log = createLogger('test');

	beforeAll(() => {
		setSystemTime(NOW);
	});
	afterAll(() => {
		setSystemTime();
		rmSync(dir, { recursive: true, force: true });
	});
	beforeEach(() => {
		wf = new MemoryWealthfolio();
	});
	const file = (name: string) => join(dir, `held-${name}.json`);
	const pass = (stateFile: string, connector: Connector) =>
		new SyncEngine({ ...config, stateFile }, new State(stateFile), wf, new TablePrices(), log).run([
			connector,
		]);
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
	/** An account wf-sync finds by its key, as Wealthfolio holds it. */
	const held = (key: string, name: string, mode?: TrackingMode) =>
		wf.stored.push({ id: `preset-${key}`, name, key, mode });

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
		const account = wf.stored.find((a) => a.name === 'Known')!;
		delete account.key;

		const summary = await pass(stateFile, c);

		expect(summary.failed).toEqual([]);
		expect(wf.stored.filter((a) => a.name === 'Known')).toHaveLength(1);
		expect(wf.snapshots.filter((x) => x.accountId === account.id)).toHaveLength(2);
	});

	/** A plugin is loaded without a type check, so its account can come without a key. */
	const keyless = ({ key: _, ...account }: AccountData) => account as AccountData;

	test('a holdings account without a key is not taken for one made by hand', async () => {
		wf.stored.push({ id: 'by-hand', name: 'Savings', mode: 'HOLDINGS' });
		const summary = await pass(
			file('keyless-holdings'),
			connector(
				'keyless-holdings',
				keyless({
					key: 'dropped',
					name: 'No key',
					currency: 'USD',
					accountType: 'CASH',
					holdings: Object.assign(new HoldingsSnapshot(), { cash: { USD: '7' } }),
				}),
			),
		);

		expect(summary.failed).toEqual([]);
		expect(wf.snapshots.filter((x) => x.accountId === 'by-hand')).toEqual([]);
		const created = wf.stored.find((a) => a.name === 'No key')!;
		expect(created.id).not.toBe('by-hand');
		expect(wf.snapshots).toMatchObject([{ accountId: created.id, cash: { USD: '7' } }]);
	});

	test('an account with operations and no key is not taken for one made by hand', async () => {
		wf.stored.push({ id: 'by-hand-card', name: 'Wallet', mode: 'TRANSACTIONS' });
		const summary = await pass(
			file('keyless-card'),
			connector('keyless-card', keyless(card('dropped', 'No key card'))),
		);

		expect(summary.failed).toEqual([]);
		expect(wf.entries.filter((x) => x.accountId === 'by-hand-card')).toEqual([]);
		const created = wf.stored.find((a) => a.name === 'No key card')!;
		expect(created.id).not.toBe('by-hand-card');
		expect(wf.entries.filter((x) => x.accountId === created.id).map((x) => x.id)).toEqual([
			'opening',
			'dropped-1',
		]);
	});

	test('an account in the other mode fails its connector', async () => {
		held('mode', 'Mode', 'HOLDINGS');
		const summary = await pass(file('mode'), connector('mode', card('mode', 'Mode')));
		expect(summary.failed).toEqual([
			{ id: 'mode', error: 'Account "Mode" is in HOLDINGS mode, wf-sync needs TRANSACTIONS' },
		]);
		expect(wf.entries.filter((x) => x.accountId === 'preset-mode')).toEqual([]);
	});

	test('an account whose mode is not set is used', async () => {
		held('notset', 'Not set');
		const summary = await pass(file('notset'), connector('notset', card('notset', 'Not set')));
		expect(summary.failed).toEqual([]);
		expect(summary.ok).toEqual(['notset']);
		expect(wf.stored.filter((a) => a.name === 'Not set')).toHaveLength(1);
		expect(wf.entries.filter((x) => x.accountId === 'preset-notset').map((x) => x.id)).toEqual([
			'opening',
			'notset-1',
		]);
	});

	test('an asset known by id is used even when it is no longer a coin in USD', async () => {
		const stateFile = file('kept');
		const seed = new State(stateFile);
		seed.assets.KEPT = { id: 'kept', mode: 'MANUAL' };
		seed.save();
		// Not a coin quoted in USD, so it has no symbol here.
		wf.coins.push({ id: 'kept', mode: 'MANUAL' });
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
		const account = wf.stored.find((a) => a.key === 'kept')!;
		const snapshot = wf.snapshots.find((x) => x.accountId === account.id)!;
		expect(snapshot.positions.map((h) => h.assetId)).toEqual(['kept']);
		expect(wf.coins.map((a) => a.id)).toEqual(['kept']);
	});

	test('a last quote with an unreadable time leaves the asset to Wealthfolio', async () => {
		const state = new State(file('odd'));
		state.assets.ODD = { id: 'odd', mode: 'MARKET', createdAt: 0 };
		wf.quotes.set('odd', new Date(NaN));

		const summary = await new SyncEngine(config, state, wf, new TablePrices(), log).run([]);

		expect(summary.failed).toEqual([]);
		expect(wf.calls.filter((c) => c === 'lastQuotes')).toHaveLength(1);
		expect(state.assets.ODD?.mode).toBe('MARKET');
		expect(wf.calls).not.toContain('setQuoteMode');
	});

	test('settings that cannot be read only warn: the accounts are still written', async () => {
		wf.settingsFail = true;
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
			'Could not check Wealthfolio base currency: settings are not available',
		]);
		const account = wf.stored.find((a) => a.key === 'settings')!;
		expect(wf.snapshots.filter((x) => x.accountId === account.id)).toMatchObject([
			{ cash: { USD: '3' } },
		]);
	});
});
