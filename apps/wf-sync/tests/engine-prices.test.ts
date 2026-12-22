/** What a pass does with prices: quote modes, the quotes it pushes and what happens when they fail. */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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

import type { Config } from '../src/config.ts';
import { SyncEngine } from '../src/engine.ts';
import type { Logger } from '../src/log.ts';
import { type AccountData, HoldingsSnapshot, type Position } from '../src/models.ts';
import { State } from '../src/state.ts';
import { makeConfig, NOW, StaticConnector } from './engine-fakes.ts';
import { ctx } from './helpers.ts';
import { MemoryWealthfolio } from './memory-wealthfolio.ts';
import { TablePrices } from './table-prices.ts';

const HOUR = 3_600_000;

describe('prices in a pass', () => {
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-prices-'));
	let wf: MemoryWealthfolio;
	let state: State;
	let config: Config;
	let warnings: string[];
	let infos: string[];
	let made = 0;
	const log: Logger = {
		debug: () => {},
		info: (m) => infos.push(m),
		warn: (m) => warnings.push(m),
		error: (m) => warnings.push(m),
		child: () => log,
	};

	beforeAll(() => {
		setSystemTime(NOW);
	});
	afterAll(() => {
		setSystemTime();
		rmSync(dir, { recursive: true, force: true });
	});
	beforeEach(() => {
		wf = new MemoryWealthfolio();
		warnings = [];
		infos = [];
		config = { ...makeConfig(dir), stateFile: join(dir, `prices-${++made}.json`) };
		state = new State(config.stateFile);
	});

	const account = (name: string, ...positions: Position[]): AccountData => ({
		key: name,
		name,
		currency: 'USD',
		accountType: 'CRYPTOCURRENCY',
		holdings: Object.assign(new HoldingsSnapshot(), { positions }),
	});
	const pass = (...accounts: AccountData[]) => {
		const c = new StaticConnector('static', 'x', undefined, {}, ctx());
		c.accounts = accounts;
		return new SyncEngine(config, state, wf, new TablePrices(), log).run([c]);
	};
	/** A MARKET asset both sides already know, first seen that long ago. */
	const known = (symbol: string, age: number) => {
		const id = `id-${symbol}`;
		wf.coins.push({ id, symbol, mode: 'MARKET' });
		state.assets[symbol] = { id, mode: 'MARKET', createdAt: NOW.getTime() - age };
	};
	const coin = (symbol: string) => wf.coins.find((c) => c.symbol === symbol)!;

	test('a coin in manual_symbols is created as MANUAL and quoted in the same pass', async () => {
		config.pricing = { manualSymbols: ['WBT'], exchanges: [] };

		await pass(
			account(
				'Wallet',
				{ symbol: 'WBT', quantity: '2', priceUsd: 30 },
				{ symbol: 'BTC', quantity: '1', priceUsd: 100_000 },
			),
		);

		expect(coin('WBT').mode).toBe('MANUAL');
		expect(state.assets.WBT!.mode).toBe('MANUAL');
		expect(wf.prices).toEqual([{ assetId: coin('WBT').id, usd: 30, at: NOW }]);
		expect(wf.refreshed).toEqual([[coin('BTC').id]]);
	});

	test('a coin without a price of its own is asked of the exchanges in the config', async () => {
		config.pricing = { manualSymbols: [], exchanges: ['gate'] };
		const c = new StaticConnector('static', 'x', undefined, {}, ctx());
		c.accounts = [account('Wallet', { symbol: 'NIL', quantity: '4' })];
		const prices = new TablePrices({ tickers: { gate: { 'NIL/USDT': 0.5 } } });

		await new SyncEngine(config, state, wf, prices, log).run([c]);

		expect(warnings).toEqual([]);
	});

	test('a coin without a price is kept and warned about', async () => {
		await pass(account('Wallet', { symbol: 'XYZ', quantity: '4' }));

		expect(wf.snapshots[0]!.positions).toEqual([
			{ assetId: coin('XYZ').id, symbol: 'XYZ', quantity: '4' },
		]);
		expect(warnings).toEqual([
			'Wallet: no USD price found for XYZ; relying on Wealthfolio market data',
		]);
		expect(wf.prices).toEqual([]);
	});

	test('a price of zero from DefiLlama is a price: the position is dust, not unpriced', async () => {
		const c = new StaticConnector('static', 'x', undefined, {}, ctx());
		c.accounts = [account('Wallet', { symbol: 'NIL', quantity: '4', priceRef: 'coingecko:nil' })];
		const prices = new TablePrices({ coins: { 'coingecko:nil': { usd: 0 } } });

		await new SyncEngine(config, state, wf, prices, log).run([c]);

		expect(wf.snapshots[0]!.positions).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test('each account is written with its own valued holdings, dust is only logged', async () => {
		const debug: string[] = [];
		const c = new StaticConnector('static', 'x', undefined, {}, ctx());
		const first = account(
			'First',
			{ symbol: 'aaa', quantity: '3', priceUsd: 2 },
			{ symbol: 'low', quantity: '0.1', priceUsd: 4 },
		);
		const bank: AccountData = {
			key: 'Bank',
			name: 'Bank',
			currency: 'UAH',
			accountType: 'CASH',
			transactions: [],
		};
		const second = account('Second', { symbol: 'BBB', quantity: '5', priceUsd: 7 });
		const returned = [first, bank, second];
		// The engine gets these very objects, not the clones StaticConnector hands out.
		c.fetch = async () => returned;
		const before = structuredClone(returned);

		const summary = await new SyncEngine(config, state, wf, new TablePrices(), {
			...log,
			debug: (m) => debug.push(m),
		}).run([c]);

		expect(wf.snapshots.map((s) => s.positions)).toEqual([
			[{ assetId: coin('AAA').id, symbol: 'AAA', quantity: '3' }],
			[{ assetId: coin('BBB').id, symbol: 'BBB', quantity: '5' }],
		]);
		expect(debug).toEqual(['First: dust 0.1 LOW (~$0.40) skipped']);
		expect(summary.totalUsd).toBe(41);
		expect(returned).toEqual(before);
	});

	test('one coin in two accounts gets one quote, at the first price', async () => {
		config.pricing = { manualSymbols: ['OBSCURE'], exchanges: [] };

		await pass(
			account('First', { symbol: 'OBSCURE', quantity: '5', priceUsd: 2 }),
			account('Second', { symbol: 'OBSCURE', quantity: '7', priceUsd: 3 }),
		);

		expect(wf.prices).toEqual([{ assetId: coin('OBSCURE').id, usd: 2, at: NOW }]);
	});

	/** A MANUAL asset both sides already know, old enough to be due were it MARKET. */
	const manual = (symbol: string) => {
		known(symbol, 7 * HOUR);
		coin(symbol).mode = 'MANUAL';
		state.assets[symbol]!.mode = 'MANUAL';
	};

	test('a coin wf-sync prices itself is not said to rely on market data', async () => {
		config.pricing = { manualSymbols: ['NEW'], exchanges: [] };
		manual('XYZ');

		await pass(
			account('Wallet', { symbol: 'XYZ', quantity: '4' }, { symbol: 'NEW', quantity: '1' }),
		);

		expect(warnings).toEqual([
			'Wallet: no USD price found for XYZ; it is priced by wf-sync, so it gets no new quote',
			'Wallet: no USD price found for NEW; it is priced by wf-sync, so it gets no new quote',
		]);
	});

	test('a coin still MARKET keeps the market text even when manual_symbols names it', async () => {
		config.pricing = { manualSymbols: ['XYZ'], exchanges: [] };
		known('XYZ', HOUR);
		const c = new StaticConnector('static', 'x', undefined, {}, ctx());
		c.accounts = [account('Wallet', { symbol: 'XYZ', quantity: '4' })];

		// A dry run changes no quote mode, so the asset is still MARKET when it is warned about.
		await new SyncEngine(config, state, wf, new TablePrices(), log).run([c], { dryRun: true });

		expect(warnings).toEqual([
			'Wallet: no USD price found for XYZ; relying on Wealthfolio market data',
		]);
	});

	const pricedInSecond = () => [
		account('First', { symbol: 'XYZ', quantity: '4' }),
		account('Second', { symbol: 'XYZ', quantity: '1', priceUsd: 5 }),
	];

	test('a coin wf-sync prices itself and another account prices is quoted from that one', async () => {
		manual('XYZ');

		await pass(...pricedInSecond());

		expect(warnings).toEqual([
			'First: no USD price found for XYZ; its quote comes from another account',
		]);
		expect(wf.prices).toEqual([{ assetId: coin('XYZ').id, usd: 5, at: NOW }]);
	});

	test('a MARKET coin priced in another account keeps the market text', async () => {
		known('XYZ', HOUR);

		await pass(...pricedInSecond());

		expect(warnings).toEqual([
			'First: no USD price found for XYZ; relying on Wealthfolio market data',
		]);
		expect(wf.prices).toEqual([]);
	});

	test('quotes are not asked for when no asset is due', async () => {
		known('FRESH', HOUR);
		manual('MINE');

		await pass();

		expect(wf.calls).not.toContain('lastQuotes');
	});

	test('quotes are asked only about the assets that are due', async () => {
		config.pricing = { manualSymbols: ['LISTED'], exchanges: [] };
		known('LISTED', 7 * HOUR);
		known('FRESH', HOUR);
		known('DUE', 7 * HOUR);
		manual('MINE');
		const asked = spyOn(wf, 'lastQuotes');

		await pass();

		expect(asked.mock.calls).toEqual([[['id-DUE']]]);
	});

	test('quotes that cannot be read switch nothing', async () => {
		known('DUE', 7 * HOUR);
		wf.failing.add('lastQuotes');

		const summary = await pass();

		expect(state.assets.DUE!.mode).toBe('MARKET');
		expect(wf.calls).toContain('lastQuotes');
		expect(wf.calls).not.toContain('setQuoteMode');
		expect(warnings).toEqual(['Could not read latest quotes: lastQuotes failed']);
		expect(summary.failed).toEqual([]);
	});

	test('an asset that could not be switched stays MARKET and is tried on the next pass', async () => {
		known('DUE', 7 * HOUR);
		wf.failing.add('setQuoteMode');

		await pass();

		expect(state.assets.DUE!.mode).toBe('MARKET');
		expect(warnings).toEqual(['DUE: could not switch to MANUAL: setQuoteMode failed']);

		wf.failing.clear();
		await pass();

		expect(state.assets.DUE!.mode).toBe('MANUAL');
		expect(coin('DUE').mode).toBe('MANUAL');
	});

	/** The mode of an asset as the next process would read it. */
	const saved = (symbol: string) => new State(config.stateFile).assets[symbol]?.mode;
	/** A pass without connectors: nothing but the audit of assets can change or save the state. */
	const audit = () => new SyncEngine(config, state, wf, new TablePrices(), log).run([]);

	test('a coin added to manual_symbols later is switched on the next run', async () => {
		config.pricing = { manualSymbols: ['WBT'], exchanges: [] };
		known('WBT', 0);
		wf.quotes.set('id-WBT', NOW);

		await pass(account('Wallet', { symbol: 'WBT', quantity: '2', priceUsd: 30 }));

		expect(wf.calls).not.toContain('lastQuotes');
		expect(coin('WBT').mode).toBe('MANUAL');
		expect(saved('WBT')).toBe('MANUAL');
		expect(wf.prices).toEqual([{ assetId: 'id-WBT', usd: 30, at: NOW }]);
		expect(wf.refreshed).toEqual([]);
		expect(infos).toContain('WBT: listed in manual_symbols — switched to wf-sync prices (MANUAL)');
	});

	test('a listed coin that could not be switched stays MARKET and is tried on the next run', async () => {
		config.pricing = { manualSymbols: ['WBT'], exchanges: [] };
		known('WBT', 0);
		state.assets.WBT!.createdAt = 0;
		wf.failing.add('setQuoteMode');

		await audit();

		expect(state.assets.WBT!.mode).toBe('MARKET');
		expect(warnings).toEqual(['WBT: could not switch to MANUAL: setQuoteMode failed']);
		// Nothing was switched, so nothing is saved.
		expect(existsSync(config.stateFile)).toBe(false);

		wf.failing.clear();
		await pass();

		expect(state.assets.WBT!.mode).toBe('MANUAL');
		expect(coin('WBT').mode).toBe('MANUAL');
	});

	test('a listed coin is switched and saved even when quotes cannot be read', async () => {
		config.pricing = { manualSymbols: ['WBT'], exchanges: [] };
		known('WBT', 0);
		known('DUE', 0);
		state.assets.DUE!.createdAt = 0;
		wf.failing.add('lastQuotes');

		await audit();

		expect(saved('WBT')).toBe('MANUAL');
		expect(saved('DUE')).toBe('MARKET');
		expect(wf.calls.filter((c) => c === 'setQuoteMode' || c === 'lastQuotes')).toEqual([
			'setQuoteMode',
			'lastQuotes',
		]);
	});

	/** Wealthfolio refuses to switch one asset only. */
	const refuseSwitchOf = (assetId: string) => {
		const real = wf.setQuoteMode.bind(wf);
		spyOn(wf, 'setQuoteMode').mockImplementation(async (id, mode) => {
			if (id === assetId) throw new Error('refused');
			await real(id, mode);
		});
	};

	test('a listed coin that was switched is saved although a later one was refused', async () => {
		config.pricing = { manualSymbols: ['AAA', 'BBB'], exchanges: [] };
		known('AAA', 0);
		known('BBB', 0);
		refuseSwitchOf('id-BBB');

		await audit();

		expect(saved('AAA')).toBe('MANUAL');
		expect(saved('BBB')).toBe('MARKET');
		expect(warnings).toEqual(['BBB: could not switch to MANUAL: refused']);
	});

	test('an unquoted coin that was switched is saved although a later one was refused', async () => {
		config.pricing = { manualSymbols: [], exchanges: [] };
		known('AAA', 0);
		known('BBB', 0);
		state.assets.AAA!.createdAt = 0;
		state.assets.BBB!.createdAt = 0;
		refuseSwitchOf('id-BBB');

		await audit();

		expect(saved('AAA')).toBe('MANUAL');
		expect(saved('BBB')).toBe('MARKET');
		expect(warnings).toEqual(['BBB: could not switch to MANUAL: refused']);
	});

	test('a coin taken off the list stays MANUAL', async () => {
		manual('WBT');

		await pass();

		expect(wf.calls).not.toContain('setQuoteMode');
		expect(state.assets.WBT!.mode).toBe('MANUAL');
	});

	test('a dry run switches nothing', async () => {
		config.pricing = { manualSymbols: ['WBT'], exchanges: [] };
		known('WBT', 0);

		await new SyncEngine(config, state, wf, new TablePrices(), log).run([], { dryRun: true });

		expect(wf.calls).toEqual([]);
		expect(existsSync(config.stateFile)).toBe(false);
	});

	test('a quote that could not be saved does not stop the others', async () => {
		config.pricing = { manualSymbols: ['AAA', 'BBB'], exchanges: [] };
		wf.failing.add('putQuote');

		const summary = await pass(
			account(
				'Wallet',
				{ symbol: 'AAA', quantity: '1', priceUsd: 2 },
				{ symbol: 'BBB', quantity: '1', priceUsd: 3 },
			),
		);

		expect(wf.calls.filter((c) => c === 'putQuote')).toHaveLength(2);
		expect(warnings).toEqual([
			'Could not save manual quote for AAA: putQuote failed',
			'Could not save manual quote for BBB: putQuote failed',
		]);
		expect(summary.failed).toEqual([]);
	});

	test('a refused refresh only warns', async () => {
		wf.failing.add('refreshQuotes');

		const summary = await pass(account('Wallet', { symbol: 'BTC', quantity: '1', priceUsd: 5 }));

		expect(wf.calls).toContain('refreshQuotes');
		expect(warnings).toEqual(['Market data sync request failed: refreshQuotes failed']);
		expect(summary.failed).toEqual([]);
		expect(summary.ok).toEqual(['static']);
	});
});
