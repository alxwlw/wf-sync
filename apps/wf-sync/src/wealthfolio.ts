/** Thin client for the Wealthfolio self-hosted REST API (/api/v1). */

import type { Entry, HeldEntry } from './book.ts';
import { abs, type Dec, neg, sign } from './decimal.ts';
import { HttpError, request } from './http.ts';
import { arr, path, str } from './json.ts';
import type { Logger } from './log.ts';
import type { AccountData, Money, SpendingRule } from './models.ts';

export interface WfAccount {
	id: string;
	name: string;
	accountType: string;
	currency: string;
	provider?: string | null;
	providerAccountId?: string | null;
	trackingMode?: string;
	isActive?: boolean;
	isArchived?: boolean;
}

export interface WfAsset {
	id: string;
	kind: string;
	displayCode?: string | null;
	instrumentSymbol?: string | null;
	instrumentType?: string | null;
	quoteMode: 'MARKET' | 'MANUAL';
	quoteCcy: string;
	name?: string | null;
}

export interface NewWfActivity {
	accountId: string;
	activityType: string;
	subtype?: string;
	activityDate: string;
	amount: string;
	currency: string;
	notes?: string;
	metadata?: string;
	needsReview?: boolean;
	sourceSystem: string;
	sourceRecordId: string;
	sourceGroupId?: string;
	idempotencyKey: string;
	status?: string;
}

export interface SnapshotHolding {
	assetId: string;
	symbol: string;
	quantity: string;
	currency: string;
}

export const PROVIDER = 'WF_SYNC';

const SEARCH_PAGE_SIZE = 500;
const SEARCH_PAGES = 200;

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

/** The signed amount by which a stored activity moves cash: only a POSTED one of these types does. */
function cashEffect(activity: unknown): Dec {
	if (str(path(activity, 'status')) !== 'POSTED') return '0';
	const type = str(path(activity, 'activityType')) ?? '';
	const amount = abs(str(path(activity, 'amount')) ?? '0');
	if (CASH_IN.has(type)) return amount;
	return CASH_OUT.has(type) ? neg(amount) : '0';
}

/**
 * A book entry as a Wealthfolio activity. Only some Wealthfolio types move cash (ADJUSTMENT does
 * not), so an opening balance or an adjustment is:
 *  - positive → CREDIT (no subtype): ignored by spending analytics;
 *  - negative opening balance → TRANSFER_OUT: money that left before the history window;
 *  - negative adjustment → WITHDRAWAL flagged for review: most likely a real expense the
 *    statement didn't show (e.g. a hold settled for a different amount).
 */
