/** The price rules: which source prices a position, what an account holds, and what becomes of quotes. */

import { describe, expect, test } from 'bun:test';

import { HoldingsSnapshot, type Position } from '../src/models.ts';
import {
	awaitingReview,
	changedModes,
	listedForManual,
	manualQuotes,
	newAssetMode,
	type PricingRules,
	reviewQuotes,
	startMode,
	valueHoldings,
} from '../src/pricing.ts';
import type { AssetState } from '../src/state.ts';
import { TablePrices } from './table-prices.ts';

interface World {
	/** DefiLlama id → price. An id left out is unknown to it. */
	coins?: Record<string, { usd: number; confidence?: number }>;
	/** Exchange → pair → last price. */
	tickers?: Record<string, Record<string, number>>;
}

/** The price of each symbol, and what was asked for it in order: "coins a,b", "tickers gate". */
async function price(
	positions: Position[],
	world: World,
	exchanges: string[] = [],
): Promise<{ usd: Record<string, number>; asked: string[] }> {
	const source = new TablePrices(world);
	const { prices } = await valueHoldings([snapshot(positions)], source, {
		minValueUsd: 0,
		stablecoinsAsCash: false,
		pricing: { manualSymbols: [], exchanges },
	});
	return {
		usd: Object.fromEntries(prices),
		asked: source.asked,
	};
}

const held = (symbol: string, more: Partial<Position> = {}): Position => ({
	symbol,
	quantity: '1',
	...more,
});

const snapshot = (positions: Position[], cash: Record<string, string> = {}): HoldingsSnapshot =>
	Object.assign(new HoldingsSnapshot(), { positions, cash });

/** The valuation under the default rules: a minimum of one dollar, stablecoins as cash. */
const value = (
	snapshots: HoldingsSnapshot[],
	rules: Partial<PricingRules> = {},
	world: World = {},
) =>
	valueHoldings(snapshots, new TablePrices(world), {
		minValueUsd: 1,
		stablecoinsAsCash: true,
		pricing: { manualSymbols: [], exchanges: [] },
		...rules,
	});

