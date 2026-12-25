import { describe, expect, test } from 'bun:test';

import type { CashActivity } from '@wealthfolio/addon-sdk';

import { vendorCharges, vendorLines } from '../src/vendors.ts';
import { infra, on, operation } from './operations.ts';

const charges = (...operations: CashActivity[]) => vendorCharges(operations, infra);

const vendorsOf = (...operations: CashActivity[]) => charges(...operations).map((c) => c.vendor);

const alpha = { id: 'p1', name: 'Alpha' };
const beta = { id: 'p2', name: 'Beta Host' };

describe('vendorCharges', () => {
	test('the payee names the vendor, whatever the note says', () => {
		const [first, second] = charges(
			operation({ payee: alpha, notes: 'Beta Host [mcc 7372]' }),
			operation({ payee: alpha, importedPayee: 'Delta AI' }),
		);
		expect(first!.vendor).toBe(second!.vendor);
		expect([first!.label, second!.label]).toEqual(['Alpha', 'Alpha']);
	});

	test('an older charge with the same text belongs to the payee of the newer one', () => {
		const [older, newer] = charges(
			operation({ activityDate: on('2026-10-01'), notes: 'Alpha Cloud [mcc 7372]' }),
			operation({ activityDate: on('2026-11-01'), importedPayee: 'ALPHA  cloud', payee: alpha }),
		);
		expect(older!.vendor).toBe(newer!.vendor);
		expect([older!.label, newer!.label]).toEqual(['Alpha', 'Alpha']);
	});

	test('the imported payee is read before the note, unless it is blank', () => {
		const [imported, blank] = charges(
			operation({ importedPayee: 'Delta AI', notes: 'Beta Host' }),
			operation({ importedPayee: '  ', notes: ' Beta Host [mcc 7372] ' }),
		);
		expect([imported!.label, blank!.label]).toEqual(['Delta AI', 'Beta Host']);
	});

	test('a text of two payees stays a vendor of its own', () => {
		const found = vendorsOf(
			operation({ importedPayee: 'PAY *', payee: alpha }),
			operation({ importedPayee: 'PAY *', payee: beta }),
			operation({ notes: 'PAY * [mcc 7372]' }),
		);
		expect(new Set(found).size).toBe(3);
	});

	test('a comment after the dash is not a part of the name', () => {
		const [first, second] = charges(
			operation({ notes: 'Rent — for November [mcc 4829]' }),
			operation({ notes: 'Rent — for December [mcc 4829]' }),
		);
		expect(first!.vendor).toBe(second!.vendor);
		expect([first!.label, second!.label]).toEqual(['Rent', 'Rent']);
	});

	test('a text vendor is spelled as its newest operation spells it', () => {
		const newer = operation({ activityDate: on('2026-11-01'), notes: 'Delta  AI' });
		const older = operation({ activityDate: on('2026-10-01'), notes: 'delta ai' });
		for (const operations of [
			[older, newer],
			[newer, older],
		]) {
			expect(charges(...operations).map((c) => c.label)).toEqual(['Delta  AI', 'Delta  AI']);
		}
	});

	test('two spellings of one moment give one label in any order', () => {
		const lower = operation({ notes: 'delta ai' });
		const upper = operation({ notes: 'DELTA AI' });
		const labels = [...charges(lower, upper), ...charges(upper, lower)].map((c) => c.label);
		expect(new Set(labels).size).toBe(1);
	});

	test('a charge without a text is named after its row', () => {
		const [empty, tagOnly, named] = charges(
			operation({ category: 'cloud', activityDate: on('2026-10-01') }),
			operation({ category: 'cloud', activityDate: on('2026-10-02'), notes: '[mcc 7372]' }),
			operation({ category: 'cloud', activityDate: on('2026-11-01'), notes: 'alpha cloud' }),
		);
		expect([empty!.vendor, tagOnly!.vendor]).toEqual([named!.vendor, named!.vendor]);
		expect([empty!.label, tagOnly!.label]).toEqual(['alpha cloud', 'alpha cloud']);
		expect(charges(operation({ category: 'cloud' }))[0]!.label).toBe('Alpha Cloud');
	});

	test('the payee of a text does not take the charges that have no text', () => {
		const [paid, bare] = charges(
			operation({ category: 'cloud', importedPayee: 'Alpha Cloud', payee: alpha }),
			operation({ category: 'cloud' }),
		);
		expect(bare!.vendor).not.toBe(paid!.vendor);
		expect(bare!.label).toBe('Alpha Cloud');
	});

	test('a payee without a text takes no other charge without one', () => {
		const [paid, bare] = vendorsOf(operation({ payee: alpha }), operation());
		expect(bare).not.toBe(paid);
	});

	test('a payee and a text never share a key', () => {
		const [paid, written] = vendorsOf(
			operation({ payee: alpha }),
			operation({ notes: 'payee:p1' }),
		);
		expect(written).not.toBe(paid);
		expect(vendorsOf(operation({ notes: 'p1' }))[0]).not.toBe(paid);
	});

	test('a foreign charge is counted in the currency of the vendor', () => {
		const [charge] = charges(
			operation({
				activityDate: on('2026-11-30'),
				amount: '850',
				metadata: { operationAmount: '-20.00', operationCurrency: 'USD' },
			}),
		);
		expect(charge).toMatchObject({
			amount: '20',
			currency: 'USD',
			at: '2026-11-30T12:00:00+00:00',
			date: '2026-11-30',
			month: '2026-11',
		});
	});

	test('a charge filed on the family itself, or on a category it does not know, is in the row of the family', () => {
		const rows = charges(
			operation({ category: 'infra' }),
			operation({ category: 'elsewhere' }),
			operation(),
			operation({ category: 'software' }),
		).map((c) => c.row);
		expect(rows).toEqual(['Infra', 'Infra', 'Infra', 'Software']);
	});
});

describe('vendorLines', () => {
	test('a line is a row, a vendor and a currency, with its sum and count by month', () => {
		const paid = (day: string, amount: string, category: string, currency = 'UAH') =>
			operation({ activityDate: on(day), amount, category, currency, notes: 'Beta Host' });
		const found = charges(
			paid('2026-11-01', '0.1', 'cloud'),
			paid('2026-11-20', '0.2', 'cloud'),
			paid('2026-12-01', '5', 'cloud'),
			paid('2026-12-02', '7', 'software'),
			paid('2026-12-03', '9', 'cloud', 'USD'),
		);
		const lines = vendorLines(found);
		expect(lines.map((l) => l.vendor)).toEqual(Array(3).fill(found[0]!.vendor));
		expect(lines.map((l) => [l.row, l.currency, l.label, [...l.months]])).toEqual([
			[
				'Alpha Cloud',
				'UAH',
				'Beta Host',
				[
					['2026-11', { amount: '0.3', payments: 2 }],
					['2026-12', { amount: '5', payments: 1 }],
				],
			],
			['Software', 'UAH', 'Beta Host', [['2026-12', { amount: '7', payments: 1 }]]],
			['Alpha Cloud', 'USD', 'Beta Host', [['2026-12', { amount: '9', payments: 1 }]]],
		]);
	});
});
