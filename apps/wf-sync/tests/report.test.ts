import { describe, expect, test } from 'bun:test';

import { spendingReport } from '../src/report.ts';
import type { Money } from '../src/sdk.ts';
import type { Charge, Wealthfolio } from '../src/wealthfolio.ts';
import { tableCells } from './helpers.ts';

const NOW = new Date('2026-03-15T12:00:00Z');
const CATEGORIES = [
	{ id: 'cat_infra', name: 'Infra' },
	{ id: 'cat_infra_github', name: 'GitHub', parentId: 'cat_infra' },
	{ id: 'cat_infra_vercel', name: 'Vercel', parentId: 'cat_infra' },
	{ id: 'cat_groceries', name: 'Groceries' },
];

const charge = (
	categoryId: string | undefined,
	date: string,
	amount: string,
	currency: string,
	original?: Money,
): Charge => ({ categoryId, date, charged: { amount, currency }, original });

type Source = Pick<Wealthfolio, 'categories' | 'charges'> & {
	requests: { categoryIds: string[]; since: Date }[];
};

function source(charges: Charge[]): Source {
	const requests: Source['requests'] = [];
	return {
		requests,
		categories: async () => CATEGORIES,
		charges: async (categoryIds, since) => {
			requests.push({ categoryIds, since });
			return charges;
		},
	};
}

describe('spending report', () => {
	test('a row per vendor and currency, a column per month, totals per currency', async () => {
		const table = await spendingReport(
			source([
				charge('cat_infra_github', '2026-01-10', '168', 'UAH', { amount: '-4', currency: 'USD' }),
				charge('cat_infra_github', '2026-03-10', '170', 'UAH', { amount: '-4.5', currency: 'USD' }),
				charge('cat_infra_vercel', '2026-03-02', '840', 'UAH', { amount: '-20', currency: 'USD' }),
				charge('cat_infra_vercel', '2026-02-02', '500', 'UAH', { amount: '-500', currency: 'UAH' }),
			]),
			'Infra',
			NOW,
		);
		expect(tableCells(table)).toEqual([
			['Infra, by the month charged, in the currency charged'],
			['2026-01', '2026-02', '2026-03', 'Total'],
			['Vercel', 'UAH', '-', '500.00', '-', '500.00'],
			['Total', 'UAH', '-', '500.00', '-', '500.00'],
			['Vercel', 'USD', '-', '-', '20.00', '20.00'],
			['GitHub', 'USD', '4.00', '-', '4.50', '8.50'],
			['Total', 'USD', '4.00', '-', '24.50', '28.50'],
		]);
	});

	test('asks for each subcategory by id, since the search does not roll up a parent', async () => {
		const s = source([]);
		await spendingReport(s, 'infra', NOW);
		expect(s.requests).toEqual([
			{
				categoryIds: ['cat_infra', 'cat_infra_github', 'cat_infra_vercel'],
				since: new Date('2025-04-01T00:00:00Z'),
			},
		]);
	});

	test('an operation without the bank amount falls back to the account amount', async () => {
		const table = await spendingReport(
			source([charge('cat_infra_github', '2026-03-01', '168.5', 'UAH')]),
			'Infra',
			NOW,
		);
		expect(tableCells(table)[2]).toEqual(['GitHub', 'UAH', '168.50', '168.50']);
	});

	test("a charge in the card's own currency shows what left the card", async () => {
		const table = await spendingReport(
			source([
				charge('cat_infra_github', '2026-03-01', '1010', 'UAH', {
					amount: '-1000',
					currency: 'UAH',
				}),
			]),
			'Infra',
			NOW,
		);
		expect(tableCells(table)[2]).toEqual(['GitHub', 'UAH', '1010.00', '1010.00']);
	});

	test("a foreign charge of zero stays in the vendor's currency", async () => {
		const original = { amount: '0', currency: 'USD' };
		const table = await spendingReport(
			source([charge('cat_infra_github', '2026-03-01', '168', 'UAH', original)]),
			'Infra',
			NOW,
		);
		expect(tableCells(table)[2]).toEqual(['GitHub', 'USD', '0.00', '0.00']);
	});

	test('a charge filed on the parent itself gets a row under the parent name', async () => {
		const table = await spendingReport(
			source([charge('cat_infra', '2026-03-01', '10', 'USD')]),
			'Infra',
			NOW,
		);
		expect(tableCells(table)[2]).toEqual(['Infra', 'USD', '10.00', '10.00']);
	});

	test('a charge of an unknown category gets the name of the parent', async () => {
		const table = await spendingReport(
			source([charge(undefined, '2026-03-01', '10', 'USD')]),
			'Infra',
			NOW,
		);
		expect(tableCells(table)[2]).toEqual(['Infra', 'USD', '10.00', '10.00']);
	});

	test('months with no charges between two others stay in the table', async () => {
		const table = await spendingReport(
			source([
				charge('cat_infra_github', '2026-01-01', '1', 'USD'),
				charge('cat_infra_github', '2026-03-01', '1', 'USD'),
			]),
			'Infra',
			NOW,
		);
		expect(tableCells(table)[1]).toEqual(['2026-01', '2026-02', '2026-03', 'Total']);
	});

	test('no charges says so', async () => {
		expect(await spendingReport(source([]), 'Infra', NOW)).toBe('Infra: no charges in 12 months');
	});

	test('an unknown category names the ones there are', async () => {
		await expect(spendingReport(source([]), 'Nope', NOW)).rejects.toThrow(
			'No top-level category "Nope". There are: Infra, Groceries',
		);
	});
});