describe('the order of price sources', () => {
	test("a connector's own price is used without a lookup, stablecoins stay at 1", async () => {
		const got = await price(
			[held('TKN', { priceUsd: 259 }), held('USDC', { priceUsd: 0.9993 })],
			{ tickers: { binance: {} } },
			['binance'],
		);
		expect(got).toEqual({ usd: { TKN: 259, USDC: 1 }, asked: [] });
	});

	test('every coin id goes in one lookup', async () => {
		const got = await price(
			[
				held('AAA', { priceRef: 'coingecko:a' }),
				held('BBB', { priceRef: 'coingecko:b' }),
				held('CCC', { priceRef: 'coingecko:a' }),
			],
			{},
		);
		expect(got.asked).toEqual(['coins coingecko:a,coingecko:b']);
	});

	test('a DefiLlama price is trusted from a confidence of 0.9, or without one', async () => {
		const got = await price(
			[
				held('AAA', { priceRef: 'coingecko:a' }),
				held('BBB', { priceRef: 'coingecko:b' }),
				held('CCC', { priceRef: 'coingecko:c' }),
			],
			{
				coins: {
					'coingecko:a': { usd: 5, confidence: 0.9 },
					'coingecko:b': { usd: 5, confidence: 0.89 },
					'coingecko:c': { usd: 5 },
				},
				tickers: { binance: { 'AAA/USDT': 7, 'BBB/USDT': 7, 'CCC/USDT': 7 } },
			},
			['binance'],
		);
		expect(got.usd).toEqual({ AAA: 5, BBB: 7, CCC: 5 });
	});

	test('a token known by its contract is not priced by a symbol it may share with another coin', async () => {
		const got = await price(
			[held('AAA', { priceRef: 'ethereum:0xa' }), held('BBB', { priceRef: 'ethereum:0xb' })],
			{
				coins: { 'ethereum:0xb': { usd: 5 } },
				tickers: { binance: { 'AAA/USDT': 0.9, 'BBB/USDT': 0.9 } },
			},
			['binance'],
		);
		expect(got).toEqual({ usd: { BBB: 5 }, asked: ['coins ethereum:0xa,ethereum:0xb'] });
	});

	test("the position's own exchange is asked first, then the list", async () => {
		const got = await price(
			[held('GT', { priceExchange: 'gate' })],
			{ tickers: { gate: { 'GT/USDT': 4 }, binance: { 'GT/USDT': 5 } } },
			['binance', 'gate'],
		);
		expect(got).toEqual({ usd: { GT: 4 }, asked: ['tickers gate'] });
	});

	test('an exchange without the pair passes the turn on, and is asked once', async () => {
		const got = await price(
			[held('AAA'), held('BBB')],
			{ tickers: { binance: {}, okx: { 'AAA/USDT': 2, 'BBB/USDT': 3 } } },
			['binance', 'okx'],
		);
		expect(got).toEqual({
			usd: { AAA: 2, BBB: 3 },
			asked: ['tickers binance', 'tickers okx'],
		});
	});

	test('USDT comes before USD, USD before USDC', async () => {
		const got = await price(
			[held('AAA'), held('BBB'), held('CCC')],
			{
				tickers: {
					binance: {
						'AAA/USDT': 1,
						'AAA/USD': 2,
						'AAA/USDC': 3,
						'BBB/USD': 2,
						'BBB/USDC': 3,
						'CCC/USDC': 3,
					},
				},
			},
			['binance'],
		);
		expect(got.usd).toEqual({ AAA: 1, BBB: 2, CCC: 3 });
	});

	test('a price of zero from the connector is no price', async () => {
		const got = await price(
			[held('AAA', { priceUsd: 0 })],
			{ tickers: { binance: { 'AAA/USDT': 6 } } },
			['binance'],
		);
		expect(got.usd).toEqual({ AAA: 6 });
	});

	test('a ticker is looked up by the symbol as the connector gave it', async () => {
		const got = await price(
			[held('stETH')],
			{ tickers: { gate: { 'stETH/USDT': 2, 'STETH/USDT': 9 } } },
			['gate'],
		);
		expect(Object.values(got.usd)).toEqual([2]);
	});

	test('a coin nobody prices is left without a price', async () => {
		const got = await price([held('XYZ')], { tickers: { binance: {} } }, ['binance']);
		expect(got.usd).toEqual({});
	});
});

