import { describe, expect, test } from 'bun:test';

import type { Entry } from '../src/book.ts';
import { chargeOf, originalOf } from '../src/charge.ts';
import { toActivity } from '../src/wealthfolio-http.ts';
import { storedActivity } from './wealthfolio-server.ts';

// The keys are literals here on purpose: records already written hold them.
describe('originalOf', () => {
	test('reads a record written before', () => {
		const metadata = { operationAmount: '-4', operationCurrency: 'USD', transfer: true };
		expect(originalOf({ metadata })).toEqual({ amount: '-4', currency: 'USD' });
	});

	test('a currency code the connector did not know is a number in older records', () => {
		const metadata = { operationAmount: '-4', operationCurrency: 36 };
		expect(originalOf({ metadata })).toEqual({ amount: '-4', currency: '36' });
	});

	test('zero is an amount', () => {
		const metadata = { operationAmount: '0', operationCurrency: 'USD' };
		expect(originalOf({ metadata })).toEqual({ amount: '0', currency: 'USD' });
	});

	test.each([null, undefined, {}, { operationAmount: '-4' }, { operationCurrency: 'USD' }])(
		'nothing in %p',
		(metadata) => {
			expect(originalOf({ metadata })).toBeUndefined();
		},
	);
});

describe('chargeOf', () => {
	const original = { amount: '-4', currency: 'USD' };
	const spent: Entry = {
		kind: 'operation',
		operation: {
			id: 'a',
			time: new Date('2026-10-01T10:00:00Z'),
			amount: '-168',
			currency: 'UAH',
			original,
		},
	};
	const row = {
		...storedActivity(toActivity('acc1', { key: 'bank:card', currency: 'UAH' }, spent)),
		assignments: [
			{ taxonomyId: 'other', categoryId: 'cat_x' },
			{ taxonomyId: 'spending_categories', categoryId: 'cat_infra' },
		],
	};

	test('a stored operation reads back', () => {
		expect(chargeOf(row)).toEqual({
			categoryId: 'cat_infra',
			date: '2026-10-01',
			charged: { amount: '168', currency: 'UAH' },
			original,
		});
	});

	test('a record without an amount, a currency and a category', () => {
		const bare = { activityDate: '2026-10-01T10:00:00Z', amount: null, currency: null };
		expect(chargeOf(bare)).toEqual({
			date: '2026-10-01',
			charged: { amount: '0', currency: '?' },
		});
		expect(chargeOf({}).date).toBe('');
	});

	test('an amount entered by hand with a minus is a magnitude', () => {
		expect(chargeOf({ ...row, amount: '-7' }).charged.amount).toBe('7');
	});
});
