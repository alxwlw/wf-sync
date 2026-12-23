import { describe, expect, test } from 'bun:test';

import { add, cmp, fromFixed, fromUnits, neg, sub, toFixed } from '../src/decimal.ts';

describe('decimal', () => {
	test('exact 18-decimal sums', () => {
		expect(add('0.1', '0.2')).toBe('0.3');
		expect(add('1.000000000000000001', '2')).toBe('3.000000000000000001');
		expect(sub('5', '7.5')).toBe('-2.5');
		expect(neg('0')).toBe('0');
		expect(add('1e-8', 0)).toBe('0.00000001');
		expect(add('0', 0.1)).toBe('0.1');
		expect(cmp('10', '9.99')).toBe(1);
	});

	test('base units', () => {
		expect(fromUnits(1234567890123456789n, 18)).toBe('1.234567890123456789');
		expect(fromUnits(-150, 2)).toBe('-1.5');
		expect(fromUnits(100, 2)).toBe('1');
		expect(fromUnits(5, 0)).toBe('5');
	});

	test('round trip', () => {
		for (const v of ['0', '-0.000001', '123456789.123456789', '42'])
			expect(fromFixed(toFixed(v))).toBe(v);
	});
});
