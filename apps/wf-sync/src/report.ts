/**
 * Spending of one top-level category, per subcategory and month, for finding what to cut.
 *
 * Wealthfolio's own reports have no monthly view of a subcategory and convert at one rate, so
 * this reads the amount the bank charged: a dollar bill stays in dollars.
 */

import { abs, add, type Dec, toNumber } from './decimal.ts';
import type { Charge, Wealthfolio } from './wealthfolio.ts';

const MONTHS_BACK = 11;

interface Row {
	name: string;
	currency: string;
	byMonth: Map<string, Dec>;
	total: Dec;
}

export async function spendingReport(
	wf: Pick<Wealthfolio, 'categories' | 'charges'>,
	category: string,
	now = new Date(),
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

	const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - MONTHS_BACK, 1));
	const charges = await wf.charges(
		family.map((c) => c.id),
		since,
	);
	const rows = new Map<string, Row>();
	for (const charge of charges) addCharge(rows, names, top.name, charge);
	if (!rows.size) return `${top.name}: no charges in ${MONTHS_BACK + 1} months`;
	return format(top.name, [...rows.values()], now);
}

function addCharge(
	rows: Map<string, Row>,
	names: Map<string, string>,
	fallback: string,
	charge: Charge,
): void {
	const name = names.get(charge.categoryId ?? '') ?? fallback;
	// A foreign charge stays in the vendor's currency. In the card's own currency what left the
	// card can differ from the bank's operation amount, and only the former matches the statement.
	const { charged, original } = charge;
	const foreign = original?.currency === charged.currency ? undefined : original;
	const amount = abs(foreign?.amount ?? charged.amount);
	const currency = foreign?.currency ?? charged.currency;
	const month = charge.date.slice(0, 7);

	const key = `${currency} ${name}`;
	const row: Row = rows.get(key) ?? {
		name,
		currency,
		byMonth: new Map<string, Dec>(),
		total: '0',
	};
	row.byMonth.set(month, add(row.byMonth.get(month) ?? '0', amount));
	row.total = add(row.total, amount);
	rows.set(key, row);
}

function format(title: string, rows: Row[], now: Date): string {
	const seen = rows.flatMap((r) => [...r.byMonth.keys()]);
	const months = monthsFrom(seen.sort()[0]!, now);
	const cells = (byMonth: Map<string, Dec>, total: Dec) => [
		...months.map((m) => (byMonth.has(m) ? money(byMonth.get(m)!) : '-')),
		money(total),
	];

	const table: string[][] = [['', '', ...months, 'Total']];
	for (const currency of [...new Set(rows.map((r) => r.currency))].sort()) {
		const group = rows
			.filter((r) => r.currency === currency)
			.sort((a, b) => toNumber(b.total) - toNumber(a.total));
		for (const r of group) table.push([r.name, currency, ...cells(r.byMonth, r.total)]);

		const byMonth = new Map<string, Dec>();
		let total: Dec = '0';
		for (const r of group) {
			for (const [m, v] of r.byMonth) byMonth.set(m, add(byMonth.get(m) ?? '0', v));
			total = add(total, r.total);
		}
		table.push(['Total', currency, ...cells(byMonth, total)]);
	}

	const widths = table[0]!.map((_, i) => Math.max(...table.map((row) => row[i]!.length)));
	const render = (row: string[]) =>
		row.map((c, i) => (i < 2 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ');
	return [`${title}, by the month charged, in the currency charged`, ...table.map(render)].join(
		'\n',
	);
}

const money = (v: Dec) => toNumber(v).toFixed(2);

function monthsFrom(first: string, now: Date): string[] {
	const months: string[] = [];
	const last = now.toISOString().slice(0, 7);
	const [year, month] = first.split('-').map(Number) as [number, number];
	for (let i = 0; ; i++) {
		const m = new Date(Date.UTC(year, month - 1 + i, 1)).toISOString().slice(0, 7);
		months.push(m);
		if (m >= last) return months;
	}
}
