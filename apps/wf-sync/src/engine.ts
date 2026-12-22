/**
 * One sync run: fetch every connector → value the holdings → write to Wealthfolio.
 *
 * A failing connector is logged and skipped; the others still sync.
 */

import { type Book, type Entry, restore, settle } from './book.ts';
import type { Config } from './config.ts';
import { type Connector, resolveConnector } from './connectors/base.ts';
import type { Dec } from './decimal.ts';
import { errorMessage } from './json.ts';
import type { Logger } from './log.ts';
import { type AccountData, trackingMode } from './models.ts';
import {
	awaitingReview,
	listedForManual,
	manualQuotes,
	newAssetMode,
	type PriceSource,
	reviewQuotes,
	type ValuedSnapshot,
	valueHoldings,
} from './pricing.ts';
import type { AssetState, State } from './state.ts';
import {
	AlreadyRecorded,
	type StoredAccount,
	type StoredAsset,
	type StoredPosition,
	type Wealthfolio,
} from './wealthfolio.ts';
import type { World } from './world.ts';

export interface RunSummary {
	ok: string[];
	failed: { id: string; error: string }[];
	accounts: number;
	activities: number;
	totalUsd: number;
}

/**
 * Plugins are loaded without a type check, so one can return an account of both kinds, and its
 * operations would be dropped. The parameter is not AccountData: that type has no such account.
 */
function assertOneKind(
	accounts: { name: string; holdings?: unknown; transactions?: unknown }[],
): void {
	const both = accounts.find((a) => a.holdings && a.transactions);
	if (both) {
		throw new Error(
			`Account "${both.name}" has both holdings and transactions: return one of them`,
		);
	}
}

export interface BuiltConnectors {
	connectors: Connector[];
	/** Connectors whose type/plugin could not be loaded; reported, the rest still run. */
	failed: { id: string; error: string }[];
}

export async function buildConnectors(
	config: Config,
	state: State,
	world: World,
	log: Logger,
): Promise<BuiltConnectors> {
	const out: BuiltConnectors = { connectors: [], failed: [] };
	for (const c of config.connectors.filter((x) => x.enabled)) {
		try {
			const connectorClass = await resolveConnector(c.type, config.pluginsDir);
			out.connectors.push(
				new connectorClass(c.id, c.type, c.name, c.options, {
					state: state.connector(c.id),
					log: log.child(c.id),
					saveState: () => state.save(),
					world,
				}),
			);
		} catch (e) {
			const error = errorMessage(e);
			log.error(`[${c.id}] cannot load connector '${c.type}': ${error}`);
			out.failed.push({ id: c.id, error });
		}
	}
	return out;
}

export class SyncEngine {
	private wfAccounts?: StoredAccount[];
	private wfAssets?: StoredAsset[];

	constructor(
		private readonly config: Config,
		private readonly state: State,
		private readonly wf: Wealthfolio,
		private readonly prices: PriceSource,
		private readonly world: Pick<World, 'now'>,
		private readonly log: Logger,
	) {}

