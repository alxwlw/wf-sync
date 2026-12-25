import { describe, expect, test } from 'bun:test';

import type { CashActivity } from '@wealthfolio/addon-sdk';

import { hintsFor, levelAt, spikeAt } from '../src/hints.ts';
import { vendorCharges, vendorLines } from '../src/vendors.ts';
import { infra, on, operation } from './operations.ts';

const NOW = '2026-12';

const paid = (
	vendor: string,
	month: string,
	amount: string,
	more: Partial<CashActivity> & { category?: string; day?: string } = {},
) => {
	const { day = '05', ...fields } = more;
	return operation({
		notes: vendor,
		activityDate: on(`${month}-${day}`),
		amount,
		category: 'software',
		...fields,
	});
};

/** The same amount in each of the months. */
const monthly = (vendor: string, amount: string, ...months: string[]) =>
	months.map((month) => paid(vendor, month, amount));

const hints = (...operations: CashActivity[]) => hintsFor(vendorCharges(operations, infra), NOW);

const lineOf = (...operations: CashActivity[]) => {
	const [line, ...others] = vendorLines(vendorCharges(operations, infra));
	expect(others).toEqual([]);
	return line!;
};

describe('levelAt', () => {
	test('the usual level is the median of the last six months with charges', () => {
		const line = lineOf(
			...['1', '2', '3', '4', '5', '6', '70'].map((amount, i) =>
				paid('Alpha Cloud', `2026-${String(i + 5).padStart(2, '0')}`, amount),
			),
		);
		expect(levelAt(line, NOW)).toEqual({ amount: 4.5, payments: 1 });
	});

	test('the month itself and the later ones are not a part of its level', () => {
		const line = lineOf(
			...monthly('Alpha Cloud', '2', '2026-05', '2026-06', '2026-07'),
			...monthly('Alpha Cloud', '90', '2026-08', '2026-09', '2026-10'),
		);
		expect(levelAt(line, '2026-08')).toEqual({ amount: 2, payments: 1 });
	});

	test('months without charges are skipped, not counted as zero', () => {
		const line = lineOf(...monthly('Alpha Cloud', '8', '2026-03', '2026-06', '2026-09'));
		expect(levelAt(line, NOW)).toEqual({ amount: 8, payments: 1 });
	});

	test('the middle one of an odd number of months is the level', () => {
		const line = lineOf(
			paid('Alpha Cloud', '2026-09', '20'),
			paid('Alpha Cloud', '2026-10', '7'),
			paid('Alpha Cloud', '2026-11', '8'),
		);
		expect(levelAt(line, NOW)).toEqual({ amount: 8, payments: 1 });
	});

	test('two earlier months are not enough', () => {
		const line = lineOf(...monthly('Alpha Cloud', '8', '2026-10', '2026-11', NOW));
		expect(levelAt(line, NOW)).toBeUndefined();
	});

	test('the usual number of payments is a median too', () => {
		const line = lineOf(
			...monthly('Alpha Cloud', '2', '2026-09', '2026-10'),
			...['01', '02', '03', '04'].map((day) => paid('Alpha Cloud', '2026-11', '1', { day })),
		);
		expect(levelAt(line, NOW)).toEqual({ amount: 2, payments: 1 });
	});
});

