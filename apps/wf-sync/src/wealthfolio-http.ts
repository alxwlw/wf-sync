/** Wealthfolio over its self-hosted REST API (/api/v1): the transport and the record formats. */

import type { Entry, HeldEntry } from './book.ts';
import { abs, type Dec, neg, sign } from './decimal.ts';
import { HttpError, request } from './http.ts';
import { arr, errorMessage, path, str } from './json.ts';
import type { Logger } from './log.ts';
import {
	type AccountData,
	type Money,
	type QuoteMode,
	type SpendingRule,
	type TrackingMode,
	trackingMode,
} from './models.ts';
import {
	type AccountRef,
	AlreadyRecorded,
	type Category,
	type Charge,
	type StoredAccount,
	type StoredAsset,
	type StoredPosition,
	type Wealthfolio,
} from './wealthfolio.ts';
import type { World } from './world.ts';

interface WfAccount {
	id: string;
	name: string;
	accountType: string;
	currency: string;
	provider?: string | null;
	providerAccountId?: string | null;
	trackingMode?: TrackingMode | 'NOT_SET';
	isActive?: boolean;
	isArchived?: boolean;
}

interface WfAsset {
	id: string;
	kind: string;
	displayCode?: string | null;
	instrumentSymbol?: string | null;
	instrumentType?: string | null;
	quoteMode: QuoteMode;
	quoteCcy: string;
	name?: string | null;
}

export interface NewWfActivity {
	accountId: string;
	activityType: string;
	activityDate: string;
	amount: string;
	currency: string;
	notes?: string;
	payee?: string | undefined;
	metadata?: string;
	needsReview?: boolean;
	sourceSystem: string;
	sourceRecordId: string;
	sourceGroupId?: string;
	idempotencyKey: string;
	status?: string;
}

const PROVIDER = 'WF_SYNC';
// The server refuses a duplicate with a text only: it has no code of its own.
const DUPLICATE = /duplicate|unique constraint|idempotency/i;

/** Wealthfolio refuses a longer name, and the whole batch with it. In characters, not UTF-16 units. */
const MAX_PAYEE_LENGTH = 200;

const SEARCH_PAGE_SIZE = 500;
const SEARCH_PAGES = 200;
const CHARGE_PAGE_SIZE = 200;
const SPENDING_TAXONOMY = 'spending_categories';

const CASH_IN = new Set(['CREDIT', 'DEPOSIT', 'TRANSFER_IN', 'INTEREST', 'DIVIDEND']);
const CASH_OUT = new Set(['WITHDRAWAL', 'TRANSFER_OUT', 'FEE', 'TAX']);

// Records already in Wealthfolio hold these names: never rename them.
const ORIGINAL_AMOUNT = 'operationAmount';
const ORIGINAL_CURRENCY = 'operationCurrency';

/** The amount in the currency of the operation, as toActivity stored it. */
export function originalOf(activity: unknown): Money | undefined {
	const amount = str(path(activity, 'metadata', ORIGINAL_AMOUNT));
	const currency = str(path(activity, 'metadata', ORIGINAL_CURRENCY));
	return amount === undefined || currency === undefined ? undefined : { amount, currency };
}

/** A row of the cash activity search as a charge. */
export function chargeOf(item: unknown): Charge {
	const assignment = arr(path(item, 'assignments')).find(
		(a) => path(a, 'taxonomyId') === SPENDING_TAXONOMY,
	);
	return {
		categoryId: str(path(assignment, 'categoryId')),
		date: (str(path(item, 'activityDate')) ?? '').slice(0, 10),
		charged: {
			amount: abs(str(path(item, 'amount')) ?? '0'),
			currency: str(path(item, 'currency')) ?? '?',
		},
		original: originalOf(item),
	};
}

/** The signed amount by which a stored activity moves cash: only a POSTED one of these types does. */
function cashEffect(activity: unknown): Dec {
	if (str(path(activity, 'status')) !== 'POSTED') return '0';
	const type = str(path(activity, 'activityType')) ?? '';
	const amount = abs(str(path(activity, 'amount')) ?? '0');
	if (CASH_IN.has(type)) return amount;
	return CASH_OUT.has(type) ? neg(amount) : '0';
}

const payeeName = (name: string | undefined) =>
	Array.from((name ?? '').trim())
		.slice(0, MAX_PAYEE_LENGTH)
		.join('') || undefined;

