/**
 * What a connector returned, judged before anything is made of it. Plugins are loaded without a type
 * check, and the valuation is one for the whole pass: what it would fail on fails here, inside the
 * connector's own `try`.
 */

import { toFixed } from './decimal.ts';
import { str } from './json.ts';

/** Not AccountData: that type has none of the accounts looked for here. */
export interface ReturnedAccount {
	name?: unknown;
	key?: unknown;
	holdings?: unknown;
	transactions?: unknown;
}

/** Throws on the first account the engine cannot take. */
export function checkAccounts(accounts: ReturnedAccount[]): void {
	// A Set can be walked like a list, but the engine would not take it apart.
	if (!Array.isArray(accounts)) throw new Error('fetch() must return a list of accounts');
	for (const account of accounts) checkAccount(account);
}

function checkAccount({ name, key, holdings, transactions }: ReturnedAccount): void {
	const account = `Account "${String(name)}"`;
	// The operations of such an account would be dropped.
	if (holdings && transactions) {
		throw new Error(`${account} has both holdings and transactions: return one of them`);
	}
	if (!str(key)) throw new Error(`${account} has no key`);
	if (!holdings) return;

	const { positions, cash } = holdings as {
		positions: { symbol?: unknown; quantity?: unknown }[];
		cash: Record<string, unknown>;
	};
	if (!Array.isArray(positions)) throw new Error(`${account} has no list of positions`);
	for (const { symbol, quantity } of positions) {
		if (typeof symbol !== 'string' || !symbol) {
			throw new Error(`${account} has a position without a symbol`);
		}
		checkAmount(account, symbol, quantity);
	}
	// Without a default: a missing `cash` throws here rather than in the valuation.
	for (const [currency, amount] of Object.entries(cash)) checkAmount(account, currency, amount);
}

/** An amount is what the arithmetic takes. */
function checkAmount(account: string, of: string, amount: unknown): void {
	try {
		toFixed(amount as string);
	} catch {
		throw new Error(`${account}: the amount of ${of} is not a number: ${String(amount)}`);
	}
}