describe('hintsFor', () => {
	const usual = monthly('Alpha Cloud', '3', '2026-09', '2026-10', '2026-11');

	test('a spike starts at 1.3 of the usual', () => {
		expect(hints(...usual, paid('Alpha Cloud', NOW, '3.90'))).toEqual([
			{
				kind: 'spike',
				label: 'Alpha Cloud',
				row: 'Software',
				currency: 'UAH',
				month: NOW,
				amount: '3.9',
				payments: 1,
				usual: { amount: 3, payments: 1 },
			},
		]);
		expect(hints(...usual, paid('Alpha Cloud', NOW, '3.89'))).toEqual([]);
	});

	test('a usual level of zero gives no spike', () => {
		const free = monthly('Alpha Cloud', '0', '2026-09', '2026-10', '2026-11');
		expect(hints(...free, paid('Alpha Cloud', NOW, '5'))).toEqual([]);
	});

	test('the current month spikes before it is over', () => {
		const told = hints(...usual, paid('Alpha Cloud', NOW, '4', { day: '01' }));
		expect(told).toMatchObject([{ kind: 'spike', month: NOW, amount: '4' }]);
	});

	test('more payments than usual are told apart', () => {
		const told = hints(
			...monthly('Alpha Cloud', '3', '2026-08', '2026-09', '2026-10'),
			paid('Alpha Cloud', '2026-11', '3', { day: '01' }),
			paid('Alpha Cloud', '2026-11', '3', { day: '02' }),
		);
		expect(told).toMatchObject([
			{ month: '2026-11', amount: '6', payments: 2, usual: { amount: 3, payments: 1 } },
		]);
	});

	test('of two spikes in a row the last one is told', () => {
		const told = hints(
			...monthly('Alpha Cloud', '3', '2026-08', '2026-09', '2026-10'),
			paid('Alpha Cloud', '2026-11', '10'),
			paid('Alpha Cloud', NOW, '11'),
		);
		expect(told).toMatchObject([{ month: NOW, amount: '11' }]);
	});

	test('a spike older than the last month is not told', () => {
		const operations = [
			...monthly('Alpha Cloud', '3', '2026-07', '2026-08', '2026-09'),
			paid('Alpha Cloud', '2026-10', '10'),
		];
		expect(hints(...operations)).toEqual([]);
		expect(spikeAt(lineOf(...operations), '2026-10')).toEqual({ amount: 3, payments: 1 });
	});

	const old = monthly('Beta Host', '2', '2026-09', '2026-10');

	test('a vendor first charged this month or the last one is new', () => {
		const told = hints(
			...old,
			paid('Alpha Cloud', '2026-11', '7', { category: 'cloud', day: '20' }),
			paid('Alpha Cloud', NOW, '9'),
			paid('Delta AI', NOW, '4', { currency: 'USD' }),
		);
		expect(told).toEqual([
			{
				kind: 'new',
				label: 'Delta AI',
				row: 'Software',
				currency: 'USD',
				date: '2026-12-05',
				amount: '4',
			},
			{
				kind: 'new',
				label: 'Alpha Cloud',
				row: 'Alpha Cloud',
				currency: 'UAH',
				date: '2026-11-20',
				amount: '7',
			},
		]);
	});

	test('a vendor charged fourteen months ago is not', () => {
		const told = hints(...old, paid('Delta AI', '2025-10', '4'), paid('Delta AI', NOW, '4'));
		expect(told).toEqual([]);
	});

	test('a new vendor makes no spike of the row it joins', () => {
		const told = hints(...usual, paid('Delta AI', NOW, '50'));
		expect(told).toMatchObject([{ kind: 'new', label: 'Delta AI' }]);
	});

	test('nobody is new when all the history is two months old', () => {
		const told = hints(paid('Alpha Cloud', '2026-11', '3'), paid('Delta AI', NOW, '4'));
		expect(told).toEqual([]);
	});

	test('a vendor that changed currency is not new, and its level starts over', () => {
		const operations = [...usual, paid('Alpha Cloud', NOW, '40', { currency: 'USD' })];
		expect(hints(...operations)).toEqual([]);
		const levels = vendorLines(vendorCharges(operations, infra)).map((line) => [
			line.currency,
			levelAt(line, '2027-01')?.amount,
		]);
		expect(levels).toEqual([
			['UAH', 3],
			['USD', undefined],
		]);
	});

	test('a vendor that moved to another row is not new', () => {
		const told = hints(...usual, paid('Alpha Cloud', NOW, '3', { category: 'cloud' }));
		expect(told).toEqual([]);
	});

	test('spikes before new ones, fresh ones first', () => {
		const before = ['2026-08', '2026-09', '2026-10'];
		const told = hints(
			...monthly('Delta AI', '3', ...before),
			paid('Delta AI', '2026-11', '10'),
			...monthly('Beta Host', '3', ...before),
			paid('Beta Host', NOW, '10'),
			...monthly('Alpha Cloud', '3', ...before),
			paid('Alpha Cloud', NOW, '10'),
			paid('Gamma', '2026-11', '1'),
			paid('Epsilon', NOW, '1', { day: '02' }),
			// A payee's key goes before a text's: only the labels put Eta ahead of Zeta.
			paid('', NOW, '1', { day: '03', payee: { id: 'p1', name: 'Zeta' } }),
			paid('Eta', NOW, '1', { day: '03' }),
		);
		expect(told.map((hint) => [hint.kind, hint.label])).toEqual([
			['spike', 'Alpha Cloud'],
			['spike', 'Beta Host'],
			['spike', 'Delta AI'],
			['new', 'Eta'],
			['new', 'Zeta'],
			['new', 'Epsilon'],
			['new', 'Gamma'],
		]);
	});

	test('the first charge of a new vendor is the earliest of its day', () => {
		const at = (hour: string, amount: string, category: string) =>
			paid('Delta AI', NOW, amount, { category, activityDate: `2026-12-05T${hour}:00+00:00` });
		// The later one goes first by the name of its row and by its amount as a text.
		const operations = [at('09:00', '50', 'software'), at('18:00', '1', 'cloud')];
		for (const inOrder of [operations, [...operations].reverse()]) {
			expect(hints(...old, ...inOrder)).toMatchObject([
				{ kind: 'new', amount: '50', row: 'Software', date: '2026-12-05' },
			]);
		}
	});

	test('a charge without a fraction of a second is earlier than one with it', () => {
		const at = (time: string, amount: string) =>
			paid('Delta AI', NOW, amount, { activityDate: `2026-12-05T${time}+00:00` });
		const operations = [at('09:00:00', '50'), at('09:00:00.500', '1')];
		for (const inOrder of [operations, [...operations].reverse()]) {
			expect(hints(...old, ...inOrder)).toMatchObject([{ kind: 'new', amount: '50' }]);
		}
	});

	test('no charges, no hints', () => {
		expect(hints()).toEqual([]);
	});

	test('the order of the operations does not change the hints', () => {
		// Charges of one moment that differ only in the row, the currency or the amount.
		const first = (currency: string, category: string, amount = '4') =>
			paid('Delta AI', NOW, amount, { currency, category });
		// Two payees of one name whose earlier charges are the same, and the last ones are not.
		const twin = (id: string, last: string) =>
			['2026-09', '2026-10', '2026-11', NOW].map((month) =>
				paid('', month, month === NOW ? last : '3', { payee: { id, name: 'Twin' } }),
			);
		const operations = [
			...old,
			first('UAH', 'software'),
			first('UAH', 'cloud'),
			first('UAH', 'cloud', '5'),
			first('USD', 'cloud'),
			...twin('t1', '10'),
			...twin('t2', '12'),
		];
		const told = hints(...operations);
		expect(told).toMatchObject([
			{ kind: 'spike', amount: '10' },
			{ kind: 'spike', amount: '12' },
			{ kind: 'new', label: 'Delta AI', row: 'Alpha Cloud', currency: 'UAH', amount: '4' },
		]);
		expect(hints(...operations.toReversed())).toEqual(told);
	});
});
