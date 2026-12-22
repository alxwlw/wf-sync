/** Which source gives a position its price, and in what order they are asked. */

import { describe, expect, test } from 'bun:test';

import type { Position } from '../src/models.ts';
import { priceAll } from '../src/pricing.ts';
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
	const prices = await priceAll(positions, source, exchanges);
	return {
		usd: Object.fromEntries([...prices].map(([p, v]) => [p.symbol, v])),
		asked: source.asked,
	};
}

const held = (symbol: string, more: Partial<Position> = {}): Position => ({
	symbol,
	quantity: '1',
	...more,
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
