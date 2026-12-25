import { describe, expect, test } from 'bun:test';

import {
	type Book,
	type Entry,
	type HeldEntry,
	restore,
	type Source,
	settle,
} from '../src/book.ts';
import type { CashTransaction } from '../src/models.ts';

const NOW = new Date('2026-10-10T12:00:00Z');
const SEC = NOW.getTime() / 1000;
const DAY = 86_400;

const at = (time: string) => new Date(`2026-10-01T${time}Z`);
const op = (id: string, time: string, amount: string, balanceAfter?: string): CashTransaction => ({
	id,
	time: at(time),
	amount,
	currency: 'UAH',
	...(balanceAfter === undefined ? {} : { balanceAfter }),
});
const booked = (balance: string, ids: Record<string, number> = {}): Book => ({
	balance,
	ids,
	nextAdjustment: 1,
});
/** An operation reads as its id, a record wf-sync made up as itself. */
const read = (entries: Entry[]) =>
	entries.map((e) => (e.kind === 'operation' ? e.operation.id : e));
const pass = (book: Book | undefined, source: Source) => {
	const result = settle(book, source, NOW);
	return { ...result, records: read(result.entries) };
};

describe('settle', () => {
	test('opening balance from the earliest operation', () => {
		const { book, records } = pass(undefined, {
			transactions: [op('b', '11:00:00', '-100', '800'), op('a', '10:00:00', '-100', '900')],
		});
		expect(records).toEqual([
			{ kind: 'opening', id: 'opening', time: at('09:59:59'), amount: '1000' },
			'a',
			'b',
		]);
		expect(book.balance).toBe('800');
		expect(book.nextAdjustment).toBe(1);
	});

	test('opening balance from the current balance', () => {
		const { book, records } = pass(undefined, {
			transactions: [op('a', '10:00:00', '-100'), op('b', '11:00:00', '30')],
			currentBalance: '500',
		});
		expect(records).toEqual([
			{ kind: 'opening', id: 'opening', time: at('09:59:59'), amount: '570' },
			'a',
			'b',
		]);
		expect(book.balance).toBe('500');
	});

	test('a negative opening balance', () => {
		const { book, records } = pass(undefined, {
			transactions: [op('a', '10:00:00', '100', '-400')],
		});
		expect(records).toEqual([
			{ kind: 'opening', id: 'opening', time: at('09:59:59'), amount: '-500' },
			'a',
		]);
		expect(book.balance).toBe('-400');
	});

	test('a zero opening balance leaves no record', () => {
		const { book, records } = pass(undefined, {
			transactions: [op('a', '10:00:00', '100', '100')],
		});
		expect(records).toEqual(['a']);
		expect(book.balance).toBe('100');
	});

	test('no operations: the opening balance is dated now', () => {
		const { book, records } = pass(undefined, { transactions: [], currentBalance: '70' });
		expect(records).toEqual([{ kind: 'opening', id: 'opening', time: NOW, amount: '70' }]);
		expect(book.balance).toBe('70');
	});

	test('nothing known about the balance', () => {
		for (const source of [{ transactions: [] }, {}]) {
			const { book, records } = pass(undefined, source);
			expect(records).toEqual([]);
			expect(book.balance).toBe('0');
		}
	});

	test('a known operation is not booked again', () => {
		const before = { ...booked('900', { a: SEC }), nextAdjustment: 7 };
		const { book, records } = pass(before, {
			transactions: [op('a', '10:00:00', '-100', '900'), op('b', '11:00:00', '-300', '600')],
		});
		expect(records).toEqual(['b']);
		expect(book.balance).toBe('600');
		expect(book.nextAdjustment).toBe(7);
	});

	test('an id that every object has a property for is booked once', () => {
		const source = { transactions: [op('constructor', '10:00:00', '-100')] };

		const first = pass(booked('1000'), source);
		expect(first.records).toEqual(['constructor']);
		expect(first.book.balance).toBe('900');

		const again = pass(first.book, source);
		expect(again.records).toEqual([]);
		expect(again.book.balance).toBe('900');
	});

	test('less money than booked', () => {
		const { book, records } = pass(booked('1000', { a: SEC }), {
			transactions: [op('e', '14:00:00', '0.00', '950')],
		});
		expect(records).toEqual(['e', { kind: 'adjustment', id: 'adj-1', time: NOW, amount: '-50' }]);
		expect(book.balance).toBe('950');
	});

	test('more money than booked', () => {
		const { book, records } = pass(booked('1000', { a: SEC }), {
			transactions: [op('e', '14:00:00', '0.00', '1050')],
		});
		expect(records).toEqual(['e', { kind: 'adjustment', id: 'adj-1', time: NOW, amount: '50' }]);
		expect(book.balance).toBe('1050');
	});

	test('an empty window is checked against the current balance', () => {
		const { book, records } = pass(booked('100'), { transactions: [], currentBalance: '50' });
		expect(records).toEqual([{ kind: 'adjustment', id: 'adj-1', time: NOW, amount: '-50' }]);
		expect(book.balance).toBe('50');
	});

	test('half a cent is not a difference', () => {
		const under = pass(booked('100'), {
			transactions: [op('e', '14:00:00', '0', '100.005')],
		});
		expect(under.records).toEqual(['e']);
		expect(under.book.balance).toBe('100');

		const over = pass(booked('100'), {
			transactions: [op('e', '14:00:00', '0', '100.006')],
		});
		expect(over.records).toEqual([
			'e',
			{ kind: 'adjustment', id: 'adj-1', time: NOW, amount: '0.006' },
		]);
		expect(over.book.balance).toBe('100.006');
	});

	test('operations of one second keep the order of the source', () => {
		const { book, records } = pass(booked('1000'), {
			transactions: [
				op('c', '12:00:00', '-10', '940'),
				op('a', '11:00:00', '-20', '980'),
				op('b', '11:00:00', '-30', '950'),
			],
		});
		expect(records).toEqual(['a', 'b', 'c']);
		expect(book.balance).toBe('940');
	});

	test('an id is stamped every time the source returns the operation', () => {
		const { book, records } = pass(booked('900', { a: SEC - 100 * DAY }), {
			transactions: [op('a', '10:00:00', '-100', '900')],
		});
		expect(book.ids).toEqual({ a: SEC });
		expect(records).toEqual([]);
		expect(book.balance).toBe('900');
	});

	test('an operation past the term is booked once, however often the source returns it', () => {
		const old = { ...op('a', '10:00:00', '-100', '900'), time: new Date('2026-03-01T10:00:00Z') };
		const source = { transactions: [old, op('b', '11:00:00', '-50', '850')] };

		const first = pass(undefined, source);
		expect(first.records).toEqual([
			{ kind: 'opening', id: 'opening', time: new Date('2026-03-01T09:59:59Z'), amount: '1000' },
			'a',
			'b',
		]);
		expect(first.book.ids).toEqual({ a: SEC, b: SEC });

		const again = settle(first.book, source, new Date(NOW.getTime() + DAY * 1000));
		expect(again.entries).toEqual([]);
		expect(again.book.ids).toEqual({ a: SEC + DAY, b: SEC + DAY });
		expect(again.book.balance).toBe('850');
	});

	test('an id is kept for 120 days after the last return', () => {
		const empty = { transactions: [] };
		const kept = pass(booked('10', { gone: SEC - 120 * DAY }), empty);
		expect(kept.book.ids).toEqual({ gone: SEC - 120 * DAY });
		expect(kept.records).toEqual([]);
		expect(kept.book.balance).toBe('10');

		const dropped = pass(booked('10', { gone: SEC - 120 * DAY - 1 }), empty);
		expect(dropped.book.ids).toEqual({});
		expect(dropped.records).toEqual([]);
		expect(dropped.book.balance).toBe('10');
	});

	test('the book passed in is not changed', () => {
		const book = booked('1000', { gone: SEC - 200 * DAY, a: SEC - DAY });
		const transactions = [op('b', '11:00:00', '-30', '950'), op('a', '10:00:00', '-20', '980')];
		const before = structuredClone({ book, transactions });
		const result = settle(book, { transactions }, NOW);
		expect(result.book.balance).toBe('950');
		expect({ book, transactions }).toEqual(before);
	});

	test('every adjustment gets its own number', () => {
		let book = booked('100');
		const ids: string[] = [];
		for (const currentBalance of ['50', '100', '50']) {
			const result = settle(book, { transactions: [], currentBalance }, NOW);
			for (const e of result.entries) if (e.kind !== 'operation') ids.push(e.id);
			book = result.book;
		}
		expect(ids).toEqual(['adj-1', 'adj-2', 'adj-3']);
		expect(book.nextAdjustment).toBe(4);
	});

	test('the book of a settled pass has no unconfirmed write', () => {
		const book: Book = { ...booked('100'), unconfirmed: true };
		const before = structuredClone(book);
		const result = settle(book, { transactions: [], currentBalance: '50' }, NOW);
		expect(result.book).toStrictEqual({ balance: '50', ids: {}, nextAdjustment: 2 });
		expect(book).toStrictEqual(before);
	});

	test('a retry from the same book gets the same number', () => {
		const book = booked('100');
		const first = pass(book, { transactions: [], currentBalance: '50' });
		const retry = pass(book, { transactions: [op('e', '14:00:00', '0', '70')] });
		expect(first.records).toEqual([{ kind: 'adjustment', id: 'adj-1', time: NOW, amount: '-50' }]);
		expect(retry.records).toEqual([
			'e',
			{ kind: 'adjustment', id: 'adj-1', time: NOW, amount: '-30' },
		]);
	});
});