/**
 * A book entry as a Wealthfolio activity. Only some Wealthfolio types move cash (ADJUSTMENT does
 * not), so an opening balance or an adjustment is:
 *  - positive → CREDIT (no subtype): ignored by spending analytics;
 *  - negative opening balance → TRANSFER_OUT: money that left before the history window;
 *  - negative adjustment → WITHDRAWAL flagged for review: most likely a real expense the
 *    statement didn't show (e.g. a hold settled for a different amount).
 */
export function toActivity(accountId: string, account: AccountRef, entry: Entry): NewWfActivity {
	const record = (id: string) => ({
		accountId,
		sourceSystem: PROVIDER,
		sourceRecordId: id,
		idempotencyKey: `wfsync:${account.key}:${id}`,
		status: 'POSTED',
	});

	if (entry.kind === 'operation') {
		const t = entry.operation;
		const metadata = t.original
			? {
					...t.metadata,
					[ORIGINAL_AMOUNT]: t.original.amount,
					[ORIGINAL_CURRENCY]: t.original.currency,
				}
			: t.metadata;
		const inflow = sign(t.amount) > 0;
		return {
			...record(t.id),
			activityType: t.transfer
				? inflow
					? 'TRANSFER_IN'
					: 'TRANSFER_OUT'
				: inflow
					? 'DEPOSIT'
					: 'WITHDRAWAL',
			activityDate: t.time.toISOString(),
			amount: abs(t.amount),
			currency: t.currency || account.currency,
			notes: t.description || undefined,
			payee: payeeName(t.payee),
			metadata: metadata ? JSON.stringify(metadata) : undefined,
			sourceGroupId: t.transfer?.group,
		};
	}

	const positive = sign(entry.amount) > 0;
	const opening = entry.kind === 'opening';
	return {
		...record(entry.id),
		activityType: positive ? 'CREDIT' : opening ? 'TRANSFER_OUT' : 'WITHDRAWAL',
		activityDate: entry.time.toISOString(),
		amount: abs(entry.amount),
		currency: account.currency,
		notes: opening ? 'Opening balance (wf-sync)' : 'Balance adjustment (wf-sync)',
		needsReview: !opening,
		sourceGroupId: !positive && opening ? `wfsync:opening:${account.key}` : undefined,
	};
}

const storedAccount = (a: WfAccount): StoredAccount => ({
	id: a.id,
	name: a.name,
	key: a.provider === PROVIDER ? (a.providerAccountId ?? undefined) : undefined,
	mode: a.trackingMode === 'NOT_SET' ? undefined : a.trackingMode,
});

const storedAsset = (a: WfAsset): StoredAsset => ({
	id: a.id,
	symbol:
		a.instrumentType === 'CRYPTO' && a.quoteCcy === 'USD'
			? (a.instrumentSymbol ?? a.displayCode)?.toUpperCase()
			: undefined,
	mode: a.quoteMode,
});

export class WealthfolioClient implements Wealthfolio {
	private token?: string;

	constructor(
		readonly baseUrl: string,
		private readonly password: string | undefined,
		private readonly world: Pick<World, 'fetch' | 'sleep' | 'now'>,
		private readonly log: Logger,
	) {}

	async login(): Promise<void> {
		const status = await this.call<
			{ requiresPassword?: boolean; requires_password?: boolean } | undefined
		>('GET', '/auth/status', undefined, false).catch(() => undefined);
		if (!this.password) {
			this.log.debug(`No password configured; auth status: ${JSON.stringify(status)}`);
			return;
		}
		const res = await request(this.world, `${this.baseUrl}/api/v1/auth/login`, {
			method: 'POST',
			json: { password: this.password },
			retries: 0,
		});
		const body = await res.text();
		if (!res.ok) throw new HttpError(res.status, body, '/auth/login');
		const cookies = res.headers.getSetCookie();
		for (const c of cookies) {
			const m = /(?:^|;\s*)wf_session=([^;]+)/.exec(c);
			if (m?.[1]) this.token = m[1];
		}
		if (!this.token)
			throw new Error('Wealthfolio login succeeded but no session cookie was returned');
	}

