/**
 * The book of operations: what wf-sync keeps about the money it has written, and the rules that
 * decide what to write next. Amounts are signed and in the account currency.
 */

import { abs, add, cmp, type Dec, isZero, sub } from './decimal.ts';
import type { AccountData, CashTransaction } from './models.ts';

const DAY_MS = 86_400_000;
/** An operation id is kept this long after the last pass in which the source returned it. */
const KEEP_IDS_DAYS = 120;

/** What wf-sync has written to one Wealthfolio account. */
export interface Book {
	balance: Dec;
	/** Operation id → unix seconds of the last pass in which the source returned it. */
	ids: Record<string, number>;
	/** Number of the next adjustment. It stays the same after a write that stored nothing. */
	nextAdjustment: number;
	/** A write was started and its success never saved: Wealthfolio may hold more than the book. */
	unconfirmed?: true;
}

export type Entry =
	| { kind: 'opening' | 'adjustment'; id: string; time: Date; amount: Dec }
	| { kind: 'operation'; operation: CashTransaction };

export type Source = Pick<AccountData, 'transactions' | 'currentBalance'>;

/** A record wf-sync wrote earlier: its id and the signed amount by which it moves cash now. */
export interface HeldEntry {
	id: string;
	amount: Dec;
}

/** The book as Wealthfolio has it. Without held records it is the book passed in. */
export function restore(book: Book | undefined, held: HeldEntry[], now: Date): Book | undefined {
	if (held.length === 0) return book;
	let balance: Dec = '0';
	// An id that is only in the old book stays: an operation deleted by hand is not created again.
	const ids = { ...book?.ids };
	let nextAdjustment = book?.nextAdjustment ?? 1;
	for (const { id, amount } of held) {
		balance = add(balance, amount);
		ids[id] = Math.floor(now.getTime() / 1000);
		const made = /^adj-(\d+)$/.exec(id);
		if (made) nextAdjustment = Math.max(nextAdjustment, Number(made[1]) + 1);
	}
	return { balance, ids, nextAdjustment };
}

/** What to write, and the book once it is written. The book passed in is not changed. */
export function settle(
	book: Book | undefined,
	source: Source,
	now: Date,
): { book: Book; entries: Entry[] } {
	// A stable sort: within one second the order of the source stays.
	const txns = [...(source.transactions ?? [])].sort((x, y) => x.time.getTime() - y.time.getTime());
	const entries: Entry[] = [];

	// No book means "never imported": back out the balance before the earliest operation.
	let balance: Dec;
	if (book === undefined) {
		const first = txns[0];
		let opening: Dec = '0';
		let time = now;
		if (first?.balanceAfter !== undefined) {
			opening = sub(first.balanceAfter, first.amount);
			time = new Date(first.time.getTime() - 1000);
		} else if (source.currentBalance !== undefined) {
			opening = txns.reduce((s, t) => sub(s, t.amount), source.currentBalance);
			if (first) time = new Date(first.time.getTime() - 1000);
		}
		if (!isZero(opening)) entries.push({ kind: 'opening', id: 'opening', time, amount: opening });
		balance = opening;
	} else {
		balance = book.balance;
	}

	for (const t of txns) {
		if (Object.hasOwn(book?.ids ?? {}, t.id)) continue;
		entries.push({ kind: 'operation', operation: t });
		balance = add(balance, t.amount);
	}

	// Reconcile against the source's own balance figure.
	let nextAdjustment = book?.nextAdjustment ?? 1;
	const last = txns.at(-1);
	const target = last?.balanceAfter ?? (txns.length === 0 ? source.currentBalance : undefined);
	if (target !== undefined) {
		const drift = sub(target, balance);
		if (cmp(abs(drift), '0.005') > 0) {
			// The number moves with the book, which is kept only after a successful write. After a failed
			// one the records are read back first, and the number goes past those Wealthfolio holds.
			entries.push({ kind: 'adjustment', id: `adj-${nextAdjustment}`, time: now, amount: drift });
			nextAdjustment++;
			balance = target;
		}
	}

	// Every returned operation is stamped, not only the new ones: the term runs from the last return.
	const ids = { ...book?.ids };
	for (const t of txns) ids[t.id] = Math.floor(now.getTime() / 1000);
	return {
		book: {
			balance,
			ids: Object.fromEntries(
				Object.entries(ids).filter(([, ts]) => now.getTime() - ts * 1000 <= KEEP_IDS_DAYS * DAY_MS),
			),
			nextAdjustment,
		},
		entries,
	};
}
