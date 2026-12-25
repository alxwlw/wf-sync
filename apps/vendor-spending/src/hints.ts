/** What the page tells about the charges: months above the usual level, and new vendors. */

import { type Dec, monthsBefore, toNumber } from '@alxwlw/wf-sync/spending';

import { type VendorCharge, type VendorLine, vendorLines } from './vendors.ts';

export interface Level {
	amount: number;
	payments: number;
}

export type Hint =
	| {
			kind: 'spike';
			label: string;
			row: string;
			currency: string;
			month: string;
			amount: Dec;
			payments: number;
			usual: Level;
	  }
	| { kind: 'new'; label: string; row: string; currency: string; date: string; amount: Dec };

// The level is taken from this many earlier months with charges, and needs at least that many.
const LEVEL_MONTHS = 6;
const LEVEL_MINIMUM = 3;
// A spike is 1.3 of the usual, compared in hundredths.
const SPIKE_PERCENT = 130;

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const half = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}

/** The usual level of a line before `month`, if it has enough history. */
export function levelAt(line: VendorLine, month: string): Level | undefined {
	const earlier = [...line.months]
		.filter(([m]) => m < month)
		.sort(([a], [b]) => b.localeCompare(a))
		.slice(0, LEVEL_MONTHS)
		.map(([, sum]) => sum);
	if (earlier.length < LEVEL_MINIMUM) return undefined;
	return {
		amount: median(earlier.map((sum) => toNumber(sum.amount))),
		payments: median(earlier.map((sum) => sum.payments)),
	};
}

/** The level `month` is a spike over, if it is one. */
export function spikeAt(line: VendorLine, month: string): Level | undefined {
	const sum = line.months.get(month);
	const level = levelAt(line, month);
	if (!sum || !level || level.amount === 0) return undefined;
	const reached =
		Math.round(toNumber(sum.amount) * 100) >= Math.round(level.amount * SPIKE_PERCENT);
	return reached ? level : undefined;
}

const previousMonth = (month: string) =>
	monthsBefore(new Date(`${month}-01T00:00:00Z`), 1)
		.toISOString()
		.slice(0, 7);

const freshness = (hint: Hint) => (hint.kind === 'spike' ? hint.month : hint.date);

const freshFirst = (a: Hint, b: Hint) =>
	freshness(b).localeCompare(freshness(a)) || a.label.localeCompare(b.label);

function spikes(charges: readonly VendorCharge[], months: string[]): Hint[] {
	return vendorLines(charges).flatMap((line): Hint[] => {
		for (const month of months) {
			const usual = spikeAt(line, month);
			if (!usual) continue;
			const { label, row, currency } = line;
			return [{ kind: 'spike', label, row, currency, month, ...line.months.get(month)!, usual }];
		}
		return [];
	});
}

/** `charges` go from the oldest one: the first of a vendor is its first charge. */
function newVendors(charges: readonly VendorCharge[], months: string[]): Hint[] {
	// After a first import all the history is recent, and everybody would be new.
	const oldest = charges[0];
	if (!oldest || months.includes(oldest.month)) return [];
	const firsts = new Map<string, VendorCharge>();
	for (const charge of charges) {
		if (!firsts.has(charge.vendor)) firsts.set(charge.vendor, charge);
	}
	return [...firsts.values()]
		.filter((first) => months.includes(first.month))
		.map(({ label, row, currency, date, amount }) => ({
			kind: 'new',
			label,
			row,
			currency,
			date,
			amount,
		}));
}

/** Spikes first, then new vendors; the fresh ones first in each. */
export function hintsFor(charges: readonly VendorCharge[], currentMonth: string): Hint[] {
	const recent = [currentMonth, previousMonth(currentMonth)];
	// A total order, so that the hints do not depend on the order the operations came in.
	const tieKey = (c: VendorCharge) => JSON.stringify([c.vendor, c.row, c.currency, c.amount]);
	// Instants: the server writes a fraction of a second only when it is not zero, so both forms meet in
	// one answer, and a collation puts `09:00:00+00:00` after `09:00:00.500+00:00`.
	const ordered = [...charges].sort(
		(a, b) => Date.parse(a.at) - Date.parse(b.at) || tieKey(a).localeCompare(tieKey(b)),
	);
	return [
		...spikes(ordered, recent).sort(freshFirst),
		...newVendors(ordered, recent).sort(freshFirst),
	];
}
