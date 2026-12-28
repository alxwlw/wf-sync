/**
 * One sync run: fetch every connector → value the holdings → write to Wealthfolio.
 *
 * A failing connector is logged and skipped; the others still sync.
 */

import { checkAccounts } from './account-check.ts';
import { type Book, type Entry, restore, settle } from './book.ts';
import type { Config } from './config.ts';
import { type Connector, resolveConnector } from './connectors/base.ts';
import type { Dec } from './decimal.ts';
import { errorMessage } from './json.ts';
import type { Logger } from './log.ts';
import { type AccountData, type Position, type QuoteMode, trackingMode } from './models.ts';
import {
	awaitingReview,
	changedModes,
	listedForManual,
	manualQuotes,
	newAssetMode,
	type PriceSource,
	reviewQuotes,
	startMode,
	type Valuation,
	type ValuedSnapshot,
	valueHoldings,
} from './pricing.ts';
import type { AssetState, State } from './state.ts';
import {
	AlreadyRecorded,
	type LastQuote,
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
		}

		// 1. fetch
		const fetched: { connector: Connector; accounts: AccountData[] }[] = [];
		for (const c of connectors) {
			try {
				const accounts = await c.fetch();
				checkAccounts(accounts);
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
		const leftOut: [account: string, valued: ValuedSnapshot][] = [];
		let next = 0;
		for (const f of fetched) {
			// New objects: what a connector returned stays as it was.
			f.accounts = f.accounts.map((a) => {
				if (!a.holdings) return a;
				const valued = valuation.snapshots[next++]!;
				leftOut.push([a.name, valued]);
				summary.totalUsd += valued.totalUsd;
				return { ...a, holdings: valued.holdings };
			});
		}

		// Quote modes are settled after the valuation, which says whether the pass has coins, and
		// before anything is said or written about them.
		if (!opts.dryRun) {
			if (valuation.snapshots.some((s) => s.holdings.positions.length)) await this.takeModes();
			await this.auditMarketAssets(valuation);
		}
		for (const [name, valued] of leftOut) this.logLeftOut(name, valued, valuation.prices);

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
							const asset = await this.ensureAsset(p, startMode(p, valuation.prices, this.config));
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
			await this.putQuote(symbol, assetId, usd, today);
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
			this.wfAccounts.find((x) => x.key === a.key);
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

	/** `mode` is for an asset Wealthfolio does not have yet. */
	private async ensureAsset({ symbol, name }: Position, mode: QuoteMode): Promise<AssetState> {
		const cached = this.state.assets[symbol];
		const stored = await this.storedAssets();
		if (cached && stored.some((x) => x.id === cached.id)) return cached;

		const found = stored.find((x) => x.symbol === symbol);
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
		const created = await this.wf.createAsset(symbol, name, mode);
		stored.push(created);
		const s: AssetState = { id: created.id, mode, createdAt: this.world.now().getTime() };
		this.state.assets[symbol] = s;
		this.log.info(`Created asset ${symbol} (${mode})`);
		return s;
	}

	/**
	 * The assets of Wealthfolio, asked for once per pass. A quote mode changed there is taken into
	 * the state on that first read: the interface wins, and the audit then switches back a coin that
	 * `manual_symbols` names. When that read fails and a later one of the pass succeeds, the coin is
	 * switched back by the next pass.
	 */
	private async storedAssets(): Promise<StoredAsset[]> {
		if (this.wfAssets) return this.wfAssets;
		const stored = await this.wf.assets();
		for (const { symbol, asset, mode } of changedModes(this.state.assets, stored)) {
			asset.mode = mode;
			if (mode === 'MANUAL') {
				this.log.info(`${symbol}: set to MANUAL in Wealthfolio — priced by wf-sync from now on`);
				continue;
			}
			// The wait for a first market quote starts again, or an asset that never had one would be
			// switched back at once.
			asset.createdAt = this.world.now().getTime();
			// A listed coin goes back to MANUAL, and the audit says so.
			if (newAssetMode(symbol, this.config) === 'MARKET') {
				this.log.info(
					`${symbol}: set to MARKET in Wealthfolio — wf-sync no longer writes its price`,
				);
			}
		}
		return (this.wfAssets = stored);
	}

	/** A list that cannot be read only warns here: `ensureAsset` asks again where it is needed. */
	private async takeModes(): Promise<void> {
		try {
			await this.storedAssets();
		} catch (e) {
			this.log.warn(`Could not read the assets of Wealthfolio: ${errorMessage(e)}`);
		}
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
	 * So are those whose quote is far from the price of the coin: the market data goes by symbol and has
	 * found another coin.
	 * An asset that had quotes and merely went stale (provider outage, server down) is left alone.
	 * It goes by the modes of the state, so it runs after those of Wealthfolio are taken.
	 */
	private async auditMarketAssets({ prices, allPrices }: Valuation): Promise<void> {
		const now = this.world.now();
		let switched = false;
		try {
			for (const [symbol, asset] of listedForManual(this.state.assets, this.config)) {
				if (await this.switchToManual(symbol, asset, 'listed in manual_symbols')) switched = true;
			}

			const due = awaitingReview(this.state.assets, this.config, now);
			if (!due.length) return;
			let quotes: Map<string, LastQuote>;
			try {
				quotes = await this.wf.lastQuotes(due.map(([, a]) => a.id));
			} catch (e) {
				this.log.warn(`Could not read latest quotes: ${errorMessage(e)}`);
				return;
			}
			for (const finding of reviewQuotes(due, quotes, allPrices, now)) {
				const { symbol } = finding;
				if (finding.kind === 'stale') {
					this.log.warn(
						`${symbol}: last market quote is from ${finding.last.toISOString()}; check Wealthfolio market data`,
					);
					continue;
				}
				let reason = 'no market quotes from Wealthfolio providers';
				if (finding.kind === 'another-coin') {
					const { asset, quoted, usd } = finding;
					// A MANUAL asset keeps its last quote. Dust gets none at the end of the pass, so without
					// this one it would count at the quote of the other coin once its source has no price.
					if (!prices.has(symbol) && !(await this.putQuote(symbol, asset.id, usd, now))) continue;
					reason = `its market quote of $${quoted} is far from its price of $${usd}`;
				}
				if (await this.switchToManual(symbol, finding.asset, reason)) switched = true;
			}
		} finally {
			if (switched) this.state.save();
		}
	}

	/** False when Wealthfolio refused. */
	private async putQuote(symbol: string, assetId: string, usd: number, at: Date): Promise<boolean> {
		try {
			await this.wf.putQuote(assetId, usd, at);
			return true;
		} catch (e) {
			this.log.warn(`Could not save manual quote for ${symbol}: ${errorMessage(e)}`);
			return false;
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
		const kept = this.state.books[a.key];
		// Wealthfolio is asked first without a book (a lost state file is not a first import) and
		// when the end of the last write is not known.
		const known =
			kept && !kept.unconfirmed ? kept : await this.restoreBook(accountId, a, kept, now);
		let plan = settle(known, a, now);
		// Saved before the write: a lost answer or a killed process leaves the mark behind. The book
		// `settle` returns has none.
		if (kept && plan.entries.length) {
			kept.unconfirmed = true;
			this.state.save();
		}
		try {
			await this.writeEntries(accountId, a, plan.entries);
		} catch (e) {
			if (!(e instanceof AlreadyRecorded)) throw e;
			// Wealthfolio has some of these already: an operation came back after its id was dropped, or
			// the state file is older than the records (put back from a copy). A second refusal is an error.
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
		{ holdings, dust, unpriced }: ValuedSnapshot,
		prices: Map<string, number>,
	): void {
		for (const { symbol, quantity, usd } of dust) {
			this.log.debug(`${account}: dust ${quantity} ${symbol} (~$${usd.toFixed(2)}) skipped`);
		}
		for (const p of holdings.positions) {
			const { symbol } = p;
			if (!unpriced.includes(symbol)) continue;
			// A MARKET asset may still be priced by Wealthfolio (Yahoo). A MANUAL one is quoted with the
			// price another account gave in this pass, and without one keeps its last quote.
			const mode = this.state.assets[symbol]?.mode ?? startMode(p, prices, this.config);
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

const fmtCash = (cash: Record<string, Dec>) =>
	Object.entries(cash)
		.map(([c, v]) => `${v} ${c}`)
		.join(', ') || '—';