describe('restore', () => {
	const held = (id: string, amount: string): HeldEntry => ({ id, amount });

	test('the balance is what the held records add up to', () => {
		const book = restore(
			booked('1000'),
			[held('opening', '1000'), held('a', '-100'), held('adj-1', '-50')],
			NOW,
		);
		expect(book?.balance).toBe('850');
	});

	test("ids: held ones are stamped now, the book's own keep their stamps", () => {
		const before = booked('1', { x: 1600, both: 1700 });
		const book = restore(before, [held('a', '1'), held('both', '2')], NOW);
		expect(book?.ids).toEqual({ x: 1600, both: SEC, a: SEC });
	});

	test('the next adjustment comes after every held one', () => {
		const next = (book: Book | undefined, ...ids: string[]) =>
			restore(
				book,
				ids.map((id) => held(id, '1')),
				NOW,
			)?.nextAdjustment;
		const third = { ...booked('0'), nextAdjustment: 3 };
		expect(next(third, 'adj-7', 'adj-2')).toBe(8);
		expect(next(third, 'a')).toBe(3);
		// Ids of the previous version and ids that only look alike are not numbers.
		expect(next(undefined, 'adj-op1-950', 'adj-balance-50', 'xadj-9', 'adj-9x')).toBe(1);
		expect(next(undefined, 'a')).toBe(1);
	});

	test('nothing held: the book stays as it was', () => {
		expect(restore(undefined, [], NOW)).toBeUndefined();
		const book = { ...booked('70', { a: 1600 }), nextAdjustment: 4 };
		expect(restore(book, [], NOW)).toEqual({ balance: '70', ids: { a: 1600 }, nextAdjustment: 4 });
	});

	test('an operation deleted by hand is not booked again', () => {
		const book = restore(
			booked('850', { a: SEC, b: SEC }),
			[held('opening', '1000'), held('a', '-100')],
			NOW,
		);
		expect(book?.balance).toBe('900');

		const after = pass(book, {
			transactions: [op('a', '10:00:00', '-100', '900'), op('b', '11:00:00', '-50', '850')],
		});
		expect(after.records).toEqual([{ kind: 'adjustment', id: 'adj-1', time: NOW, amount: '-50' }]);
		expect(after.book.balance).toBe('850');
	});

	test('the book passed in is not changed', () => {
		const book = booked('1000', { x: 1600 });
		const records = [held('a', '-100'), held('adj-5', '7')];
		const before = structuredClone({ book, records });
		expect(restore(book, records, NOW)?.balance).toBe('-93');
		expect({ book, records }).toEqual(before);
	});
});
