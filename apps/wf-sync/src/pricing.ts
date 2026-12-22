/**
 * USD prices for positions, used for the dust filter and for assets Wealthfolio
 * can't price itself (MANUAL quote mode). The prices come in through `PriceSource`.
 *
 * Order: USD stablecoins = 1 → the source's own price → DefiLlama by coin id / contract
 * → public exchange tickers on the holding's own exchange, then others.
 */

import type { Position } from './models.ts';
import { isUsdStable } from './symbols.ts';

/** USD prices as the outside world gives them. Neither call fails: what could not be read is logged and left out. */
export interface PriceSource {
	/** By DefiLlama coin id: "coingecko:bitcoin", "ethereum:0xa0b8…". */
	coins(ids: string[]): Promise<Map<string, CoinPrice>>;
	/** Last prices on one exchange by pair, "BTC/USDT". Empty for an exchange it does not know. */
	tickers(exchange: string): Promise<Map<string, number>>;
}

export interface CoinPrice {
	usd: number;
	/** 0…1. Absent when DefiLlama does not say; such a price is trusted. */
	confidence?: number;
}

/** The price of each position that has one. Each exchange is asked at most once, and only when its turn comes. */
export async function priceAll(
	positions: Position[],
	source: PriceSource,
	exchanges: string[],
): Promise<Map<Position, number>> {
	const out = new Map<Position, number>();
	const refs = [
		...new Set(positions.map((p) => p.priceRef).filter((r): r is string => Boolean(r))),
	];
	const coins = refs.length ? await source.coins(refs) : new Map<string, CoinPrice>();
	const asked = new Map<string, Promise<Map<string, number>>>();
	const tickers = (id: string) => {
		let pairs = asked.get(id);
		if (!pairs) asked.set(id, (pairs = source.tickers(id)));
		return pairs;
	};

	const fromExchanges = async (symbol: string, preferred?: string) => {
		const order = [...new Set([preferred, ...exchanges].filter((x): x is string => Boolean(x)))];
		for (const id of order) {
			const pairs = await tickers(id);
			for (const quote of ['USDT', 'USD', 'USDC']) {
				const usd = pairs.get(`${symbol}/${quote}`);
				if (usd !== undefined) return usd;
			}
		}
		return undefined;
	};

	for (const p of positions) {
		if (isUsdStable(p.symbol)) {
			out.set(p, 1);
			continue;
		}
		if (p.priceUsd) {
			out.set(p, p.priceUsd);
			continue;
		}
		const coin = p.priceRef ? coins.get(p.priceRef) : undefined;
		if (coin && (coin.confidence ?? 1) >= 0.9) {
			out.set(p, coin.usd);
			continue;
		}
		const usd = await fromExchanges(p.symbol, p.priceExchange);
		if (usd !== undefined) out.set(p, usd);
	}
	return out;
}
