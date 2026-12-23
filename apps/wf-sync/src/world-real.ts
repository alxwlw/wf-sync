/** The real world: the process's network and clock, and the exchanges of ccxt. */

import ccxt, { type Exchange } from 'ccxt';

import type { World } from './world.ts';

export const realWorld: World = {
	fetch: (url, { timeoutMs, ...init }) =>
		fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }),
	now: () => new Date(),
	sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
	exchange(id, credentials) {
		// The list, not a property lookup: `version` and `Exchange` are fields of ccxt too.
		if (!ccxt.exchanges.includes(id)) return undefined;
		const exchangeClass = (ccxt as unknown as Record<string, new (config: object) => Exchange>)[
			id
		]!;
		return new exchangeClass({ ...credentials, enableRateLimit: true, timeout: 30_000 });
	},
};
