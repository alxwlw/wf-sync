/**
 * The price rules. What each holdings snapshot is worth: USD prices for its positions, then
 * stablecoins and dust. The prices also serve assets Wealthfolio can't price itself (MANUAL quote
 * mode), and come in through `PriceSource`. Which assets those are, and when a market quote is
 * missing or stale, is decided here too.
 *
 * Order: USD stablecoins = 1 → the source's own price → DefiLlama by coin id / contract
 * → public exchange tickers on the holding's own exchange, then others.
 *
 * A token known by its contract stops before the tickers: they go by symbol, and a worthless token
 * may share its symbol with a coin that trades. Wealthfolio's market data goes by symbol too, so a
 * quote far from the price of the coin is taken for another coin's.
 */

import type { Config } from './config.ts';
import { type Dec, fromFixed, isZero, toFixed, toNumber } from './decimal.ts';
import { HoldingsSnapshot, type Position, type QuoteMode } from './models.ts';
import type { AssetState } from './state.ts';
import { isUsdStable } from './symbols.ts';
import type { LastQuote, StoredAsset } from './wealthfolio.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A MARKET asset, new or just put back on market data, gets this long to receive its first market quote. */
export const FIRST_QUOTE_WAIT_MS = 6 * HOUR_MS;
/** A market quote older than this is reported. The asset stays with Wealthfolio: a provider outage is not a reason to switch. */
const STALE_QUOTE_MS = 4 * DAY_MS;
/** A market quote this many times above or below the price of the coin is another coin's. */
const ANOTHER_COIN_FACTOR = 3;

/** USD prices as the outside world gives them. Neither call fails: what could not be read is logged and left out. */
export interface PriceSource {
	/** By DefiLlama coin id: "coingecko:bitcoin", "ethereum:0xa0b8…". */
	coins(ids: string[]): Promise<Map<string, CoinPrice>>;
	/** Last prices on one exchange by pair, "BTC/USDT". Empty for an exchange it does not know. */
	tickers(exchange: string): Promise<Map<string, number>>;
}

export interface CoinPrice {
	usd: number;
	/** 0…1. Absent when DefiLlama does not say; such a price is trusted. */
	confidence?: number;
}

export type PricingRules = Pick<Config, 'minValueUsd' | 'stablecoinsAsCash' | 'pricing'>;

export interface ValuedSnapshot {
	holdings: HoldingsSnapshot;
	/** USD cash and priced positions; other currencies are not converted. */
	totalUsd: number;
	dust: { symbol: string; quantity: Dec; usd: number }[];
	/** Symbols kept without a price. */
	unpriced: string[];
}

export interface Valuation {
	/** In the order given. */
	snapshots: ValuedSnapshot[];
	/** Symbol → USD: the first price found for it. Dust sets no price. */
	prices: Map<string, number>;
	/**
	 * Symbol → USD: every price found for it, dust included. Without the 1 that a stablecoin is taken
	 * for and without zeros: neither says what the coin trades at.
	 */
	allPrices: Map<string, number[]>;
}

/** What each account holds once stablecoins, dust and prices are settled. The snapshots passed in are not changed. */
export async function valueHoldings(
	snapshots: HoldingsSnapshot[],
	source: PriceSource,
	rules: PricingRules,
): Promise<Valuation> {
	const positions = snapshots.flatMap((s) => s.positions);
	const found = await priceAll(positions, source, rules.pricing.exchanges);
	const prices = new Map<string, number>(); // normalized symbol → usd
	const valued = snapshots.map((s): ValuedSnapshot => {
		const account = normalize(s, found, prices, rules);
		// Counted now, with the prices known by this account.
		return { ...account, totalUsd: valueUsd(account.holdings, prices) };
	});
	return { snapshots: valued, prices, allPrices: bySymbol(found) };
}

function bySymbol(found: Map<Position, number>): Map<string, number[]> {
	const out = new Map<string, number[]>();
	for (const [p, usd] of found) {
		const symbol = p.symbol.toUpperCase();
		if (usd <= 0 || isUsdStable(symbol)) continue;
		out.set(symbol, [...(out.get(symbol) ?? []), usd]);
	}
	return out;
}

