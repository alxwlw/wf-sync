/** Everything the page shows, from the operations of one category. The page does no arithmetic. */

import {
	add,
	type Dec,
	monthsBefore,
	monthsBetween,
	type SpendingRow,
	spendingRows,
	toNumber,
	totalRow,
} from '@alxwlw/wf-sync/spending';
import type { CashActivity } from '@wealthfolio/addon-sdk';

import { type Hint, hintsFor, levelAt, spikeAt } from './hints.ts';
import type { Family } from './source.ts';
import { vendorCharges, type VendorLine, vendorLines } from './vendors.ts';

export const LOADED_MONTHS = 14;
export const SHOWN_MONTHS = 12;

export interface Cell {
	month: string;
	/** Missing when the month has no charges. */
	amount?: Dec;
	spike: boolean;
	/** The level the month is compared with; only a line of one vendor has it. */
	usual?: number;
}

export interface Line {
	key: string;
	label: string;
	cells: Cell[];
	total: Dec;
	/** Per finished month since the first charge of the line; missing without a finished month. */
	average?: number;
}

export interface TableLine extends Line {
	/** Empty when the row has one vendor. */
	vendors: Line[];
}

export interface CurrencyGroup {
	currency: string;
	lines: TableLine[];
	total: Line;
}

export interface PageModel {
	months: string[];
	currentMonth: string;
	groups: CurrencyGroup[];
	hints: Hint[];
	mainCurrency?: string;
}

/** The first moment of the loaded months, the current one included. */
export const loadSince = (now: Date): Date => monthsBefore(now, LOADED_MONTHS - 1);

const monthOf = (date: Date) => date.toISOString().slice(0, 7);

/** What a month of a line tells besides its amount. */
type Mark = (month: string) => Pick<Cell, 'spike' | 'usual'>;

const unmarked: Mark = () => ({ spike: false });

const vendorMark =
	(vendor: VendorLine): Mark =>
	(month) => ({
		spike: spikeAt(vendor, month) !== undefined,
		usual: levelAt(vendor, month)?.amount,
	});

/** A vendor of a row and what it has in the shown months. */
interface RowVendor {
	line: VendorLine;
	byMonth: Map<string, Dec>;
	total: Dec;
}

/** The vendors with an amount in the row since `since`, the larger total first. */
function vendorsOf(row: SpendingRow, lines: readonly VendorLine[], since: string): RowVendor[] {
	return lines
		.filter((line) => line.row === row.name && line.currency === row.currency)
		.flatMap((line) => {
			const shown = [...line.months].filter(([month]) => month >= since);
			if (!shown.length) return [];
			const byMonth = new Map(shown.map(([month, sum]) => [month, sum.amount]));
			return [{ line, byMonth, total: [...byMonth.values()].reduce((a, b) => add(a, b), '0') }];
		})
		.sort(
			(a, b) =>
				toNumber(b.total) - toNumber(a.total) ||
				a.line.label.localeCompare(b.line.label) ||
				a.line.vendor.localeCompare(b.line.vendor),
		);
}

export function pageModel(
	operations: readonly CashActivity[],
	family: Family,
	now: Date,
): PageModel {
	const currentMonth = monthOf(now);
	const since = monthOf(monthsBefore(now, SHOWN_MONTHS - 1));
	const charges = vendorCharges(operations, family);
	const shown = charges.filter((charge) => charge.month >= since);
	// The rows and the columns are the ones of `wf-sync report`.
	const rows = spendingRows(shown.map((charge) => ({ ...charge, name: charge.row })));
	const first = shown.map((charge) => charge.month).sort()[0];
	const months = first ? monthsBetween(first, currentMonth) : [];

	const lineOf = (
		key: string,
		label: string,
		{ byMonth, total }: Pick<SpendingRow, 'byMonth' | 'total'>,
		mark: Mark,
	): Line => {
		const start = [...byMonth.keys()].sort()[0]!;
		const finished = months.filter((month) => month >= start && month < currentMonth);
		const sum = finished.reduce((a, month) => add(a, byMonth.get(month) ?? '0'), '0');
		return {
			key,
			label,
			cells: months.map((month) => ({ month, amount: byMonth.get(month), ...mark(month) })),
			total,
			average: finished.length ? toNumber(sum) / finished.length : undefined,
		};
	};

	const lines = vendorLines(charges);
	const tableLine = (row: SpendingRow): TableLine => {
		const key = `${row.currency} ${row.name}`;
		const vendors = vendorsOf(row, lines, since);
		if (vendors.length === 1) {
			return { ...lineOf(key, row.name, row, vendorMark(vendors[0]!.line)), vendors: [] };
		}
		const anySpike: Mark = (month) => ({
			spike: vendors.some(({ line }) => spikeAt(line, month) !== undefined),
		});
		return {
			...lineOf(key, row.name, row, anySpike),
			vendors: vendors.map((vendor) =>
				lineOf(`${key} ${vendor.line.vendor}`, vendor.line.label, vendor, vendorMark(vendor.line)),
			),
		};
	};

	const groups = [...new Set(rows.map((row) => row.currency))].map((currency): CurrencyGroup => {
		const group = rows.filter((row) => row.currency === currency);
		return {
			currency,
			lines: group.map(tableLine),
			// The key of a row holds a space, so a subcategory named "Total" does not take this one.
			total: lineOf(currency, 'Total', totalRow('Total', group), unmarked),
		};
	});

	const payments = (currency: string) =>
		shown.filter((charge) => charge.currency === currency).length;
	// The groups go by alphabet, and the sort is stable: it decides between equal counts.
	const mainCurrency = groups
		.map((group) => group.currency)
		.sort((a, b) => payments(b) - payments(a))[0];

	return { months, currentMonth, groups, hints: hintsFor(charges, currentMonth), mainCurrency };
}
