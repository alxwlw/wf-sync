/** Whose charge an operation is, and the charges of one vendor month by month. */

import { add, chargeOf, countedAmount, type Dec } from '@alxwlw/wf-sync/spending';
import type { CashActivity } from '@wealthfolio/addon-sdk';

import type { Family } from './source.ts';

export interface VendorCharge {
	/** The key of the vendor: a payee and a text never share one. */
	vendor: string;
	/** The name to show; one for all the charges of a vendor. */
	label: string;
	/** The name of the subcategory, or of the top category. */
	row: string;
	/** The whole `activityDate`: it tells which charge of one day came first. */
	at: string;
	date: string;
	month: string;
	amount: Dec;
	currency: string;
}

export interface VendorLine {
	vendor: string;
	label: string;
	row: string;
	currency: string;
	months: Map<string, { amount: Dec; payments: number }>;
}

// wf-sync writes a note as `<merchant text>[ — <comment>] [mcc NNNN]`; a code has up to four digits.
const MCC_TAG = /\[mcc \d+\]\s*$/;
const COMMENT = ' — ';

function merchantText({ importedPayee, notes }: CashActivity): string {
	const raw = importedPayee?.trim() ? importedPayee : (notes ?? '');
	return raw.replace(MCC_TAG, '').split(COMMENT)[0]!.trim();
}

const comparable = (text: string) => text.toLowerCase().replace(/\s+/g, ' ');

const payeeKey = (id: string) => `payee:${id}`;
const textKey = (text: string) => `text:${comparable(text)}`;

export function vendorCharges(operations: readonly CashActivity[], family: Family): VendorCharge[] {
	const payeesOfText = new Map<string, Set<string>>();
	for (const operation of operations) {
		const text = merchantText(operation);
		if (!operation.payee || !text) continue;
		const key = comparable(text);
		payeesOfText.set(key, (payeesOfText.get(key) ?? new Set()).add(operation.payee.id));
	}

	// The spelling of a vendor is the one of the newest operation that names it.
	const spellings = new Map<string, { when: string; label: string }>();
	const spell = (vendor: string, when: string, label: string) => {
		const known = spellings.get(vendor);
		if (!known || when > known.when || (when === known.when && label > known.label)) {
			spellings.set(vendor, { when, label });
		}
	};

	const read = operations.map((operation) => {
		const charge = chargeOf(operation);
		const row = family.names.get(charge.categoryId ?? '') ?? family.name;
		const text = merchantText(operation);
		const payees = payeesOfText.get(comparable(text));
		let vendor: string;
		if (operation.payee) {
			vendor = payeeKey(operation.payee.id);
			spell(vendor, operation.activityDate, operation.payee.name);
		} else if (payees?.size === 1) {
			vendor = payeeKey([...payees][0]!);
		} else {
			// A charge without a text goes by the name of its row.
			vendor = textKey(text || row);
			spell(vendor, operation.activityDate, text || row);
		}
		return { vendor, row, at: operation.activityDate, date: charge.date, ...countedAmount(charge) };
	});

	return read.map((charge) => ({
		...charge,
		label: spellings.get(charge.vendor)!.label,
		month: charge.date.slice(0, 7),
	}));
}

/** One line per row, vendor and currency. */
export function vendorLines(charges: readonly VendorCharge[]): VendorLine[] {
	const lines = new Map<string, VendorLine>();
	for (const { vendor, label, row, currency, month, amount } of charges) {
		const key = JSON.stringify([row, vendor, currency]);
		const line: VendorLine = lines.get(key) ?? {
			vendor,
			label,
			row,
			currency,
			months: new Map(),
		};
		const sum = line.months.get(month) ?? { amount: '0', payments: 0 };
		line.months.set(month, { amount: add(sum.amount, amount), payments: sum.payments + 1 });
		lines.set(key, line);
	}
	return [...lines.values()];
}