describe('what an account holds', () => {
	test('a stablecoin becomes USD cash, whatever it is worth', async () => {
		const got = await value([
			snapshot([held('USDT', { quantity: '100' }), held('usdc', { quantity: '0.4' })], {
				EUR: '50',
			}),
		]);
		const [account] = got.snapshots;
		expect(account!.holdings.cash).toEqual({ EUR: '50', USD: '100.4' });
		expect(account!.holdings.positions).toEqual([]);
		expect(account!.dust).toEqual([]);
		expect(account!.totalUsd).toBe(100.4);
	});

	test('a stablecoin stays a coin when the rule is off', async () => {
		const got = await value([snapshot([held('USDT', { quantity: '100' })])], {
			stablecoinsAsCash: false,
		});
		const [account] = got.snapshots;
		expect(account!.holdings.positions).toEqual([{ symbol: 'USDT', quantity: '100' }]);
		expect(account!.holdings.cash).toEqual({});
		expect(account!.totalUsd).toBe(100);
	});

	test('dust is what is worth less than the minimum, not the minimum itself', async () => {
		const got = await value([
			snapshot([
				held('EDGE', { quantity: '0.5', priceUsd: 2 }),
				held('LOW', { quantity: '0.4', priceUsd: 2 }),
			]),
		]);
		const [account] = got.snapshots;
		expect(account!.holdings.positions.map((p) => p.symbol)).toEqual(['EDGE']);
		expect(account!.dust).toEqual([{ symbol: 'LOW', quantity: '0.4', usd: 0.8 }]);
	});

	test('dust sets no price', async () => {
		const got = await value([
			snapshot([held('AAA', { quantity: '0.1', priceUsd: 2 })]),
			snapshot([held('AAA', { quantity: '10', priceUsd: 3 })]),
		]);
		expect(got.prices).toEqual(new Map([['AAA', 3]]));
	});

	test('every price found for a coin is told, that of dust too', async () => {
		const got = await value([
			snapshot([held('aaa', { quantity: '0.1', priceUsd: 2 }), held('NIL')]),
			snapshot([held('AAA', { quantity: '10', priceUsd: 3 })]),
		]);
		expect(got.allPrices).toEqual(new Map([['AAA', [2, 3]]]));
	});

	test('the assumed price of a stablecoin and a price of zero are not told', async () => {
		const got = await value(
			[snapshot([held('USDC', { priceUsd: 0.2 }), held('AAA', { priceRef: 'coingecko:a' })])],
			{ stablecoinsAsCash: false },
			{ coins: { 'coingecko:a': { usd: 0 } } },
		);
		expect(got.allPrices).toEqual(new Map());
	});

	test('the first price of a coin is its price in every account', async () => {
		const got = await value([
			snapshot([held('AAA', { priceUsd: 2 })]),
			snapshot([held('AAA', { priceUsd: 3 })]),
		]);
		expect(got.prices).toEqual(new Map([['AAA', 2]]));
		expect(got.snapshots.map((s) => s.totalUsd)).toEqual([2, 2]);
	});

	test('a coin priced only in a later account counts from there', async () => {
		const got = await value([
			snapshot([held('XYZ', { quantity: '2' })]),
			snapshot([held('XYZ', { quantity: '2', priceUsd: 5 })]),
		]);
		expect(got.snapshots.map((s) => s.holdings.positions.map((p) => p.symbol))).toEqual([
			['XYZ'],
			['XYZ'],
		]);
		expect(got.snapshots.map((s) => s.unpriced)).toEqual([['XYZ'], []]);
		expect(got.snapshots.map((s) => s.totalUsd)).toEqual([0, 10]);
	});

	test('a coin left out or left unpriced is named in upper case', async () => {
		const got = await value([
			snapshot([held('stXYZ'), held('stLOW', { quantity: '0.4', priceUsd: 2 })]),
		]);
		const [account] = got.snapshots;
		expect(account!.unpriced).toEqual(['STXYZ']);
		expect(account!.dust).toEqual([{ symbol: 'STLOW', quantity: '0.4', usd: 0.8 }]);
	});

	test('one coin in two spellings is one position', async () => {
		const got = await value([
			snapshot([held('eth', { priceUsd: 10 }), held('ETH', { quantity: '2', priceUsd: 10 })]),
		]);
		expect(got.snapshots[0]!.holdings.positions).toEqual([
			{ symbol: 'ETH', quantity: '3', priceUsd: 10 },
		]);
	});

	test('an empty currency is dropped, other fiat is not counted in dollars', async () => {
		const got = await value([snapshot([], { EUR: '50', UAH: '0', USD: '5' })]);
		expect(got.snapshots[0]!.holdings.cash).toEqual({ EUR: '50', USD: '5' });
		expect(got.snapshots[0]!.totalUsd).toBe(5);
	});

	test('a DefiLlama price of zero is a price: the coin is dust', async () => {
		const got = await value(
			[snapshot([held('AAA', { quantity: '5', priceRef: 'coingecko:a' })])],
			{},
			{ coins: { 'coingecko:a': { usd: 0 } } },
		);
		const [account] = got.snapshots;
		expect(account!.holdings.positions).toEqual([]);
		expect(account!.dust).toEqual([{ symbol: 'AAA', quantity: '5', usd: 0 }]);
		expect(account!.unpriced).toEqual([]);
	});

	test('the snapshots passed in are not changed', async () => {
		const passed = [snapshot([held('eth'), held('USDT')])];
		const before = structuredClone(passed);
		await value(passed);
		expect(passed).toEqual(before);
	});
});

