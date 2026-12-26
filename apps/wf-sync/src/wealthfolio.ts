/** Wealthfolio as wf-sync sees it, in the words of wf-sync. */

import type { Entry, HeldEntry } from './book.ts';
import type { Dec } from './decimal.ts';
import type { AccountData, Money, QuoteMode, SpendingRule, TrackingMode } from './models.ts';

export type AccountRef = Pick<AccountData, 'key' | 'currency'>;

export interface StoredAccount {
	id: string;
	name: string;
	/** AccountData.key; only accounts wf-sync created have one. */
	key?: string;
	/** Missing while none is chosen in Wealthfolio. */
	mode?: TrackingMode;
}

export interface StoredAsset {
	id: string;
	/** In capitals; only a coin quoted in USD has one. */
	symbol?: string;
	mode: QuoteMode;
}

export interface LastQuote {
	at: Date;
	usd: number;
}

export interface StoredPosition {
	assetId: string;
	symbol: string;
	quantity: Dec;
}

export interface Category {
	id: string;
	name: string;
	parentId?: string;
}

export interface Charge {
	/** Missing when the record has no spending category. */
	categoryId?: string;
	/** YYYY-MM-DD, the day Wealthfolio keeps. */
	date: string;
	/** What left the account, without a sign. */
	charged: Money;
	/** CashTransaction.original of the operation, signed as it was. */
	original?: Money;
}

/** Wealthfolio has at least one of the records already; nothing of the batch was written. */
export class AlreadyRecorded extends Error {}

export interface Wealthfolio {
	/** Fails when the password is refused. Later calls log in again by themselves. */
	login(): Promise<void>;
	/** Sets the base currency only when there is none; true when it did. */
	ensureBaseCurrency(currency: string): Promise<boolean>;

	accounts(): Promise<StoredAccount[]>;
	createAccount(account: AccountData): Promise<StoredAccount>;
	/** Today's balances, "today" being the server's. */
	saveSnapshot(
		accountId: string,
		positions: StoredPosition[],
		cash: Record<string, Dec>,
	): Promise<void>;

	/** All of them or none. Sent again only after a refused session, which wrote nothing. Throws AlreadyRecorded. */
	addEntries(accountId: string, account: AccountRef, entries: Entry[]): Promise<void>;
	/** What wf-sync wrote to the account before: all of it or an error. */
	heldEntries(accountId: string, accountKey: string): Promise<HeldEntry[]>;

	assets(): Promise<StoredAsset[]>;
	createAsset(symbol: string, name: string | undefined, mode: QuoteMode): Promise<StoredAsset>;
	setQuoteMode(assetId: string, mode: QuoteMode): Promise<void>;
	/** An asset that never had a quote is not in the map. */
	lastQuotes(assetIds: string[]): Promise<Map<string, LastQuote>>;
	putQuote(assetId: string, usd: number, at: Date): Promise<void>;
	/** Asks for market quotes; does not wait for them. */
	refreshQuotes(assetIds: string[]): Promise<void>;

	/** Rules apply to operations of joined accounts, when they arrive. Joining twice is fine. */
	joinSpendingReports(accountId: string): Promise<void>;
	putSpendingRule(rule: SpendingRule): Promise<void>;

	categories(): Promise<Category[]>;
	/** Money spent, own transfers excluded. A parent category does not include its children. */
	charges(categoryIds: string[], since: Date): Promise<Charge[]>;
}
