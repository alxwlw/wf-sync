/** Fakes and fixtures shared by the engine test files. */

import { join } from 'node:path';

import type { Config } from '../src/config.ts';
import { Connector } from '../src/connectors/base.ts';
import { type AccountData, HoldingsSnapshot, type SpendingRule } from '../src/models.ts';
import { TablePrices } from './table-prices.ts';

/** The coins the engine tests hold. */
export const enginePrices = () =>
	new TablePrices({
		coins: { 'coingecko:bitcoin': { usd: 100000 }, 'solana:MintJTO': { usd: 2 } },
	});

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
