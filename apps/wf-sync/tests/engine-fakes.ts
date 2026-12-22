/** Fakes and fixtures shared by the engine test files. */

import { join } from 'node:path';

import type { Config } from '../src/config.ts';
import { Connector } from '../src/connectors/base.ts';
import { type AccountData, HoldingsSnapshot, type SpendingRule } from '../src/models.ts';
import { json, mockServer } from './helpers.ts';

/** Fake of DefiLlama's price endpoint. */
export function fakeLlama() {
	return mockServer((_req, url) => {
		const ids = url.pathname.split('/').pop()!.split(',');
		const coins: Record<string, any> = {};
		for (const id of ids) {
			if (id === 'coingecko:bitcoin')
				coins[id] = { price: 100000, symbol: 'BTC', confidence: 0.99 };
			if (id === 'solana:MintJTO') coins[id] = { price: 2, symbol: 'JTO', confidence: 0.99 };
		}
		return json({ coins });
	});
}

export class StaticConnector extends Connector {
	accounts: AccountData[] = [];
	synced = 0;
	async fetch() {
		return structuredClone(this.accounts).map((a) => {
			if (a.holdings) {
				const h = new HoldingsSnapshot();
				h.positions = a.holdings.positions;
				h.cash = a.holdings.cash;
				a.holdings = h;
			}
			a.transactions = a.transactions?.map((t) => ({ ...t, time: new Date(t.time) }));
			return a;
		});
	}
	override onSynced() {
		this.synced++;
	}
}

export class CategorizingConnector extends StaticConnector {
	rules: SpendingRule[] = [{ id: 'r1', name: 'One', pattern: 'x$', categoryId: 'cat_groceries' }];
	override spendingRules() {
		return this.rules;
	}
}

export function makeConfig(dir: string): Config {
	return {
		// No server behind it: an engine test that reaches for the network fails at once.
		wealthfolioUrl: 'http://wealthfolio.invalid',
		wealthfolioPassword: 'pw',
		baseCurrency: 'USD',
		intervalMinutes: 60,
		stateFile: join(dir, 'state.json'),
		minValueUsd: 1,
		stablecoinsAsCash: true,
		pricing: { manualSymbols: [], exchanges: [] },
		connectors: [],
	};
}

/** The clock the engine tests run at. */
export const NOW = new Date('2028-01-15T12:00:00Z');