	/**
	 * `idempotent: false` disables network retries: a timed-out POST may still have been
	 * committed, and resending it would create duplicates. A 401 is still sent again after a
	 * login: a refused session writes nothing.
	 */
	private async call<T>(
		method: string,
		path: string,
		json?: unknown,
		retryAuth = true,
		idempotent = true,
	): Promise<T> {
		const headers: Record<string, string> = {};
		if (this.token) headers.authorization = `Bearer ${this.token}`;
		const res = await request(this.world, `${this.baseUrl}/api/v1${path}`, {
			method,
			json,
			headers,
			timeoutMs: 120_000,
			retries: idempotent ? 2 : 0,
		});
		if (res.status === 401 && retryAuth && this.password) {
			await this.login();
			return this.call<T>(method, path, json, false, idempotent);
		}
		const text = await res.text();
		if (!res.ok) throw new HttpError(res.status, text, `${method} ${path}`);
		return (text ? JSON.parse(text) : undefined) as T;
	}

	// --- settings ---------------------------------------------------------------
	async ensureBaseCurrency(currency: string): Promise<boolean> {
		const settings = await this.call<unknown>('GET', '/settings');
		if (str(path(settings, 'baseCurrency'))) return false;
		await this.call<unknown>('PUT', '/settings', { baseCurrency: currency });
		return true;
	}

	// --- accounts ---------------------------------------------------------------
	async accounts(): Promise<StoredAccount[]> {
		const accounts = await this.call<WfAccount[]>('GET', '/accounts');
		return accounts.map(storedAccount);
	}

	async createAccount(account: AccountData): Promise<StoredAccount> {
		const created = await this.call<WfAccount>(
			'POST',
			'/accounts',
			{
				name: account.name,
				accountType: account.accountType,
				group: account.group,
				currency: account.currency,
				providerAccountId: account.key,
				trackingMode: trackingMode(account),
				isDefault: false,
				isActive: true,
				isArchived: false,
				provider: PROVIDER,
			},
			true,
			false,
		);
		return storedAccount(created);
	}

	// --- spending reports -------------------------------------------------------
	async joinSpendingReports(accountId: string): Promise<void> {
		const { accountIds } = await this.call<{ accountIds: string[] }>('GET', '/spending/settings');
		await this.call<unknown>('PUT', '/spending/settings', {
			accountIds: [...new Set([...accountIds, accountId])],
		});
	}

	/** Below the 0 that the rule form starts from, so a rule written by hand wins. */
	async putSpendingRule(rule: SpendingRule): Promise<void> {
		await this.call<unknown>('POST', '/spending/rules/upsert', {
			...rule,
			matchType: 'regex',
			taxonomyId: SPENDING_TAXONOMY,
			activityType: 'WITHDRAWAL',
			priority: -100,
			isGlobal: true,
		});
	}

	async categories(): Promise<Category[]> {
		const res = await this.call<{
			categories: { id: string; name: string; parentId?: string | null }[];
		}>('GET', `/taxonomies/${SPENDING_TAXONOMY}`);
		return res.categories.map((c) => ({
			id: c.id,
			name: c.name,
			parentId: c.parentId || undefined,
		}));
	}

	async charges(categoryIds: string[], since: Date): Promise<Charge[]> {
		const charges: Charge[] = [];
		for (let offset = 0; ; offset += CHARGE_PAGE_SIZE) {
			const { items } = await this.call<{ items: unknown[] }>(
				'POST',
				'/spending/cash-activities/search',
				{
					categoryIds,
					activityTypes: ['WITHDRAWAL'],
					startDate: since.toISOString(),
					offset,
					limit: CHARGE_PAGE_SIZE,
				},
			);
			for (const item of items) charges.push(chargeOf(item));
			if (items.length < CHARGE_PAGE_SIZE) return charges;
		}
	}

	// --- assets -----------------------------------------------------------------
	async assets(): Promise<StoredAsset[]> {
		const assets = await this.call<WfAsset[]>('GET', '/assets');
		return assets.map(storedAsset);
	}

	async createAsset(
		symbol: string,
		name: string | undefined,
		mode: QuoteMode,
	): Promise<StoredAsset> {
		const created = await this.call<WfAsset>(
			'POST',
			'/assets',
			{
				kind: 'INVESTMENT',
				name: name ?? symbol,
				displayCode: symbol,
				isActive: true,
				quoteMode: mode,
				quoteCcy: 'USD',
				instrumentType: 'CRYPTO',
				instrumentSymbol: symbol,
				notes: 'Created by wf-sync',
			},
			true,
			false,
		);
		return storedAsset(created);
	}

