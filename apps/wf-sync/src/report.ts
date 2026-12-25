/**
 * Spending of one top-level category, per subcategory and month, for finding what to cut.
 *
 * Wealthfolio's own reports have no monthly view of a subcategory and convert at one rate, so
 * this reads the amount the bank charged: a dollar bill stays in dollars.
 */

import { type Dec, toNumber } from './decimal.ts';
import {
	countedAmount,
	monthsBefore,
	monthsBetween,
	type SpendingRow,
	spendingRows,
	totalRow,
} from './spending-table.ts';
import type { Wealthfolio } from './wealthfolio.ts';

const MONTHS_BACK = 11;

export async function spendingReport(
	wf: Pick<Wealthfolio, 'categories' | 'charges'>,
	category: string,
	now: Date,
): Promise<string> {
	const categories = await wf.categories();
	const tops = categories.filter((c) => !c.parentId);
	const top = tops.find((c) => c.name.toLowerCase() === category.toLowerCase());
	if (!top) {
		const names = tops.map((c) => c.name).join(', ');
		throw new Error(`No top-level category "${category}". There are: ${names}`);
	}
	const family = categories.filter((c) => c.id === top.id || c.parentId === top.id);
	const names = new Map(family.map((c) => [c.id, c.name]));

	const since = monthsBefore(now, MONTHS_BACK);
	const charges = await wf.charges(
		family.map((c) => c.id),
		since,
	);
	const rows = spendingRows(
		charges.map((charge) => ({
			name: names.get(charge.categoryId ?? '') ?? top.name,
			month: charge.date.slice(0, 7),
			...countedAmount(charge),
		})),
	);
	if (!rows.length) return `${top.name}: no charges in ${MONTHS_BACK + 1} months`;
	return format(top.name, rows, now);
}

function format(title: string, rows: SpendingRow[], now: Date): string {
	const seen = rows.flatMap((r) => [...r.byMonth.keys()]);
	const months = monthsBetween(seen.sort()[0]!, now.toISOString().slice(0, 7));
	const cells = (byMonth: Map<string, Dec>, total: Dec) => [
		...months.map((m) => (byMonth.has(m) ? money(byMonth.get(m)!) : '-')),
		money(total),
	];

	const table: string[][] = [['', '', ...months, 'Total']];
	for (const currency of new Set(rows.map((r) => r.currency))) {
		const group = rows.filter((r) => r.currency === currency);
		for (const r of group) table.push([r.name, currency, ...cells(r.byMonth, r.total)]);
		const sum = totalRow('Total', group);
		table.push([sum.name, currency, ...cells(sum.byMonth, sum.total)]);
	}

	const widths = table[0]!.map((_, i) => Math.max(...table.map((row) => row[i]!.length)));
	const render = (row: string[]) =>
		row.map((c, i) => (i < 2 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ');
	return [`${title}, by the month charged, in the currency charged`, ...table.map(render)].join(
		'\n',
	);
}

const money = (v: Dec) => toNumber(v).toFixed(2);
