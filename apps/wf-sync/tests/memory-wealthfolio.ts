/** Wealthfolio in memory, in the words of its interface: no routes, no record format. */

import type { Entry, HeldEntry } from '../src/book.ts';
import { abs, type Dec, sign } from '../src/decimal.ts';
import {
	type AccountData,
	type QuoteMode,
	type SpendingRule,
	trackingMode,
} from '../src/models.ts';
import {
	type AccountRef,
	AlreadyRecorded,
	type Category,
	type Charge,
	type LastQuote,
	type StoredAccount,
	type StoredAsset,
	type StoredPosition,
	type Wealthfolio,
} from '../src/wealthfolio.ts';

type Stored = StoredAccount & Partial<Pick<AccountData, 'accountType' | 'currency' | 'group'>>;

export class MemoryWealthfolio implements Wealthfolio {
	/** Names of the methods called, in order. */
	readonly calls: (keyof Wealthfolio)[] = [];
	baseCurrency: string | undefined = 'USD';
	/** What accounts() returns, and what createAccount was given. */
	readonly stored: Stored[] = [];
	readonly snapshots: {
		accountId: string;
		positions: StoredPosition[];
		cash: Record<string, Dec>;
	}[] = [];
	readonly entries: {
		accountId: string;
		accountKey: string;
		id: string;
		amount: Dec;
		entry: Entry;
	}[] = [];
	readonly coins: (StoredAsset & { name?: string })[] = [];
	/** Asset id → its last quote. */
	readonly quotes = new Map<string, LastQuote>();
	/** Prices wf-sync has put. */
	readonly prices: { assetId: string; usd: number; at: Date }[] = [];
	/** Asset ids of every refresh asked for. */
	readonly refreshed: string[][] = [];
	/** Account ids in the spending reports. */
	readonly joined = new Set<string>(['enrolled-by-hand']);
	/** Every put, a repeated id included. */
	readonly rules: SpendingRule[] = [];
	readonly categoryList: Category[] = [];

	/** Set → joinSpendingReports and putSpendingRule fail. */
	spendingFails = false;
	/** Set → ensureBaseCurrency fails. */
	settingsFail = false;
	/** A method named here is recorded in `calls` and then fails. */
	readonly failing = new Set<'lastQuotes' | 'setQuoteMode' | 'putQuote' | 'refreshQuotes'>();

	private made = 0;
	/** Account key → currency of its operations that name none. */
	private readonly currencies = new Map<string, string>();
	private failNextEntries?: { accountKey: string | undefined };
	private loseNextAnswer = false;

	/** The next addEntries (of that account key, when given) fails and stores nothing. */
	failEntriesOnce(accountKey?: string): void {
		this.failNextEntries = { accountKey };
	}

	/** The next addEntries stores its batch and then fails, as if the answer was lost. */
	loseAnswerOnce(): void {
		this.loseNextAnswer = true;
	}

	private refuse(method: 'lastQuotes' | 'setQuoteMode' | 'putQuote' | 'refreshQuotes'): void {
		if (this.failing.has(method)) throw new Error(`${method} failed`);
	}

	async login(): Promise<void> {
		this.calls.push('login');
	}

	async ensureBaseCurrency(currency: string): Promise<boolean> {
		this.calls.push('ensureBaseCurrency');
		if (this.settingsFail) throw new Error('settings are not available');
		if (this.baseCurrency) return false;
		this.baseCurrency = currency;
		return true;
	}

	async accounts(): Promise<StoredAccount[]> {
		this.calls.push('accounts');
		return this.stored.map(({ id, name, key, mode }) => ({ id, name, key, mode }));
	}

	async createAccount(account: AccountData): Promise<StoredAccount> {
		this.calls.push('createAccount');
		const { key, name, accountType, currency, group } = account;
		const created = { id: `acc${++this.made}`, name, key, mode: trackingMode(account) };
		this.stored.push({ ...created, accountType, currency, group });
		return { ...created };
	}

	async saveSnapshot(
		accountId: string,
		positions: StoredPosition[],
		cash: Record<string, Dec>,
	): Promise<void> {
		this.calls.push('saveSnapshot');
		this.snapshots.push(structuredClone({ accountId, positions, cash }));
	}