	async run(
		connectors: Connector[],
		opts: {
			/** Set → nothing is written, and what would be goes here line by line. */
			dryRun?: (line: string) => void;
		} = {},
	): Promise<RunSummary> {
		const summary: RunSummary = { ok: [], failed: [], accounts: 0, activities: 0, totalUsd: 0 };
		const today = this.world.now();

		if (!opts.dryRun) {
			await this.wf.login();
			await this.ensureBaseCurrency();
			await this.auditMarketAssets();
		}

		// 1. fetch
		const fetched: { connector: Connector; accounts: AccountData[] }[] = [];
		for (const c of connectors) {
			try {
				const accounts = await c.fetch();
				assertOneKind(accounts);
				fetched.push({ connector: c, accounts });
			} catch (e) {
				const msg = errorMessage(e);
				this.log.error(`[${c.id}] fetch failed: ${msg}`);
				summary.failed.push({ id: c.id, error: msg });
				// What the connector stored before it failed (a rotated token, say) stays.
				if (!opts.dryRun) this.state.save();
			}
		}

		// 2. value every holdings snapshot together (one `coins` call per pass)
		const snapshots = fetched.flatMap((f) =>
			f.accounts.flatMap((a) => (a.holdings ? [a.holdings] : [])),
		);
		const valuation = await valueHoldings(snapshots, this.prices, this.config);
		let next = 0;
		for (const f of fetched) {
			// New objects: what a connector returned stays as it was.
			f.accounts = f.accounts.map((a) => {
				if (!a.holdings) return a;
				const valued = valuation.snapshots[next++]!;
				this.logLeftOut(a.name, valued, valuation.prices);
				summary.totalUsd += valued.totalUsd;
				return { ...a, holdings: valued.holdings };
			});
		}

		if (opts.dryRun) {
			for (const f of fetched) {
				for (const a of f.accounts) this.printAccount(a, opts.dryRun);
				summary.ok.push(f.connector.id);
			}
			return summary;
		}

		// 3. write
		const touchedMarketAssets = new Set<string>();
		for (const { connector, accounts } of fetched) {
			try {
				for (const a of accounts) {
					const accountId = await this.ensureAccount(a);
					if (a.transactions) await this.joinSpendingReports(connector, accountId);
					if (a.holdings) {
						const holdings: StoredPosition[] = [];
						for (const p of a.holdings.positions) {
							const asset = await this.ensureAsset(p.symbol, p.name);
							if (asset.mode === 'MARKET') touchedMarketAssets.add(asset.id);
							holdings.push({ assetId: asset.id, symbol: p.symbol, quantity: p.quantity });
						}
						await this.wf.saveSnapshot(accountId, holdings, a.holdings.cash);
						this.log.info(
							`[${connector.id}] ${a.name}: snapshot with ${holdings.length} position(s), cash ${fmtCash(a.holdings.cash)}`,
						);
					} else if (trackingMode(a) === 'TRANSACTIONS') {
						summary.activities += await this.importTransactions(accountId, a);
					}
					summary.accounts++;
				}
				await this.seedSpendingRules(connector);
				await connector.onSynced?.();
				summary.ok.push(connector.id);
			} catch (e) {
				const msg = errorMessage(e);
				this.log.error(`[${connector.id}] write failed: ${msg}`);
				summary.failed.push({ id: connector.id, error: msg });
			} finally {
				this.state.save();
			}
		}

		// 4. prices: push our quotes for MANUAL assets, ask Wealthfolio to refresh MARKET ones
		for (const { symbol, assetId, usd } of manualQuotes(valuation.prices, this.state.assets)) {
			try {
				await this.wf.putQuote(assetId, usd, today);
			} catch (e) {
				this.log.warn(`Could not save manual quote for ${symbol}: ${errorMessage(e)}`);
			}
		}
		if (touchedMarketAssets.size) {
			await this.wf
				.refreshQuotes([...touchedMarketAssets])
				.catch((e: unknown) =>
					this.log.warn(`Market data sync request failed: ${errorMessage(e)}`),
				);
		}
		return summary;
	}

	// ---------------------------------------------------------------------------
	// accounts & assets

	private async ensureAccount(a: AccountData): Promise<string> {
		this.wfAccounts ??= await this.wf.accounts();
		const known = this.state.accounts[a.key];
		const existing =
			(known && this.wfAccounts.find((x) => x.id === known)) ||
			// A plugin can leave the key out: that must not match an account made by hand, which has none.
			this.wfAccounts.find((x) => x.key !== undefined && x.key === a.key);
		if (existing) {
			const mode = trackingMode(a);
			if (existing.mode && existing.mode !== mode) {
				throw new Error(
					`Account "${existing.name}" is in ${existing.mode} mode, wf-sync needs ${mode}`,
				);
			}
			this.state.accounts[a.key] = existing.id;
			return existing.id;
		}
		const created = await this.wf.createAccount(a);
		this.log.info(`Created Wealthfolio account "${a.name}" (${trackingMode(a)})`);
		this.wfAccounts.push(created);
		this.state.accounts[a.key] = created.id;
		return created.id;
	}

	// ---------------------------------------------------------------------------
	// spending reports: a report without categories loses no money, so failures only warn

