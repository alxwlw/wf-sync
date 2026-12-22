/** A price source read from a table: the in-memory adapter of `PriceSource`. */

import type { CoinPrice, PriceSource } from '../src/pricing.ts';

export class TablePrices implements PriceSource {
	/** What was asked, in order: "coins a,b", "tickers gate". */
	asked: string[] = [];

	constructor(
		private readonly table: {
			/** DefiLlama id → price. An id left out is unknown. */
			coins?: Record<string, CoinPrice>;
			/** Exchange → pair → last price. An exchange left out has no pairs. */
			tickers?: Record<string, Record<string, number>>;
		} = {},
	) {}

	async coins(ids: string[]): Promise<Map<string, CoinPrice>> {
		this.asked.push(`coins ${ids.join(',')}`);
		const out = new Map<string, CoinPrice>();
		for (const id of ids) {
			const c = this.table.coins?.[id];
			if (c) out.set(id, c);
		}
		return out;
	}

	async tickers(exchange: string): Promise<Map<string, number>> {
		this.asked.push(`tickers ${exchange}`);
		return new Map(Object.entries(this.table.tickers?.[exchange] ?? {}));
	}
}
