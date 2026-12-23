/** Prices from the network: DefiLlama, and the public tickers of exchanges (no API key). */

import { requestJson } from './http.ts';
import { errorMessage, num, obj, path } from './json.ts';
import type { Logger } from './log.ts';
import type { CoinPrice, PriceSource } from './pricing.ts';
import type { ExchangeClient, World } from './world.ts';

const LLAMA = 'https://coins.llama.fi/prices/current';

type Ticker = Awaited<ReturnType<ExchangeClient['fetchTickers']>>[string];

/** Nothing is remembered between calls: the daemon keeps one instance, and its prices would freeze. */
export class MarketPrices implements PriceSource {
	constructor(
		private readonly world: Pick<World, 'fetch' | 'sleep' | 'exchange'>,
		private readonly log: Logger,
	) {}

	async coins(ids: string[]): Promise<Map<string, CoinPrice>> {
		const out = new Map<string, CoinPrice>();
		for (let i = 0; i < ids.length; i += 80) {
			const chunk = ids.slice(i, i + 80);
			try {
				const res = await requestJson(this.world, `${LLAMA}/${chunk.join(',')}?searchWidth=6h`);
				const coins = obj(path(res, 'coins'));
				for (const id of chunk) {
					const c = coins[id] ?? coins[id.toLowerCase()];
					const usd = num(path(c, 'price'));
					if (usd !== undefined) out.set(id, { usd, confidence: num(path(c, 'confidence')) });
				}
			} catch (e) {
				this.log.warn(`DefiLlama price lookup failed: ${errorMessage(e)}`);
			}
		}
		return out;
	}

	async tickers(exchange: string): Promise<Map<string, number>> {
		const out = new Map<string, number>();
		const ex = this.world.exchange(exchange);
		if (!ex) {
			this.log.warn(
				`ccxt has no exchange '${exchange}': no prices from it (see pricing.exchanges)`,
			);
			return out;
		}
		try {
			const all: Record<string, Ticker | null | undefined> = await ex.fetchTickers();
			for (const [pair, t] of Object.entries(all)) {
				if (!t) continue;
				const mid = t.bid && t.ask ? (t.bid + t.ask) / 2 : undefined;
				const px = t.last ?? t.close ?? mid;
				if (px && Number.isFinite(px) && px > 0) out.set(pair, px);
			}
		} catch (e) {
			this.log.warn(`Public tickers from ${exchange} unavailable: ${errorMessage(e)}`);
		}
		return out;
	}
}