	async addEntries(accountId: string, account: AccountRef, entries: Entry[]): Promise<void> {
		this.calls.push('addEntries');
		const failing = this.failNextEntries;
		if (failing && (failing.accountKey === undefined || failing.accountKey === account.key)) {
			this.failNextEntries = undefined;
			throw new Error('addEntries failed: nothing was stored');
		}
		const batch = structuredClone(entries).map((entry) => ({
			accountId,
			accountKey: account.key,
			id: entry.kind === 'operation' ? entry.operation.id : entry.id,
			amount: entry.kind === 'operation' ? entry.operation.amount : entry.amount,
			entry,
		}));
		// An id is taken per account key in the whole of Wealthfolio, not per account.
		const taken = batch.find((b, i) =>
			[...this.entries, ...batch.slice(0, i)].some(
				(e) => e.accountKey === b.accountKey && e.id === b.id,
			),
		);
		if (taken)
			throw new AlreadyRecorded(`${taken.accountKey}: ${taken.id} is already in Wealthfolio`);
		this.currencies.set(account.key, account.currency);
		this.entries.push(...batch);
		if (this.loseNextAnswer) {
			this.loseNextAnswer = false;
			throw new Error('addEntries stored its batch, but the answer was lost');
		}
	}

	async heldEntries(accountId: string, accountKey: string): Promise<HeldEntry[]> {
		this.calls.push('heldEntries');
		return this.entries
			.filter((e) => e.accountId === accountId && e.accountKey === accountKey)
			.map(({ id, amount }) => ({ id, amount }));
	}

	async assets(): Promise<StoredAsset[]> {
		this.calls.push('assets');
		return this.coins.map(({ id, symbol, mode }) => ({ id, symbol, mode }));
	}

	async createAsset(
		symbol: string,
		name: string | undefined,
		mode: QuoteMode,
	): Promise<StoredAsset> {
		this.calls.push('createAsset');
		const created = { id: `asset${++this.made}`, symbol: symbol.toUpperCase(), mode };
		this.coins.push({ ...created, name });
		return { ...created };
	}

	async setQuoteMode(assetId: string, mode: QuoteMode): Promise<void> {
		this.calls.push('setQuoteMode');
		this.refuse('setQuoteMode');
		const coin = this.coins.find((c) => c.id === assetId);
		if (coin) coin.mode = mode;
	}

	async lastQuotes(assetIds: string[]): Promise<Map<string, LastQuote>> {
		this.calls.push('lastQuotes');
		this.refuse('lastQuotes');
		const quotes = new Map<string, LastQuote>();
		for (const id of assetIds) {
			const quote = this.quotes.get(id);
			if (quote) quotes.set(id, structuredClone(quote));
		}
		return quotes;
	}

	async putQuote(assetId: string, usd: number, at: Date): Promise<void> {
		this.calls.push('putQuote');
		this.refuse('putQuote');
		this.prices.push({ assetId, usd, at: structuredClone(at) });
	}

	async refreshQuotes(assetIds: string[]): Promise<void> {
		this.calls.push('refreshQuotes');
		this.refuse('refreshQuotes');
		this.refreshed.push([...assetIds]);
	}

	async joinSpendingReports(accountId: string): Promise<void> {
		this.calls.push('joinSpendingReports');
		if (this.spendingFails) throw new Error('spending reports are not available');
		this.joined.add(accountId);
	}

	async putSpendingRule(rule: SpendingRule): Promise<void> {
		this.calls.push('putSpendingRule');
		if (this.spendingFails) throw new Error('spending rules are not available');
		this.rules.push(structuredClone(rule));
	}

	async categories(): Promise<Category[]> {
		this.calls.push('categories');
		return structuredClone(this.categoryList);
	}

	/**
	 * Rules are applied here, on reading; the first one that matches gives the category. A rule put
	 * again under its id replaces the earlier one and keeps its place.
	 */
	async charges(categoryIds: string[], since: Date): Promise<Charge[]> {
		this.calls.push('charges');
		const rules = [...new Map(this.rules.map((r) => [r.id, r])).values()];
		return this.entries.flatMap(({ accountId, accountKey, entry }) => {
			if (entry.kind !== 'operation' || !this.joined.has(accountId)) return [];
			const t = entry.operation;
			if (sign(t.amount) >= 0 || t.transfer || t.time < since) return [];
			const note = t.description ?? '';
			const categoryId = rules.find((r) => new RegExp(r.pattern).test(note))?.categoryId;
			if (categoryId === undefined || !categoryIds.includes(categoryId)) return [];
			const currency = t.currency || (this.currencies.get(accountKey) ?? '?');
			return [
				{
					categoryId,
					date: t.time.toISOString().slice(0, 10),
					charged: { amount: abs(t.amount), currency },
					original: structuredClone(t.original),
				},
			];
		});
	}
}