export function toActivity(
	accountId: string,
	account: Pick<AccountData, 'key' | 'currency'>,
	entry: Entry,
): NewWfActivity {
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

export class WealthfolioClient {
	private token?: string;

	constructor(
		readonly baseUrl: string,
		private readonly password: string | undefined,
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
		const res = await request(`${this.baseUrl}/api/v1/auth/login`, {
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
	 * committed, and resending it would create duplicates.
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
		const res = await request(`${this.baseUrl}/api/v1${path}`, {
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
	async settings(): Promise<{ baseCurrency?: string }> {
		const s = await this.call<unknown>('GET', '/settings');
		return { baseCurrency: str(path(s, 'baseCurrency')) || undefined };
	}

	async updateSettings(patch: Record<string, unknown>): Promise<void> {
		await this.call<unknown>('PUT', '/settings', patch);
	}

	// --- accounts ---------------------------------------------------------------
	listAccounts(): Promise<WfAccount[]> {
		return this.call('GET', '/accounts');
	}

	createAccount(a: {
		name: string;
		accountType: string;
		group?: string;
		currency: string;
		providerAccountId: string;
		trackingMode: 'HOLDINGS' | 'TRANSACTIONS';
	}): Promise<WfAccount> {
		return this.call(
			'POST',
			'/accounts',
			{ ...a, isDefault: false, isActive: true, isArchived: false, provider: PROVIDER },
			true,
			false,
		);
	}

	// --- spending reports -------------------------------------------------------
	spendingAccounts(): Promise<{ accountIds: string[] }> {
		return this.call('GET', '/spending/settings');
	}

	setSpendingAccounts(accountIds: string[]): Promise<unknown> {
		return this.call('PUT', '/spending/settings', { accountIds });
	}

	/** Below the 0 that the rule form starts from, so a rule written by hand wins. */
	upsertSpendingRule(rule: SpendingRule): Promise<unknown> {
		return this.call('POST', '/spending/rules/upsert', {
			...rule,
			matchType: 'regex',
			taxonomyId: 'spending_categories',
			activityType: 'WITHDRAWAL',
			priority: -100,
			isGlobal: true,
		});
	}

	async spendingCategories(): Promise<{ id: string; name: string; parentId?: string | null }[]> {
		const res = await this.call<{
			categories: { id: string; name: string; parentId?: string | null }[];
		}>('GET', '/taxonomies/spending_categories');
		return res.categories;
	}

	searchCashActivities(request: {
		categoryIds: string[];
		activityTypes: string[];
		startDate: string;
		offset: number;
		limit: number;
	}): Promise<{ items: unknown[] }> {
		return this.call('POST', '/spending/cash-activities/search', request);
	}

	// --- assets -----------------------------------------------------------------
	listAssets(): Promise<WfAsset[]> {
		return this.call('GET', '/assets');
	}

	createCryptoAsset(
		symbol: string,
		name: string | undefined,
		quoteMode: 'MARKET' | 'MANUAL',
		quoteCcy = 'USD',
	): Promise<WfAsset> {
		return this.call(
			'POST',
			'/assets',
			{
				kind: 'INVESTMENT',
				name: name ?? symbol,
				displayCode: symbol,
				isActive: true,
				quoteMode,
				quoteCcy,
				instrumentType: 'CRYPTO',
				instrumentSymbol: symbol,
				notes: 'Created by wf-sync',
			},
			true,
			false,
		);
	}

	setQuoteMode(assetId: string, quoteMode: 'MARKET' | 'MANUAL'): Promise<unknown> {
		return this.call('PUT', `/assets/pricing-mode/${encodeURIComponent(assetId)}`, { quoteMode });
	}

	// --- holdings snapshots -------------------------------------------------------
	saveSnapshot(
		accountId: string,
		holdings: SnapshotHolding[],
		cash: Record<string, string>,
		date?: string,
	): Promise<void> {
		return this.call('POST', '/snapshots', {
			accountId,
			holdings: holdings.map((h) => ({
				assetId: h.assetId,
				symbol: h.symbol,
				quantity: h.quantity,
				currency: h.currency,
			})),
			cashBalances: cash,
			snapshotDate: date,
		});
	}

	// --- quotes -------------------------------------------------------------------
	latestQuotes(
		assetIds: string[],
	): Promise<
		Record<
			string,
			{ quote?: { timestamp: string } | null; isStale?: boolean; quoteDate?: string | null }
		>
	> {
		return this.call('POST', '/market-data/quotes/latest', { assetIds });
	}

	syncMarketData(assetIds?: string[]): Promise<void> {
		return this.call('POST', '/market-data/sync', {
			assetIds: assetIds ?? null,
			refetchAll: false,
		});
	}

	putManualQuote(assetId: string, price: number, currency: string, at: Date): Promise<void> {
		const px = String(price);
		return this.call('PUT', `/market-data/quotes/${encodeURIComponent(assetId)}`, {
			id: `${assetId}_wfsync`,
			assetId,
			timestamp: at.toISOString(),
			open: px,
			high: px,
			low: px,
			close: px,
			adjclose: px,
			volume: '0',
			currency,
			dataSource: 'MANUAL',
			createdAt: new Date().toISOString(),
			notes: 'wf-sync',
		});
	}

	// --- activities -----------------------------------------------------------------
	/** Throws on any rejection (HTTP error or per-row errors). Never retried: see call(). */
	async createActivities(creates: NewWfActivity[]): Promise<number> {
		const res = await this.call<unknown>(
			'POST',
			'/activities/bulk',
			{ creates, updates: [], deleteIds: [] },
			true,
			false,
		);
		const errors = arr(path(res, 'errors'));
		if (errors.length)
			throw new Error(`Wealthfolio rejected activities: ${JSON.stringify(errors).slice(0, 500)}`);
		return arr(path(res, 'created')).length;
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
