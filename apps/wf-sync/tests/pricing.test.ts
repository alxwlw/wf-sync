/** Which source gives a position its price, and in what order they are asked. */

import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';

import ccxt, { type Exchange, type Tickers } from 'ccxt';

import { createLogger } from '../src/log.ts';
import type { Position } from '../src/models.ts';
import { PriceOracle } from '../src/pricing.ts';
import { json, mockServer } from './helpers.ts';

interface World {
	/** DefiLlama id → price. An id left out is unknown to it. */
	coins?: Record<string, { usd: number; confidence?: number }>;
	/** Exchange → pair → last price. Every exchange a case can reach is listed, so none goes to the network. */
	tickers?: Record<string, Record<string, number>>;
}

const llamaUrl = process.env.WF_SYNC_LLAMA_URL;
let llama: ReturnType<typeof mockServer> | undefined;

afterEach(() => {
	mock.restore();
	llama?.stop();
	llama = undefined;
	if (llamaUrl === undefined) delete process.env.WF_SYNC_LLAMA_URL;
	else process.env.WF_SYNC_LLAMA_URL = llamaUrl;
});

/** The price of each symbol, and what was asked for it in order: "coins a,b", "tickers gate". */
async function price(
	positions: Position[],
	world: World,
	exchanges: string[] = [],
): Promise<{ usd: Record<string, number>; asked: string[] }> {
	const asked: string[] = [];
	const listed = world.tickers ?? {};
	for (const id of [...exchanges, ...positions.map((p) => p.priceExchange)])
		if (id && !listed[id]) throw new Error(`${id} has no tickers in this world`);
	llama = mockServer((_req, url) => {
		// A stray request for the root, from an unrelated client on the machine, is not a lookup.
		if (url.pathname === '/') return json({}, 404);
		const ids = url.pathname.slice(1).split(',');
		asked.push(`coins ${ids.join(',')}`);
		const coins: Record<string, object> = {};
		for (const id of ids) {
			const c = world.coins?.[id];
			if (c) coins[id] = { price: c.usd, confidence: c.confidence };
		}
		return json({ coins });
	});
	process.env.WF_SYNC_LLAMA_URL = llama.url;
	const classes = ccxt as unknown as Record<string, { prototype: Exchange }>;
	for (const [id, pairs] of Object.entries(listed)) {
		const tickers = Object.fromEntries(
			Object.entries(pairs).map(([pair, last]) => [pair, { last }]),
		);
		spyOn(classes[id]!.prototype, 'fetchTickers').mockImplementation(async () => {
			asked.push(`tickers ${id}`);
			return tickers as unknown as Tickers;
		});
	}
	const prices = await new PriceOracle(exchanges, createLogger('test')).priceAll(positions);
	return { usd: Object.fromEntries([...prices].map(([p, v]) => [p.symbol, v.usd])), asked };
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

	test('a coin nobody prices is left without a price', async () => {
		const got = await price([held('XYZ')], { tickers: { binance: {} } }, ['binance']);
		expect(got.usd).toEqual({});
	});
});
