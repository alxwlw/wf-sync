/** What the price sources make of the answers that come over the network. */

import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';

import ccxt, { type Exchange, type Tickers } from 'ccxt';

import type { Logger } from '../src/log.ts';
import { HoldingsSnapshot, type Position } from '../src/models.ts';
import { valueHoldings } from '../src/pricing.ts';
import { MarketPrices } from '../src/pricing-http.ts';
import { realWorld } from '../src/world-real.ts';
import { json, mockServer } from './helpers.ts';

/** A ticker as ccxt shapes it, the fields a price can come from. */
interface Quote {
	last?: number;
	close?: number;
	bid?: number;
	ask?: number;
}

/** DefiLlama's answer to one request: the coins it knows, or a refusal. */
type Answer =
	| { coins: Record<string, { price: number; confidence?: number }> }
	| { status: number };

interface World {
	/** Left out → DefiLlama knows no coin. */
	llama?: (ids: string[]) => Answer;
	/** Exchange → pair → ticker, or the error it fails with. Every exchange a case can reach is listed. */
	tickers?: Record<string, Record<string, Quote | null> | Error>;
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

/** The network adapter over a faked network, its warnings, and every request DefiLlama and the exchanges got. */
function market(world: World) {
	const requests: { ids: string[]; query: string }[] = [];
	const asked: string[] = [];
	const warnings: string[] = [];
	const log: Logger = {
		debug: () => {},
		info: () => {},
		warn: (m) => warnings.push(m),
		error: (m) => warnings.push(m),
		child: () => log,
	};
	llama = mockServer((_req, url) => {
		// A stray request for the root, from an unrelated client on the machine, is not a lookup.
		if (url.pathname === '/') return json({}, 404);
		const ids = url.pathname.slice(1).split(',');
		requests.push({ ids, query: url.search });
		const answer = world.llama?.(ids) ?? { coins: {} };
		if ('status' in answer) return json({}, answer.status);
		return json(answer);
	});
	process.env.WF_SYNC_LLAMA_URL = llama.url;
	const classes = ccxt as unknown as Record<string, { prototype: Exchange }>;
	for (const [id, answer] of Object.entries(world.tickers ?? {})) {
		spyOn(classes[id]!.prototype, 'fetchTickers').mockImplementation(async () => {
			asked.push(id);
			if (answer instanceof Error) throw answer;
			return answer as unknown as Tickers;
		});
	}
	// An exchange ccxt knows and the case has not faked would be asked over the real network.
	class Faked extends MarketPrices {
		override tickers(exchange: string) {
			if (exchange in ccxt && !world.tickers?.[exchange])
				throw new Error(`${exchange} has no tickers in this world`);
			return super.tickers(exchange);
		}
	}
	return { prices: new Faked(realWorld, log), warnings, requests, asked };
}

const held = (symbol: string): Position => ({ symbol, quantity: '1' });

describe('prices from the network', () => {
	test('a ticker gives its last price, else close, else the middle of bid and ask', async () => {
		const got = market({
			tickers: {
				binance: {
					// First, so that a walk which fails on it loses the pairs after it.
					'ZZZ/USDT': null,
					'AAA/USDT': { last: 5, close: 4 },
					'BBB/USDT': { close: 4, bid: 1, ask: 2 },
					'CCC/USDT': { bid: 2, ask: 4 },
					'DDD/USDT': { bid: 2 },
					'EEE/USDT': { last: 0, close: 4 },
					'FFF/USDT': { last: -1 },
					'GGG/USDT': { last: Number.POSITIVE_INFINITY },
					'HHH/USDT': { bid: 0, ask: 4 },
					'III/USDT': { bid: 2, ask: 0 },
				},
			},
		});
		expect(await got.prices.tickers('binance')).toEqual(
			new Map([
				['AAA/USDT', 5],
				['BBB/USDT', 4],
				['CCC/USDT', 3],
			]),
		);
	});

	test("an exchange is asked under ccxt's rate limit, for half a minute at most", async () => {
		const got = market({ tickers: { binance: {} } });
		const settings: unknown[] = [];
		spyOn(ccxt.binance.prototype, 'fetchTickers').mockImplementation(async function (
			this: Exchange,
		) {
			settings.push([this.enableRateLimit, this.timeout]);
			return {};
		});
		await got.prices.tickers('binance');
		expect(settings).toEqual([[true, 30_000]]);
	});

	test('an exchange a case has not faked is refused, not asked', () => {
		// Faked all the same: without the refusal the call must still stay off the network.
		spyOn(ccxt.kraken.prototype, 'fetchTickers').mockResolvedValue({});
		const got = market({});
		expect(() => got.prices.tickers('kraken')).toThrow('kraken has no tickers in this world');
	});

	test('coins are asked of DefiLlama unless WF_SYNC_LLAMA_URL says otherwise', async () => {
		const urls: string[] = [];
		const got = market({});
		delete process.env.WF_SYNC_LLAMA_URL;
		spyOn(globalThis, 'fetch').mockImplementation((async (url: unknown) => {
			urls.push(String(url));
			return Response.json({ coins: {} });
		}) as unknown as typeof fetch);
		await got.prices.coins(['coingecko:a']);
		expect(urls).toEqual(['https://coins.llama.fi/prices/current/coingecko:a?searchWidth=6h']);
	});

	// The second half is a rule of `valueHoldings`: the adapter remembers nothing.
	test('an exchange that does not answer is logged and left out', async () => {
		const got = market({
			tickers: {
				binance: new Error('down'),
				okx: { 'AAA/USDT': { last: 2 }, 'BBB/USDT': { last: 3 } },
			},
		});
		const snapshot = Object.assign(new HoldingsSnapshot(), {
			positions: [held('AAA'), held('BBB')],
		});
		const { prices } = await valueHoldings([snapshot], got.prices, {
			minValueUsd: 0,
			stablecoinsAsCash: false,
			pricing: { manualSymbols: [], exchanges: ['binance', 'okx'] },
		});
		expect([...prices]).toEqual([
			['AAA', 2],
			['BBB', 3],
		]);
		expect(got.asked).toEqual(['binance', 'okx']);
		expect(got.warnings).toEqual(['Public tickers from binance unavailable: down']);
	});

	test('an exchange ccxt does not know has no prices', async () => {
		const got = market({});
		expect(await got.prices.tickers('nope')).toEqual(new Map());
		expect(got.warnings).toEqual([]);
	});

	test('nothing is remembered between calls', async () => {
		let answer = 1;
		const got = market({
			llama: () => ({ coins: { 'coingecko:a': { price: answer } } }),
			tickers: { binance: {} },
		});
		spyOn(ccxt.binance.prototype, 'fetchTickers').mockImplementation(
			async () => ({ 'AAA/USDT': { last: answer } }) as unknown as Tickers,
		);
		const first = [await got.prices.tickers('binance'), await got.prices.coins(['coingecko:a'])];
		answer = 2;
		const second = [await got.prices.tickers('binance'), await got.prices.coins(['coingecko:a'])];
		expect(first).toEqual([new Map([['AAA/USDT', 1]]), new Map([['coingecko:a', { usd: 1 }]])]);
		expect(second).toEqual([new Map([['AAA/USDT', 2]]), new Map([['coingecko:a', { usd: 2 }]])]);
	});

	test('an answer keyed in lower case is found', async () => {
		const got = market({ llama: () => ({ coins: { 'ethereum:0xab': { price: 3 } } }) });
		expect(await got.prices.coins(['ethereum:0xAB'])).toEqual(
			new Map([['ethereum:0xAB', { usd: 3 }]]),
		);
	});

	test('a coin comes with its confidence, a price of zero included, an unknown one not at all', async () => {
		const got = market({
			llama: () => ({
				coins: {
					'coingecko:a': { price: 5, confidence: 0.5 },
					'coingecko:b': { price: 0 },
				},
			}),
		});
		const coins = await got.prices.coins(['coingecko:a', 'coingecko:b', 'coingecko:c']);
		expect([...coins.keys()]).toEqual(['coingecko:a', 'coingecko:b']);
		expect(coins.get('coingecko:a')).toEqual({ usd: 5, confidence: 0.5 });
		expect(coins.get('coingecko:b')?.usd).toBe(0);
	});

	test('a full batch is one request', async () => {
		const got = market({});
		await got.prices.coins(Array.from({ length: 80 }, (_, i) => `coingecko:c${i}`));
		expect(got.requests).toHaveLength(1);
		// A request for an empty chunk goes to the root, which the server refuses without listing it.
		expect(got.warnings).toEqual([]);
	});

	test('ids go 80 at a time, and a failed batch leaves the others', async () => {
		const ids = Array.from({ length: 81 }, (_, i) => `coingecko:c${i}`);
		const got = market({
			llama: (batch) =>
				batch.includes('coingecko:c0')
					? { status: 404 }
					: { coins: { 'coingecko:c80': { price: 9 } } },
		});
		const coins = await got.prices.coins(ids);
		expect(got.requests).toEqual([
			{ ids: ids.slice(0, 80), query: '?searchWidth=6h' },
			{ ids: ['coingecko:c80'], query: '?searchWidth=6h' },
		]);
		expect(coins).toEqual(new Map([['coingecko:c80', { usd: 9 }]]));
		expect(got.warnings).toHaveLength(1);
		expect(got.warnings[0]).toStartWith('DefiLlama price lookup failed: HTTP 404');
	});
});