	async setQuoteMode(assetId: string, mode: QuoteMode): Promise<void> {
		await this.call<unknown>('PUT', `/assets/pricing-mode/${encodeURIComponent(assetId)}`, {
			quoteMode: mode,
		});
	}

	// --- holdings snapshots -------------------------------------------------------
	async saveSnapshot(
		accountId: string,
		positions: StoredPosition[],
		cash: Record<string, Dec>,
	): Promise<void> {
		// No date: the server stamps "today" in the user's configured timezone.
		await this.call<unknown>('POST', '/snapshots', {
			accountId,
			holdings: positions.map((p) => ({
				assetId: p.assetId,
				symbol: p.symbol,
				quantity: p.quantity,
				currency: 'USD',
			})),
			cashBalances: cash,
		});
	}

	// --- quotes -------------------------------------------------------------------
	async lastQuotes(assetIds: string[]): Promise<Map<string, Date>> {
		const latest = await this.call<Record<string, { quote?: { timestamp: string } | null }>>(
			'POST',
			'/market-data/quotes/latest',
			{ assetIds },
		);
		const quotes = new Map<string, Date>();
		for (const id of assetIds) {
			const quote = latest[id]?.quote;
			if (quote) quotes.set(id, new Date(quote.timestamp));
		}
		return quotes;
	}

	async refreshQuotes(assetIds: string[]): Promise<void> {
		await this.call<unknown>('POST', '/market-data/sync', { assetIds, refetchAll: false });
	}

	async putQuote(assetId: string, usd: number, at: Date): Promise<void> {
		// A small price goes as an exponent ("1.5e-7"): Wealthfolio 3.13.1 reads it, checked on a running server.
		const px = String(usd);
		await this.call<unknown>('PUT', `/market-data/quotes/${encodeURIComponent(assetId)}`, {
			id: `${assetId}_wfsync`,
			assetId,
			timestamp: at.toISOString(),
			open: px,
			high: px,
			low: px,
			close: px,
			adjclose: px,
			volume: '0',
			currency: 'USD',
			dataSource: 'MANUAL',
			createdAt: this.world.now().toISOString(),
			notes: 'wf-sync',
		});
	}

	// --- activities -----------------------------------------------------------------
	/** Not retried, except after a 401, which wrote nothing: see call(). */
	async addEntries(accountId: string, account: AccountRef, entries: Entry[]): Promise<void> {
		try {
			const res = await this.call<unknown>(
				'POST',
				'/activities/bulk',
				{
					creates: entries.map((e) => toActivity(accountId, account, e)),
					updates: [],
					deleteIds: [],
				},
				true,
				false,
			);
			const errors = arr(path(res, 'errors'));
			if (errors.length)
				throw new Error(`Wealthfolio rejected activities: ${JSON.stringify(errors).slice(0, 500)}`);
		} catch (e) {
			const message = errorMessage(e);
			if (DUPLICATE.test(message)) throw new AlreadyRecorded(message, { cause: e });
			throw e;
		}
	}

	/**
	 * What wf-sync has written to an account before, as Wealthfolio has it now. All of it or an
	 * error: the amounts add up to a balance.
	 */
	async heldEntries(accountId: string, accountKey: string): Promise<HeldEntry[]> {
		const prefix = `wfsync:${accountKey}:`;
		const held: HeldEntry[] = [];
		for (let page = 0; page < SEARCH_PAGES; page++) {
			const res = await this.call<unknown>('POST', '/activities/search', {
				page,
				pageSize: SEARCH_PAGE_SIZE,
				accountIdFilter: accountId,
			});
			const rows = arr(path(res, 'data'));
			for (const r of rows) {
				const key = str(path(r, 'idempotencyKey'));
				if (key?.startsWith(prefix))
					held.push({ id: key.slice(prefix.length), amount: cashEffect(r) });
			}
			if (rows.length < SEARCH_PAGE_SIZE) return held;
		}
		throw new Error(
			`${accountKey}: more than ${SEARCH_PAGES * SEARCH_PAGE_SIZE} records in Wealthfolio, not all of them were read`,
		);
	}
}
