/** Charges as a table of names and months, one currency per row. No I/O, no clock of its own. */

import { abs, add, type Dec, toNumber } from './decimal.ts';
import type { Money } from './models.ts';
import type { Charge } from './wealthfolio.ts';

export interface SpendingRow {
	name: string;
	currency: string;
	/** Keyed by YYYY-MM; a month without charges has no key. */
	byMonth: Map<string, Dec>;
	total: Dec;
}

export interface CountedCharge {
	/** The row the charge goes to: the caller decides. */
	name: string;
	/** YYYY-MM. */
	month: string;
	amount: Dec;
	currency: string;
}

/** The amount a table counts a charge as, without a sign. */
export function countedAmount(charge: Charge): Money {
	// A foreign charge stays in the vendor's currency. In the card's own currency what left the
	// card can differ from the bank's operation amount, and only the former matches the statement.
	const { charged, original } = charge;
	const foreign = original?.currency === charged.currency ? undefined : original;
	return {
		amount: abs(foreign?.amount ?? charged.amount),
		currency: foreign?.currency ?? charged.currency,
	};
}

/** A row per currency and name: currencies by alphabet, inside one the larger total first. */
export function spendingRows(charges: readonly CountedCharge[]): SpendingRow[] {
	const rows = new Map<string, SpendingRow>();
	for (const { name, month, amount, currency } of charges) {
		const key = `${currency} ${name}`;
		const row: SpendingRow = rows.get(key) ?? {
			name,
			currency,
			byMonth: new Map<string, Dec>(),
			total: '0',
		};
		row.byMonth.set(month, add(row.byMonth.get(month) ?? '0', amount));
		row.total = add(row.total, amount);
		rows.set(key, row);
	}
	return [...rows.values()].sort((a, b) => {
		if (a.currency !== b.currency) return a.currency < b.currency ? -1 : 1;
		return toNumber(b.total) - toNumber(a.total);
	});
}

/** The sum of the rows of one currency; there is at least one. */
export function totalRow(name: string, rows: readonly SpendingRow[]): SpendingRow {
	const byMonth = new Map<string, Dec>();
	let total: Dec = '0';
	for (const r of rows) {
		for (const [m, v] of r.byMonth) byMonth.set(m, add(byMonth.get(m) ?? '0', v));
		total = add(total, r.total);
	}
	return { name, currency: rows[0]!.currency, byMonth, total };
}

/** Every YYYY-MM from `first` to `last`; `first` alone when `last` is not after it. */
export function monthsBetween(first: string, last: string): string[] {
	const months: string[] = [];
	const [year, month] = first.split('-').map(Number) as [number, number];
	for (let i = 0; ; i++) {
		const m = new Date(Date.UTC(year, month - 1 + i, 1)).toISOString().slice(0, 7);
		months.push(m);
		if (m >= last) return months;
	}
}

/** The first day, in UTC, of the month `count` months before the month of `now`. */
export function monthsBefore(now: Date, count: number): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - count, 1));
}