/** Known by its contract, not by its symbol. */
const isToken = (p: Position) => p.priceRef !== undefined && !p.priceRef.startsWith('coingecko:');

/**
 * The quote mode a position's asset is created with. A token nobody prices by its contract starts as
 * MANUAL: the market would quote it as whatever coin trades under its symbol.
 */
export function startMode(
	p: Position,
	prices: Map<string, number>,
	rules: PricingRules,
): QuoteMode {
	return isToken(p) && !prices.has(p.symbol) ? 'MANUAL' : newAssetMode(p.symbol, rules);
}

export function newAssetMode(symbol: string, rules: PricingRules): QuoteMode {
	return isListedManual(symbol, rules) ? 'MANUAL' : 'MARKET';
}

/** MARKET assets the config wants priced by wf-sync, whatever their quotes. */
export function listedForManual(
	assets: Record<string, AssetState>,
	rules: PricingRules,
): [symbol: string, asset: AssetState][] {
	return Object.entries(assets).filter(
		([symbol, a]) => a.mode === 'MARKET' && isListedManual(symbol, rules),
	);
}

/**
 * Assets Wealthfolio keeps in another quote mode than the state says, each with the mode Wealthfolio
 * has. An asset is found by its id; one that is not in the list is left out.
 */
export function changedModes(
	assets: Record<string, AssetState>,
	stored: StoredAsset[],
): { symbol: string; asset: AssetState; mode: QuoteMode }[] {
	const modes = new Map(stored.map((a) => [a.id, a.mode]));
	return Object.entries(assets).flatMap(([symbol, asset]) => {
		const mode = modes.get(asset.id);
		return mode && mode !== asset.mode ? [{ symbol, asset, mode }] : [];
	});
}

/** MARKET assets that have waited long enough for a missing quote to mean something. */
export function awaitingReview(
	assets: Record<string, AssetState>,
	rules: PricingRules,
	now: Date,
): [symbol: string, asset: AssetState][] {
	return Object.entries(assets).filter(
		([symbol, a]) =>
			a.mode === 'MARKET' &&
			!isListedManual(symbol, rules) &&
			now.getTime() - (a.createdAt ?? 0) > FIRST_QUOTE_WAIT_MS,
	);
}

function isListedManual(symbol: string, rules: PricingRules): boolean {
	return rules.pricing.manualSymbols.includes(symbol);
}

export type QuoteFinding =
	| { kind: 'never-quoted'; symbol: string; asset: AssetState }
	/** `usd` is the price of the coin itself. */
	| { kind: 'another-coin'; symbol: string; asset: AssetState; quoted: number; usd: number }
	| { kind: 'stale'; symbol: string; last: Date };

export function reviewQuotes(
	due: [symbol: string, asset: AssetState][],
	lastQuotes: Map<string, LastQuote>,
	allPrices: Map<string, number[]>,
	now: Date,
): QuoteFinding[] {
	return due.flatMap(([symbol, asset]): QuoteFinding[] => {
		const last = lastQuotes.get(asset.id);
		if (!last) return [{ kind: 'never-quoted', symbol, asset }];
		// An unreadable time is NaN: never stale.
		if (now.getTime() - last.at.getTime() > STALE_QUOTE_MS)
			return [{ kind: 'stale', symbol, last: last.at }];
		// An unreadable quote is NaN: never far. One price near the quote is enough: the coin itself is
		// held too.
		const own = allPrices.get(symbol) ?? [];
		const [usd] = own;
		return usd !== undefined && own.every((price) => isFar(last.usd, price))
			? [{ kind: 'another-coin', symbol, asset, quoted: last.usd, usd }]
			: [];
	});
}

const isFar = (quoted: number, usd: number) =>
	quoted > usd * ANOTHER_COIN_FACTOR || quoted * ANOTHER_COIN_FACTOR < usd;