describe('quote mode and quote terms', () => {
	const now = new Date('2030-03-10T08:30:00Z');
	const HOUR = 3_600_000;
	const DAY = 24 * HOUR;
	const ago = (ms: number) => new Date(now.getTime() - ms);
	const market = (id: string): AssetState => ({ id, mode: 'MARKET', createdAt: 0 });
	const quote = (age: number, usd = 1) => ({ at: ago(age), usd });
	const listing = (...manualSymbols: string[]): PricingRules => ({
		minValueUsd: 1,
		stablecoinsAsCash: true,
		pricing: { manualSymbols, exchanges: [] },
	});

	test('a MARKET asset is reviewed once it has waited longer than six hours', () => {
		const assets: Record<string, AssetState> = {
			OLDER: { id: 'older', mode: 'MARKET', createdAt: now.getTime() - 7 * HOUR },
			EDGE: { id: 'edge', mode: 'MARKET', createdAt: now.getTime() - 6 * HOUR },
			DUE: { id: 'due', mode: 'MARKET', createdAt: now.getTime() - 6 * HOUR - 1 },
			MINE: { id: 'mine', mode: 'MANUAL', createdAt: 0 },
			BARE: { id: 'bare', mode: 'MARKET' },
		};

		const due = awaitingReview(assets, listing(), now);

		expect(due).toEqual([
			['OLDER', assets.OLDER!],
			['DUE', assets.DUE!],
			['BARE', assets.BARE!],
		]);
	});

	test('a listed MARKET asset is to be switched at any age, quoted or not', () => {
		const assets: Record<string, AssetState> = {
			WBT: { id: 'wbt', mode: 'MARKET', createdAt: now.getTime() },
			POL: { id: 'pol', mode: 'MANUAL', createdAt: 0 },
			BTC: market('btc'),
		};

		expect(listedForManual(assets, listing('WBT', 'POL'))).toEqual([['WBT', assets.WBT!]]);
	});

	test('a listed asset is not reviewed by its quotes', () => {
		const assets: Record<string, AssetState> = { WBT: { id: 'wbt', mode: 'MARKET' } };

		expect(awaitingReview(assets, listing('WBT'), now)).toEqual([]);
	});

	test('an asset that never had a quote is to be switched, a quoted one is not', () => {
		const silent = market('silent');

		const found = reviewQuotes(
			[
				['SILENT', silent],
				['QUOTED', market('quoted')],
			],
			new Map([['quoted', quote(HOUR)]]),
			new Map(),
			now,
		);

		expect(found).toEqual([{ kind: 'never-quoted', symbol: 'SILENT', asset: silent }]);
		expect(found[0]?.kind === 'never-quoted' && found[0].asset).toBe(silent);
	});

	test('a quote is stale after four days, not at four days', () => {
		const last = ago(4 * DAY + 1);

		const found = reviewQuotes(
			[
				['EDGE', market('edge')],
				['OLD', market('old')],
			],
			new Map([
				['edge', quote(4 * DAY)],
				['old', { at: last, usd: 1 }],
			]),
			new Map(),
			now,
		);

		expect(found).toEqual([{ kind: 'stale', symbol: 'OLD', last }]);
	});

	test('a quote with an unreadable time is a quote, and never stale', () => {
		const found = reviewQuotes(
			[['ODD', market('odd')]],
			new Map([['odd', { at: new Date(NaN), usd: 1 }]]),
			new Map(),
			now,
		);

		expect(found).toEqual([]);
	});

	/** What is said about one coin with this market quote and these prices of its own. */
	const compared = (last: { at: Date; usd: number }, ...own: number[]) =>
		reviewQuotes([['AAA', market('a')]], new Map([['a', last]]), new Map([['AAA', own]]), now);

	test('a quote more than three times off the price of the coin is of another coin', () => {
		expect(compared(quote(HOUR, 3), 1)).toEqual([]);
		expect(compared(quote(HOUR, 1), 3)).toEqual([]);
		expect(compared(quote(HOUR, 3.01), 1)).toEqual([
			{ kind: 'another-coin', symbol: 'AAA', asset: market('a'), quoted: 3.01, usd: 1 },
		]);
		expect(compared(quote(HOUR, 1), 3.01)).toEqual([
			{ kind: 'another-coin', symbol: 'AAA', asset: market('a'), quoted: 1, usd: 3.01 },
		]);
	});

	test('one price near the quote is enough to trust it', () => {
		expect(compared(quote(HOUR, 0.9), 1e-9, 0.91)).toEqual([]);
	});

	test('a quote is not compared without a price, without a value or when it is stale', () => {
		expect(compared(quote(HOUR, 9))).toEqual([]);
		expect(compared(quote(HOUR, NaN), 1)).toEqual([]);
		expect(compared(quote(4 * DAY + 1, 9), 1).map((f) => f.kind)).toEqual(['stale']);
	});

	test('a token nobody prices by its contract starts as MANUAL, any other coin as the list says', () => {
		const token = held('AAA', { priceRef: 'ethereum:0xa' });
		const start = (p: Position, prices: [string, number][] = [], rules = listing()) =>
			startMode(p, new Map(prices), rules);

		expect(start(token)).toBe('MANUAL');
		expect(start(token, [['AAA', 2]])).toBe('MARKET');
		expect(start(held('AAA', { priceRef: 'coingecko:a' }))).toBe('MARKET');
		expect(start(held('AAA'))).toBe('MARKET');
		expect(start(held('AAA'), [['AAA', 2]], listing('AAA'))).toBe('MANUAL');
	});

	test('a coin in manual_symbols starts as MANUAL, any other as MARKET', () => {
		const rules: PricingRules = {
			minValueUsd: 1,
			stablecoinsAsCash: true,
			pricing: { manualSymbols: ['WBT'], exchanges: [] },
		};

		expect(newAssetMode('WBT', rules)).toBe('MANUAL');
		expect(newAssetMode('BTC', rules)).toBe('MARKET');
	});

	test('wf-sync quotes MANUAL assets only, and only those it has a price for', () => {
		const quotes = manualQuotes(
			new Map([
				['AAA', 2],
				['BBB', 3],
				['NEW', 4],
			]),
			{
				AAA: { id: 'a', mode: 'MANUAL' },
				BBB: market('b'),
				CCC: { id: 'c', mode: 'MANUAL' },
			},
		);

		expect(quotes).toEqual([{ symbol: 'AAA', assetId: 'a', usd: 2 }]);
	});

	test('an asset stored in another mode is found by its id', () => {
		const assets: Record<string, AssetState> = {
			MOVED: market('moved'),
			SAME: market('same'),
			GONE: market('gone'),
			NAMELESS: { id: 'nameless', mode: 'MANUAL' },
		};

		const found = changedModes(assets, [
			{ id: 'same', symbol: 'SAME', mode: 'MARKET' },
			{ id: 'moved', symbol: 'MOVED', mode: 'MANUAL' },
			{ id: 'nameless', mode: 'MARKET' },
		]);

		expect(found).toEqual([
			{ symbol: 'MOVED', asset: assets.MOVED!, mode: 'MANUAL' },
			{ symbol: 'NAMELESS', asset: assets.NAMELESS!, mode: 'MARKET' },
		]);
		// The objects of the state themselves: the engine changes them in place.
		expect(found[0]!.asset).toBe(assets.MOVED!);
		expect(found[1]!.asset).toBe(assets.NAMELESS!);
	});
});