	/**
	 * Once per account and before its operations arrive: Wealthfolio applies its rules on
	 * arrival, to accounts in the reports only. Taking one out in the UI later stays that way.
	 */
	private async joinSpendingReports(connector: Connector, accountId: string): Promise<void> {
		if (!connector.spendingRules?.().length) return;
		const joined = this.state.spending.accounts;
		if (joined[accountId]) return;
		try {
			await this.wf.joinSpendingReports(accountId);
			joined[accountId] = true;
		} catch (e) {
			this.log.warn(`[${connector.id}] could not join spending reports: ${errorMessage(e)}`);
		}
	}

	/** Once per version of the rules, so a rule changed in the UI stays changed until then. */
	private async seedSpendingRules(connector: Connector): Promise<void> {
		const rules = connector.spendingRules?.() ?? [];
		if (!rules.length) return;
		const seeded = this.state.spending.rules;
		const version = String(Bun.hash(JSON.stringify(rules)));
		if (seeded[connector.id] === version) return;
		try {
			for (const rule of rules) await this.wf.putSpendingRule(rule);
			seeded[connector.id] = version;
		} catch (e) {
			this.log.warn(`[${connector.id}] could not seed spending rules: ${errorMessage(e)}`);
		}
	}

	private async ensureAsset(symbol: string, name?: string): Promise<AssetState> {
		const cached = this.state.assets[symbol];
		this.wfAssets ??= await this.wf.assets();
		if (cached && this.wfAssets.some((x) => x.id === cached.id)) return cached;

		const found = this.wfAssets.find((x) => x.symbol === symbol);
		if (found) {
			// createdAt = first seen by wf-sync, so pre-existing assets get the same grace period.
			const s: AssetState = {
				id: found.id,
				mode: found.mode,
				createdAt: this.world.now().getTime(),
			};
			this.state.assets[symbol] = s;
			return s;
		}
		const mode = newAssetMode(symbol, this.config);
		const created = await this.wf.createAsset(symbol, name, mode);
		this.wfAssets.push(created);
		const s: AssetState = { id: created.id, mode, createdAt: this.world.now().getTime() };
		this.state.assets[symbol] = s;
		this.log.info(`Created asset ${symbol} (${mode})`);
		return s;
	}

	/** A fresh Wealthfolio (onboarding skipped) has no base currency, and then no valuation runs at all. */
	private async ensureBaseCurrency(): Promise<void> {
		try {
			if (await this.wf.ensureBaseCurrency(this.config.baseCurrency)) {
				this.log.warn(
					`Wealthfolio had no base currency; set it to ${this.config.baseCurrency} (base_currency in config)`,
				);
			}
		} catch (e) {
			this.log.warn(`Could not check Wealthfolio base currency: ${errorMessage(e)}`);
		}
	}

	/**
	 * MARKET assets listed in `manual_symbols`, and those Wealthfolio has never managed to price
	 * (e.g. a token Yahoo doesn't list), are switched to MANUAL so wf-sync's own prices are used.
	 * An asset that had quotes and merely went stale (provider outage, server down) is left alone.
	 */
	private async auditMarketAssets(): Promise<void> {
		const now = this.world.now();
		let switched = false;
		try {
			for (const [symbol, asset] of listedForManual(this.state.assets, this.config)) {
				if (await this.switchToManual(symbol, asset, 'listed in manual_symbols')) switched = true;
			}

			const due = awaitingReview(this.state.assets, this.config, now);
			if (!due.length) return;
			let quotes: Map<string, Date>;
			try {
				quotes = await this.wf.lastQuotes(due.map(([, a]) => a.id));
			} catch (e) {
				this.log.warn(`Could not read latest quotes: ${errorMessage(e)}`);
				return;
			}
			for (const finding of reviewQuotes(due, quotes, now)) {
				const { symbol } = finding;
				if (finding.kind === 'stale') {
					this.log.warn(
						`${symbol}: last market quote is from ${finding.last.toISOString()}; check Wealthfolio market data`,
					);
					continue;
				}
				const reason = 'no market quotes from Wealthfolio providers';
				if (await this.switchToManual(symbol, finding.asset, reason)) switched = true;
			}
		} finally {
			if (switched) this.state.save();
		}
	}

	/** False when Wealthfolio refused: the asset stays MARKET and the next pass tries again. */
	private async switchToManual(
		symbol: string,
		asset: AssetState,
		reason: string,
	): Promise<boolean> {
		try {
			await this.wf.setQuoteMode(asset.id, 'MANUAL');
			asset.mode = 'MANUAL';
			this.log.info(`${symbol}: ${reason} — switched to wf-sync prices (MANUAL)`);
			return true;
		} catch (e) {
			this.log.warn(`${symbol}: could not switch to MANUAL: ${errorMessage(e)}`);
			return false;
		}
	}