/** The quotes wf-sync writes itself. */
export function manualQuotes(
	prices: Map<string, number>,
	assets: Record<string, AssetState>,
): { symbol: string; assetId: string; usd: number }[] {
	return [...prices].flatMap(([symbol, usd]) => {
		const asset = assets[symbol];
		return asset?.mode === 'MANUAL' ? [{ symbol, assetId: asset.id, usd }] : [];
	});
}

/** The price of each position that has one. Each exchange is asked at most once, and only when its turn comes. */
async function priceAll(
	positions: Position[],
	source: PriceSource,
	exchanges: string[],
): Promise<Map<Position, number>> {
	const out = new Map<Position, number>();
	const refs = [
		...new Set(positions.map((p) => p.priceRef).filter((r): r is string => Boolean(r))),
	];
	const coins = refs.length ? await source.coins(refs) : new Map<string, CoinPrice>();
	const asked = new Map<string, Promise<Map<string, number>>>();
	const tickers = (id: string) => {
		let pairs = asked.get(id);
		if (!pairs) asked.set(id, (pairs = source.tickers(id)));
		return pairs;
	};

	const fromExchanges = async (symbol: string, preferred?: string) => {
		const order = [...new Set([preferred, ...exchanges].filter((x): x is string => Boolean(x)))];
		for (const id of order) {
			const pairs = await tickers(id);
			for (const quote of ['USDT', 'USD', 'USDC']) {
				const usd = pairs.get(`${symbol}/${quote}`);
				if (usd !== undefined) return usd;
			}
		}
		return undefined;
	};

	for (const p of positions) {
		if (isUsdStable(p.symbol)) {
			out.set(p, 1);
			continue;
		}
		if (p.priceUsd) {
			out.set(p, p.priceUsd);
			continue;
		}
		const coin = p.priceRef ? coins.get(p.priceRef) : undefined;
		if (coin && (coin.confidence ?? 1) >= 0.9) {
			out.set(p, coin.usd);
			continue;
		}
		if (isToken(p)) continue;
		const usd = await fromExchanges(p.symbol, p.priceExchange);
		if (usd !== undefined) out.set(p, usd);
	}
	return out;
}

/** Stablecoins → USD cash (optional), drop dust. Adds the prices of the positions kept to `prices`. */
function normalize(
	src: HoldingsSnapshot,
	found: Map<Position, number>,
	prices: Map<string, number>,
	rules: PricingRules,
): Omit<ValuedSnapshot, 'totalUsd'> {
	const holdings = new HoldingsSnapshot();
	const dust: ValuedSnapshot['dust'] = [];
	const unpriced: string[] = [];
	for (const [ccy, amt] of Object.entries(src.cash)) if (!isZero(amt)) holdings.addCash(ccy, amt);

	for (const p of src.positions) {
		const usd = found.get(p);
		const symbol = p.symbol.toUpperCase();
		if (rules.stablecoinsAsCash && isUsdStable(symbol)) {
			holdings.addCash('USD', p.quantity);
			continue;
		}
		const value = usd !== undefined ? toNumber(p.quantity) * usd : undefined;
		if (value !== undefined && value < rules.minValueUsd) {
			dust.push({ symbol, quantity: p.quantity, usd: value });
			continue;
		}
		if (usd === undefined) {
			unpriced.push(symbol);
		} else if (!prices.has(symbol)) {
			prices.set(symbol, usd);
		}
		// Written as the arithmetic writes it: Wealthfolio refuses a number and a padded string.
		holdings.addPosition({ ...p, symbol, quantity: fromFixed(toFixed(p.quantity)) });
	}
	return { holdings, dust, unpriced };
}

/** USD value of a snapshot: USD cash + priced positions (other fiat isn't converted). */
function valueUsd(snap: HoldingsSnapshot, prices: Map<string, number>): number {
	let total = toNumber(snap.cash.USD ?? '0');
	for (const p of snap.positions) total += toNumber(p.quantity) * (prices.get(p.symbol) ?? 0);
	return total;
}
