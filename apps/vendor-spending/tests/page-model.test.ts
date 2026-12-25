import { expect, test } from 'bun:test';

import { chargeOf, type Dec } from '@alxwlw/wf-sync/spending';
import type { CashActivity } from '@wealthfolio/addon-sdk';

import { spendingReport } from '../../wf-sync/src/report.ts';
import { type Line, loadSince, type PageModel, pageModel } from '../src/page-model.ts';
import type { Family } from '../src/source.ts';
import { on, operation } from './operations.ts';

const NOW = new Date('2026-12-20T12:00:00Z');

const family: Family = {
	id: 'infra',
	name: 'Infra',
	names: new Map([
		['infra', 'Infra'],
		['software', 'Software'],
		['hosting', 'Hosting'],
		['cloud', 'Cloud'],
	]),
};

const PAYEES = {
	alpha: { id: 'p-alpha', name: 'Alpha Cloud' },
	beta: { id: 'p-beta', name: 'Beta Host' },
	delta: { id: 'p-delta', name: 'Delta AI' },
} as const;

/** A charge in USD of a payee, filed under Software unless said otherwise. */
const paid = (
	vendor: keyof typeof PAYEES,
	day: string,
	amount: string,
	{ category = 'software', currency = 'USD' } = {},
) =>
	operation({
		payee: PAYEES[vendor] as CashActivity['payee'],
		category,
		currency,
		amount,
		activityDate: on(day),
	});

const model = (operations: CashActivity[]) => pageModel(operations, family, NOW);

function group(page: PageModel, currency = 'USD') {
	return page.groups.find((g) => g.currency === currency)!;
}

const row = (page: PageModel, label: string, currency = 'USD') =>
	group(page, currency).lines.find((line) => line.label === label)!;

const money = (amount: Dec) => Number(amount).toFixed(2);
const amounts = (line: Line) => line.cells.map((c) => (c.amount ? money(c.amount) : '-'));
const spikes = (line: Line) => line.cells.filter((c) => c.spike).map((c) => c.month);
const usuals = (line: Line) =>
	Object.fromEntries(
		line.cells.filter((c) => c.usual !== undefined).map((c) => [c.month, c.usual]),
	);

/** The model printed as the cells of the report. */
const printed = (page: PageModel) => [
	[...page.months, 'Total'],
	...page.groups.flatMap(({ currency, lines, total }) =>
		[...lines, total].map((line) => [line.label, currency, ...amounts(line), money(line.total)]),
	),
];

test('the table is the one wf-sync report prints', async () => {
	const operations = [
		paid('alpha', '2026-09-05', '20'),
		paid('delta', '2026-09-09', '7.5'),
		paid('alpha', '2026-11-05', '20'),
		paid('beta', '2026-11-10', '100', { category: 'hosting' }),
		operation({
			category: 'infra',
			notes: 'Domain fee',
			amount: '40',
			activityDate: on('2026-12-01'),
		}),
		// Billed in dollars by a hryvnia card: the row stays in dollars.
		operation({
			category: 'cloud',
			notes: 'Alpha Cloud',
			amount: '840',
			activityDate: on('2026-12-02'),
			metadata: { operationAmount: '-21', operationCurrency: 'USD' },
		}),
		// The first moment of the shown months, and the last one before them.
		operation({ category: 'hosting', amount: '300', activityDate: '2026-01-01T00:00:00+00:00' }),
		operation({ category: 'hosting', amount: '999', activityDate: '2025-12-31T23:59:59+00:00' }),
		paid('beta', '2026-11-11', '55.5', { currency: 'UAH' }),
	];

	const report = await spendingReport(
		{
			categories: async () =>
				[...family.names].map(([id, name]) =>
					id === family.id ? { id, name } : { id, name, parentId: family.id },
				),
			// As the server answers: the operations of these categories from `since` on.
			charges: async (ids, since) =>
				operations
					.filter((o) => Date.parse(o.activityDate) >= since.getTime())
					.map(chargeOf)
					.filter((charge) => ids.includes(charge.categoryId!)),
		},
		'Infra',
		NOW,
	);
	const cells = report
		.split('\n')
		.slice(1)
		.map((line) => line.trim().split(/\s{2,}/));
	const page = model(operations);

	expect(printed(page)).toEqual(cells);
	// Both use one calculation, so the cells are pinned on their own too.
	const none = (count: number) => Array<string>(count).fill('-');
	expect(printed(page)).toEqual([
		[
			...['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'].map(
				(m) => `2026-${m}`,
			),
			'Total',
		],
		['Hosting', 'UAH', '300.00', ...none(11), '300.00'],
		['Software', 'UAH', ...none(10), '55.50', '-', '55.50'],
		['Infra', 'UAH', ...none(11), '40.00', '40.00'],
		['Total', 'UAH', '300.00', ...none(9), '55.50', '40.00', '395.50'],
		['Hosting', 'USD', ...none(10), '100.00', '-', '100.00'],
		['Software', 'USD', ...none(8), '27.50', '-', '20.00', '-', '47.50'],
		['Cloud', 'USD', ...none(11), '21.00', '21.00'],
		['Total', 'USD', ...none(8), '27.50', '-', '120.00', '21.00', '168.50'],
	]);
	expect(page.currentMonth).toBe('2026-12');
	expect(page.groups.map((g) => g.total.key)).toEqual(['UAH', 'USD']);
});

