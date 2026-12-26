/**
 * Data model shared by connectors and the sync engine.
 *
 * A connector returns AccountData[]; each one becomes (or updates) one
 * Wealthfolio account. An account is one of two kinds, never both:
 *  - `holdings` set     → HOLDINGS tracking mode; every run writes today's
 *                         balance snapshot (positions + cash).
 *  - `transactions` set → TRANSACTIONS tracking mode; new cash operations are
 *                         imported once, deduplicated by CashTransaction.id.
 *                         Returning an operation again, any number of times, is fine.
 */

import { add, type Dec } from './decimal.ts';

export type AccountType = 'CRYPTOCURRENCY' | 'CASH' | 'SECURITIES';

/** How an account is followed: by today's balances or by its operations. */
export type TrackingMode = 'HOLDINGS' | 'TRANSACTIONS';

/** Where the price of an asset comes from: market providers or wf-sync itself. */
export type QuoteMode = 'MARKET' | 'MANUAL';

export interface Position {
	/** Ticker as Wealthfolio should show it, e.g. "BTC". */
	symbol: string;
	quantity: Dec;
	name?: string;
	/**
	 * DefiLlama coin id used when Wealthfolio can't price the asset itself:
	 * "coingecko:bitcoin", "ethereum:0xa0b8…", "solana:<mint>".
	 * One with a contract is a token, and another coin may trade under its symbol: no exchange is
	 * asked for its price then.
	 */
	priceRef?: string;
	/** Exchange id whose public ticker is the most natural price source. */
	priceExchange?: string;
	/** USD price the source reports itself; no lookup is made for it. */
	priceUsd?: number | undefined;
}

export class HoldingsSnapshot {
	positions: Position[] = [];
	cash: Record<string, Dec> = {};

	addPosition(p: Position): void {
		const existing = this.positions.find((x) => x.symbol === p.symbol);
		if (!existing) {
			this.positions.push({ ...p });
			return;
		}
		existing.quantity = add(existing.quantity, p.quantity);
		existing.priceRef ??= p.priceRef;
		existing.priceExchange ??= p.priceExchange;
		existing.priceUsd ??= p.priceUsd;
		existing.name ??= p.name;
	}

	addCash(currency: string, amount: Dec): void {
		this.cash[currency] = add(this.cash[currency] ?? '0', amount);
	}
}

/** A signed amount in a currency of its own. */
export interface Money {
	amount: Dec;
	currency: string;
}

export interface CashTransaction {
	/**
	 * Stable unique id from the source — used for deduplication. It is remembered while the
	 * source keeps returning the operation and for at least 120 days after the last such pass.
	 * An operation that comes back later, while its record is still in Wealthfolio, is not written
	 * again (its `idempotencyKey` stops it) and does not change the balance.
	 */
	id: string;
	time: Date;
	/** Signed amount in the account currency, major units. */
	amount: Dec;
	currency: string;
	description?: string;
	/**
	 * Who was paid or who paid, when the source names them apart from the description. From 3.14
	 * Wealthfolio finds the payee by this name or creates it; earlier versions ignore it.
	 */
	payee?: string | undefined;
	/** Own-funds balance right after this operation, if the source reports it. */
	balanceAfter?: Dec;
	/**
	 * A move between the owner's own accounts. Both legs carry the same group. Wealthfolio counts a
	 * transfer without a group as spending or income, so the group is required.
	 */
	transfer?: { group: string };
	/**
	 * The amount in the currency of the operation itself, signed like `amount`: a dollar bill paid
	 * with a hryvnia card. In the currency of the account it can differ from what left the account.
	 */
	original?: Money;
	/**
	 * Kept with the record in Wealthfolio. wf-sync does not read it, except two names that belong to
	 * `original`: do not use `operationAmount` and `operationCurrency` for anything else.
	 */
	metadata?: Record<string, unknown>;
}

interface AccountBase {
	/** Stable unique key, e.g. "binance" or "monobank:abc123". */
	key: string;
	name: string;
	/** Account currency (ISO code). */
	currency: string;
	accountType: AccountType;
	group?: string;
}

/** A balance snapshot: every run writes today's. */
export interface HoldingsAccount extends AccountBase {
	holdings: HoldingsSnapshot;
	transactions?: never;
	currentBalance?: never;
}

/** Operations: new ones are imported once. */
export interface TransactionsAccount extends AccountBase {
	transactions: CashTransaction[];
	/** Own-funds balance reported by the source right now. */
	currentBalance?: Dec;
	holdings?: never;
}

export type AccountData = HoldingsAccount | TransactionsAccount;

/** A Wealthfolio rule that sorts spending into a category when a regex matches the note. */
export interface SpendingRule {
	id: string;
	name: string;
	pattern: string;
	/** Id of a category in Wealthfolio's spending taxonomy: a built-in one ("cat_…") or your own. */
	categoryId: string;
}

export const trackingMode = (a: AccountData): TrackingMode =>
	a.transactions ? 'TRANSACTIONS' : 'HOLDINGS';
