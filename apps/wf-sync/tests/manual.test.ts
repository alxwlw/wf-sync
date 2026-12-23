import { describe, expect, test } from 'bun:test';

import { ManualConnector } from '../src/connectors/manual.ts';
import { ctx } from './helpers.ts';

const manual = (options: Record<string, unknown>, name?: string) =>
	new ManualConnector('paper', 'manual', name, options, ctx());

describe('manual', () => {
	test('codes are upper-cased, numbers and strings are read alike', async () => {
		const accounts = await manual(
			{
				currency: 'uah',
				group: 'Home',
				cash: { uah: 12000, usd: '300.5' },
				positions: { btc: 0.01, Eth: '2' },
			},
			'Safe',
		).fetch();
		expect(accounts).toMatchObject([
			{
				key: 'paper',
				name: 'Safe',
				currency: 'UAH',
				group: 'Home',
				accountType: 'CRYPTOCURRENCY',
			},
		]);
		expect(accounts[0]!.holdings!.cash).toEqual({ UAH: '12000', USD: '300.5' });
		expect(accounts[0]!.holdings!.positions).toEqual([
			{ symbol: 'BTC', quantity: '0.01' },
			{ symbol: 'ETH', quantity: '2' },
		]);
	});

	test('cash alone is a cash account with the default name, currency and group', async () => {
		const accounts = await manual({ cash: { USD: 5 } }).fetch();
		expect(accounts).toMatchObject([
			{ name: 'Cash', currency: 'USD', group: 'Cash', accountType: 'CASH' },
		]);
		expect(accounts[0]!.holdings!.positions).toEqual([]);
	});

	test('cash that is not a number is refused', async () => {
		await expect(async () => manual({ cash: { USD: 'abc' } }).fetch()).toThrow(
			'Invalid decimal: abc',
		);
	});
});
