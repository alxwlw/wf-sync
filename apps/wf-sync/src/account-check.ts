/**
 * What a connector returned, judged before anything is made of it. Plugins are loaded without a type
 * check, and the valuation is one for the whole pass. Checked here, inside the connector's own `try`:
 * the list of accounts, the kind and the key of each, and in a snapshot the list of positions, their
 * symbols and quantities, and the cash. Not checked: operations, what a position says about its
 * price, and currency codes.
 */

import { toFixed } from './decimal.ts';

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
	// Two accounts with one key share a state record, and one is written into the other.
	const keys = new Set<unknown>();
	for (const account of accounts) {
		checkAccount(account);
		const { name, key } = account;
		if (keys.has(key)) {
			throw new Error(`Account "${String(name)}" has the key of another account: ${String(key)}`);
		}
		keys.add(key);
	}
}

function checkAccount({ name, key, holdings, transactions }: ReturnedAccount): void {
	const account = `Account "${String(name)}"`;
	// The operations of such an account would be dropped.
	if (holdings && transactions) {
		throw new Error(`${account} has both holdings and transactions: return one of them`);
	}
	// Wealthfolio takes it as a string only.
	if (typeof key !== 'string' || !key) {
		throw new Error(`${account} has no key: it must be a non-empty string`);
	}
	if (!holdings) {
		// Such an account would be created empty.
		if (!transactions) throw new Error(`${account} has neither holdings nor transactions`);
		return;
	}

	const { positions, cash } = holdings as {
		positions: { symbol?: unknown; quantity?: unknown }[];
		cash: unknown;
	};
	if (!Array.isArray(positions)) throw new Error(`${account} has no list of positions`);
	for (const { symbol, quantity } of positions) {
		if (typeof symbol !== 'string' || !symbol) {
			throw new Error(`${account} has a position without a symbol`);
		}
		checkAmount(account, symbol, quantity);
	}
	// Anything else can have no entries, and the account would drop to no cash without a word.
	if (!isPlainObject(cash)) throw new Error(`${account} has no cash by currency`);
	for (const [currency, amount] of Object.entries(cash)) checkAmount(account, currency, amount);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** An amount is what the arithmetic takes. */
function checkAmount(account: string, of: string, amount: unknown): void {
	try {
		toFixed(amount as string);
	} catch {
		throw new Error(`${account}: the amount of ${of} is not a number: ${String(amount)}`);
	}
}