test('the two oldest months are loaded but not shown', () => {
	expect(loadSince(NOW).toISOString()).toBe('2025-11-01T00:00:00.000Z');
	expect(loadSince(new Date('2027-01-31T23:59:59Z')).toISOString()).toBe(
		'2025-12-01T00:00:00.000Z',
	);

	const old = paid('alpha', '2025-11-15', '10');
	const recent = [
		paid('beta', '2026-05-03', '30', { category: 'hosting' }),
		paid('alpha', '2026-12-05', '10'),
	];
	const page = model([old, ...recent]);

	expect(page.months[0]).toBe('2026-05');
	expect(amounts(row(page, 'Software'))).toEqual([...Array<string>(7).fill('-'), '10.00']);
	expect(row(page, 'Software').total).toBe('10');
	expect(page.hints).toEqual([]);
	// Without the old charge the same vendor is new.
	expect(model(recent).hints.map((hint) => [hint.kind, hint.label])).toEqual([
		['new', 'Alpha Cloud'],
	]);
});

test('the usual level counts the months that are loaded but not shown', () => {
	const page = model([
		paid('alpha', '2025-11-15', '10'),
		paid('alpha', '2025-12-15', '12'),
		paid('alpha', '2026-01-15', '14'),
		paid('alpha', '2026-02-15', '24'),
	]);

	expect(usuals(row(page, 'Software'))['2026-02']).toBe(12);
	expect(spikes(row(page, 'Software'))).toEqual(['2026-02']);
});

test('a row of one vendor does not open', () => {
	const page = model([
		// Another vendor of the row, but with nothing in the shown months.
		paid('beta', '2025-12-10', '50'),
		// The vendor of the row has other rows and another currency; none of them opens it.
		...['08', '09', '10', '11'].map((m) => paid('alpha', `2026-${m}-10`, '10')),
		paid('delta', '2026-11-10', '3', { currency: 'UAH' }),
		paid('beta', '2026-11-12', '4', { category: 'hosting' }),
	]);

	expect(row(page, 'Software').vendors).toEqual([]);
	// The level of the row is the one of the vendor that is shown, not of the other one.
	expect(usuals(row(page, 'Software'))).toEqual({ '2026-11': 10, '2026-12': 10 });
	expect(row(page, 'Software').key).toBe('USD Software');
	expect(row(page, 'Software', 'UAH').vendors).toEqual([]);
	expect(row(page, 'Hosting').vendors).toEqual([]);
});

test('a row of two opens into both, by total', () => {
	const page = model([
		paid('alpha', '2026-10-05', '5'),
		paid('delta', '2026-11-05', '30'),
		paid('alpha', '2026-11-06', '6'),
		// Loaded, not shown: it is in no total.
		paid('alpha', '2025-12-06', '1000'),
	]);
	const software = row(page, 'Software');

	expect(software.vendors.map((v) => [v.key, v.label, ...amounts(v), v.total])).toEqual([
		['USD Software payee:p-delta', 'Delta AI', '-', '30.00', '-', '30'],
		['USD Software payee:p-alpha', 'Alpha Cloud', '5.00', '6.00', '-', '11'],
	]);
	// Delta AI starts in November, so October is not a month of its average.
	expect(software.vendors.map((v) => v.average)).toEqual([30, 5.5]);
	expect(software.total).toBe('41');

	// A vendor charged only in the first shown month is in the row too.
	const edge = model([paid('alpha', '2026-01-01', '1'), paid('delta', '2026-11-05', '2')]);
	expect(row(edge, 'Software').vendors.map((v) => [v.label, v.total])).toEqual([
		['Delta AI', '2'],
		['Alpha Cloud', '1'],
	]);
});