	// ---------------------------------------------------------------------------
	// transactions

	private async importTransactions(accountId: string, a: AccountData): Promise<number> {
		const now = this.world.now();
		// Without a book Wealthfolio is asked first: a lost state file is not a first import.
		const known = this.state.books[a.key] ?? (await this.restoreBook(accountId, a, undefined, now));
		let plan = settle(known, a, now);
		try {
			await this.writeEntries(accountId, a, plan.entries);
		} catch (e) {
			if (!(e instanceof AlreadyRecorded)) throw e;
			// Wealthfolio has some of these already: the answer to an earlier write or the state was
			// lost, or an operation came back after its id was dropped. A second refusal is an error.
			plan = settle(await this.restoreBook(accountId, a, known, now), a, now);
			await this.writeEntries(accountId, a, plan.entries);
		}
		// No book until the write succeeds, so a failed first import is tried again.
		const { book, entries } = plan;
		this.state.books[a.key] = book;

		for (const e of entries) {
			if (e.kind === 'adjustment') {
				this.log.warn(
					`${a.name}: balance drift ${e.amount} ${a.currency}, adding an adjustment for review`,
				);
			}
		}
		if (entries.length)
			this.log.info(
				`${a.name}: wrote ${entries.length} activit(ies), balance ${book.balance} ${a.currency}`,
			);
		return entries.length;
	}

	private async restoreBook(
		accountId: string,
		a: AccountData,
		book: Book | undefined,
		now: Date,
	): Promise<Book | undefined> {
		const held = await this.wf.heldEntries(accountId, a.key);
		if (held.length)
			this.log.warn(
				`${a.name}: ${held.length} record(s) already in Wealthfolio, balance recalculated from them`,
			);
		return restore(book, held, now);
	}

	private async writeEntries(accountId: string, a: AccountData, entries: Entry[]): Promise<void> {
		if (entries.length) await this.wf.addEntries(accountId, a, entries);
	}

	private logLeftOut(
		account: string,
		{ dust, unpriced }: ValuedSnapshot,
		prices: Map<string, number>,
	): void {
		for (const { symbol, quantity, usd } of dust) {
			this.log.debug(`${account}: dust ${quantity} ${symbol} (~$${usd.toFixed(2)}) skipped`);
		}
		for (const symbol of unpriced) {
			// A MARKET asset may still be priced by Wealthfolio (Yahoo). A MANUAL one is quoted with the
			// price another account gave in this pass, and without one keeps its last quote.
			const mode = this.state.assets[symbol]?.mode ?? newAssetMode(symbol, this.config);
			const outlook =
				mode !== 'MANUAL'
					? 'relying on Wealthfolio market data'
					: prices.has(symbol)
						? 'its quote comes from another account'
						: 'it is priced by wf-sync, so it gets no new quote';
			this.log.warn(`${account}: no USD price found for ${symbol}; ${outlook}`);
		}
	}

	private printAccount(a: AccountData, line: (text: string) => void): void {
		const mode = trackingMode(a);
		line(`\n■ ${a.name}  [${a.key}]  ${mode} ${a.currency}`);
		if (a.holdings) {
			for (const p of a.holdings.positions) line(`    ${p.symbol.padEnd(10)} ${p.quantity}`);
			for (const [c, v] of Object.entries(a.holdings.cash)) line(`    ${c.padEnd(10)} ${v} (cash)`);
		}
		if (a.transactions) {
			line(
				`    ${a.transactions.length} operation(s) in window, balance ${a.currentBalance} ${a.currency}`,
			);
			for (const t of a.transactions.slice(-5)) {
				line(
					`    ${t.time.toISOString().slice(0, 16)} ${t.amount.padStart(12)}  ${t.description ?? ''}`,
				);
			}
		}
	}
}

export const isoDate = (d: Date) =>
	`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const fmtCash = (cash: Record<string, Dec>) =>
	Object.entries(cash)
		.map(([c, v]) => `${v} ${c}`)
		.join(', ') || '—';
