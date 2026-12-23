/** What the price sources make of the answers that come over the network. */

import { afterEach, describe, expect, test } from 'bun:test';

import type { Logger } from '../src/log.ts';
import { HoldingsSnapshot, type Position } from '../src/models.ts';
import { valueHoldings } from '../src/pricing.ts';
import { MarketPrices } from '../src/pricing-http.ts';
import { FakeWorld, fakeServer } from './fake-world.ts';
import { json } from './helpers.ts';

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

interface Setup {
	/** Left out → DefiLlama knows no coin. */
	llama?: (ids: string[]) => Answer;
	/**
	 * Exchange → pair → ticker, the error it fails with, or `undefined` for an exchange ccxt does
	 * not have. Every exchange a case can reach is listed. Read at each call.
	 */
	tickers?: Record<string, Record<string, Quote | null> | Error | undefined>;
}

/** The warnings no case has taken: a failed lookup only warns, so one would pass unseen. */
let warnings: string[] = [];

afterEach(() => {
	const left = warnings;
	warnings = [];
	expect(left).toEqual([]);
});

/** The warnings so far, for a case that expects them. */
const takeWarnings = () => warnings.splice(0);

/** The adapter over a fake world, and every request DefiLlama and the exchanges got. */
function market(setup: Setup) {
	const requests: { ids: string[]; query: string }[] = [];
	const urls: string[] = [];
	const asked: string[] = [];
	const log: Logger = {
		debug: () => {},
		info: () => {},
		warn: (m) => warnings.push(m),
		error: (m) => warnings.push(m),
		child: () => log,
	};
	const llama = fakeServer((_req, url) => {
		const ids = url.pathname.slice('/prices/current/'.length).split(',');
		requests.push({ ids, query: url.search });
		urls.push(url.href);
		const answer = setup.llama?.(ids) ?? { coins: {} };
		if ('status' in answer) return json({}, answer.status);
		return json(answer);
	});
	const exchanges = Object.fromEntries(
		Object.entries(setup.tickers ?? {}).map(([id, listed]) => [
			id,
			listed && {
				fetchTickers: async () => {
					asked.push(id);
					const answer = setup.tickers![id]!;
					if (answer instanceof Error) throw answer;
					return answer;
				},
			},
		]),
	);
	const world = new FakeWorld({ servers: { 'coins.llama.fi': llama }, exchanges });
	return { prices: new MarketPrices(world, log), world, requests, urls, asked };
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

	test('coins are asked of DefiLlama', async () => {
		const got = market({});
		await got.prices.coins(['coingecko:a']);
		expect(got.urls).toEqual(['https://coins.llama.fi/prices/current/coingecko:a?searchWidth=6h']);
	});

	test('public tickers need no keys', async () => {
		const got = market({ tickers: { binance: {} } });
		await got.prices.tickers('binance');
		expect(got.world.opened).toEqual([{ id: 'binance', credentials: undefined }]);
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
		expect(takeWarnings()).toEqual(['Public tickers from binance unavailable: down']);
	});

	test('an exchange ccxt does not know has no prices, and is named in the log', async () => {
		const got = market({ tickers: { nope: undefined } });
		expect(await got.prices.tickers('nope')).toEqual(new Map());
		expect(takeWarnings()).toEqual([
			"ccxt has no exchange 'nope': no prices from it (see pricing.exchanges)",
		]);
	});

	test('nothing is remembered between calls', async () => {
		let answer = 1;
		const setup: Setup = {
			llama: () => ({ coins: { 'coingecko:a': { price: answer } } }),
			tickers: { binance: { 'AAA/USDT': { last: 1 } } },
		};
		const got = market(setup);
		const first = [await got.prices.tickers('binance'), await got.prices.coins(['coingecko:a'])];
		answer = 2;
		setup.tickers!.binance = { 'AAA/USDT': { last: 2 } };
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
		const warned = takeWarnings();
		expect(warned).toHaveLength(1);
		expect(warned[0]).toStartWith('DefiLlama price lookup failed: HTTP 404');
	});
});