test('vendors of one total go by label, and namesakes by key', () => {
	const charge = (id: string, name: string) =>
		operation({
			payee: { id, name } as CashActivity['payee'],
			category: 'software',
			amount: '5',
			activityDate: on('2026-12-01'),
		});
	const page = model([charge('b', 'Delta AI'), charge('c', 'Beta Host'), charge('a', 'Delta AI')]);

	expect(row(page, 'Software', 'UAH').vendors.map((v) => [v.label, v.key])).toEqual([
		['Beta Host', 'UAH Software payee:c'],
		['Delta AI', 'UAH Software payee:a'],
		['Delta AI', 'UAH Software payee:b'],
	]);
});

/** Three months of history of two vendors of one row, then one of them doubles in November. */
const spiking = () => [
	...['08', '09', '10'].flatMap((m) => [
		paid('alpha', `2026-${m}-05`, '10'),
		paid('delta', `2026-${m}-06`, '40'),
		paid('beta', `2026-${m}-07`, '7', { category: 'hosting' }),
	]),
	paid('alpha', '2026-11-05', '20'),
	paid('delta', '2026-11-06', '40'),
	paid('beta', '2026-11-07', '14', { category: 'hosting' }),
];

test('a row is marked when one of its vendors spikes', () => {
	const page = model(spiking());
	const software = row(page, 'Software');

	expect(software.vendors.map((v) => [v.label, spikes(v)])).toEqual([
		['Delta AI', []],
		['Alpha Cloud', ['2026-11']],
	]);
	expect(spikes(software)).toEqual(['2026-11']);
	expect(spikes(row(page, 'Hosting'))).toEqual(['2026-11']);
	expect(spikes(group(page).total)).toEqual([]);
});

test('the usual level is given for one vendor only', () => {
	const page = model(spiking());
	const software = row(page, 'Software');

	// December has no charges and still has a level: it is the line of the chart.
	expect(usuals(row(page, 'Hosting'))).toEqual({ '2026-11': 7, '2026-12': 7 });
	expect(software.vendors.map(usuals)).toEqual([
		{ '2026-11': 40, '2026-12': 40 },
		{ '2026-11': 10, '2026-12': 10 },
	]);
	expect(usuals(software)).toEqual({});
	expect(usuals(group(page).total)).toEqual({});
});

test('the average leaves the current month out and starts with the first charge', () => {
	const page = model([
		paid('alpha', '2026-10-05', '10'),
		paid('alpha', '2026-11-05', '20'),
		paid('alpha', '2026-12-05', '99'),
		paid('beta', '2026-12-06', '8', { category: 'hosting' }),
		// A month without charges counts once the row has started.
		paid('delta', '2026-09-07', '30', { category: 'cloud' }),
		paid('delta', '2026-11-07', '12', { category: 'cloud' }),
	]);

	expect(row(page, 'Software').average).toBe(15);
	expect(row(page, 'Hosting').average).toBeUndefined();
	expect(row(page, 'Cloud').average).toBe(14);
	// (30 + 10 + 32) over September, October and November.
	expect(group(page).total.average).toBe(24);
});

test('the main currency is the one charged most often, not the largest sum', () => {
	const big = paid('alpha', '2026-11-05', '9000', { currency: 'EUR' });
	const small = [paid('beta', '2026-11-05', '1'), paid('beta', '2026-12-05', '1')];
	// Loaded, not shown: they are not counted.
	const old = [
		paid('alpha', '2025-12-01', '1', { currency: 'EUR' }),
		paid('alpha', '2025-12-02', '1', { currency: 'EUR' }),
	];

	expect(model([big, ...small, ...old]).mainCurrency).toBe('USD');
	// Equal counts: the first by alphabet.
	expect(model([small[0]!, big]).mainCurrency).toBe('EUR');
});

test('no operations: no months, no groups, no hints, no main currency', () => {
	expect(model([])).toEqual({ months: [], currentMonth: '2026-12', groups: [], hints: [] });
});
