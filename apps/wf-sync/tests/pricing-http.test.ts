/** What the price sources make of the answers that come over the network. */

import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';

import ccxt, { type Exchange, type Tickers } from 'ccxt';

import type { Logger } from '../src/log.ts';
import type { Position } from '../src/models.ts';
import { PriceOracle } from '../src/pricing.ts';
import { json, mockServer } from './helpers.ts';

/** A ticker as ccxt shapes it, the fields a price can come from. */
interface Quote {
	last?: number;
	close?: number;
	bid?: number;
	ask?: number;
}

/** DefiLlama's answer to one request: the coins it knows, or a refusal. */
type Answer = { coins: Record<string, { price: number }> } | { status: number };

interface World {
	/** Left out → DefiLlama knows no coin. */
	llama?: (ids: string[]) => Answer;
	/** Exchange → pair → ticker, or the error it fails with. Every exchange a case can reach is listed. */
	tickers?: Record<string, Record<string, Quote> | Error>;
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

/** The price of each symbol, the warnings, and every request DefiLlama and the exchanges got. */
async function lookup(positions: Position[], world: World, exchanges: string[] = []) {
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
	const listed = world.tickers ?? {};
	for (const id of [...exchanges, ...positions.map((p) => p.priceExchange)])
		if (id && id in ccxt && !listed[id]) throw new Error(`${id} has no tickers in this world`);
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
	for (const [id, answer] of Object.entries(listed)) {
		spyOn(classes[id]!.prototype, 'fetchTickers').mockImplementation(async () => {
			asked.push(id);
			if (answer instanceof Error) throw answer;
			return answer as unknown as Tickers;
		});
	}
	const prices = await new PriceOracle(exchanges, log).priceAll(positions);
	const usd = Object.fromEntries([...prices].map(([p, v]) => [p.symbol, v.usd]));
	return { usd, warnings, requests, asked };
}

const held = (symbol: string, priceRef?: string): Position => ({
	symbol,
	quantity: '1',
	...(priceRef ? { priceRef } : {}),
});

describe('prices from the network', () => {
	test('a ticker gives its last price, else close, else the middle of bid and ask', async () => {
		const got = await lookup(
			[held('AAA'), held('BBB'), held('CCC'), held('DDD'), held('EEE')],
			{
				tickers: {
					binance: {
						'AAA/USDT': { last: 5, close: 4 },
						'BBB/USDT': { close: 4, bid: 1, ask: 2 },
						'CCC/USDT': { bid: 2, ask: 4 },
						'DDD/USDT': { bid: 2 },
						'EEE/USDT': { last: 0, close: 4 },
					},
				},
			},
			['binance'],
		);
		expect(got.usd).toEqual({ AAA: 5, BBB: 4, CCC: 3 });
	});

	test('an exchange that does not answer is logged and left out', async () => {
		const got = await lookup(
			[held('AAA'), held('BBB')],
			{
				tickers: {
					binance: new Error('down'),
					okx: { 'AAA/USDT': { last: 2 }, 'BBB/USDT': { last: 3 } },
				},
			},
			['binance', 'okx'],
		);
		expect(got.usd).toEqual({ AAA: 2, BBB: 3 });
		expect(got.asked).toEqual(['binance', 'okx']);
		expect(got.warnings).toEqual(['Public tickers from binance unavailable: down']);
	});

	test('an exchange ccxt does not know has no prices', async () => {
		const got = await lookup([held('AAA')], {}, ['nope']);
		expect(got.usd).toEqual({});
		expect(got.warnings).toEqual([]);
	});

	test('an answer keyed in lower case is found', async () => {
		const got = await lookup([held('AAA', 'ethereum:0xAB')], {
			llama: () => ({ coins: { 'ethereum:0xab': { price: 3 } } }),
		});
		expect(got.usd).toEqual({ AAA: 3 });
	});

	test('ids go 80 at a time, and a failed batch leaves the others', async () => {
		const ids = Array.from({ length: 81 }, (_, i) => `coingecko:c${i}`);
		const got = await lookup(
			ids.map((id, i) => held(`C${i}`, id)),
			{
				llama: (batch) =>
					batch.includes('coingecko:c0')
						? { status: 404 }
						: { coins: { 'coingecko:c80': { price: 9 } } },
			},
		);
		expect(got.requests).toEqual([
			{ ids: ids.slice(0, 80), query: '?searchWidth=6h' },
			{ ids: ['coingecko:c80'], query: '?searchWidth=6h' },
		]);
		expect(got.usd).toEqual({ C80: 9 });
		expect(got.warnings).toHaveLength(1);
		expect(got.warnings[0]).toStartWith('DefiLlama price lookup failed: HTTP 404');
	});
});
