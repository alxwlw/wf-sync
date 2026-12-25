import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { act, fireEvent, screen, within } from '@testing-library/react';
import type { CashActivitySearchRequest } from '@wealthfolio/addon-sdk';

import * as charts from '../src/month-chart.tsx';
import {
	button,
	CATEGORIES,
	category,
	charge,
	choose,
	click,
	fakeSpending,
	INFRA,
	layOut,
	memory,
	mount,
	newClient,
	stopLayingOut,
	table,
} from './page-kit.tsx';

// The chart is checked by what it is given; the real one still draws.
const drawn = spyOn(charts, 'MonthChart');
beforeEach(() => drawn.mockClear());
afterAll(() => drawn.mockRestore());
beforeAll(layOut);
afterAll(stopLayingOut);

/** What the chart was given last, by month. */
function chart() {
	const { currency, data } = drawn.mock.lastCall![0];
	return {
		currency,
		months: data.map((point) => point.month),
		amounts: data.map((point) => point.amount),
		usual: data.map((point) => point.usual),
	};
}

const title = () => screen.getByRole('heading', { level: 2, name: /, (USD|EUR)$/ }).textContent;

describe('the chart', () => {
	const MONTHS = 'Jan 2026,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov,Dec'.split(',');
	const none = (count: number) => Array<number | undefined>(count).fill(undefined);
	const bars = () => document.querySelectorAll('.recharts-bar-rectangle path').length;
	const lines = () => document.querySelectorAll('.recharts-line-curve').length;

	test('the currency with more charges comes first, as the category without a level', async () => {
		mount();
		await table();
		expect(title()).toBe('Infra, USD');
		expect(chart()).toEqual({
			currency: 'USD',
			months: MONTHS,
			amounts: [20, ...none(4), 20, 20, 20, 20, 20, 32, undefined],
			usual: none(12),
		});
		expect(bars()).toBe(7);
		expect(lines()).toBe(0);
		expect(
			within(screen.getByRole('group', { name: 'Currency' }))
				.getAllByRole('button')
				.map((b) => [b.textContent, b.getAttribute('aria-pressed')]),
		).toEqual([
			['EUR', 'false'],
			['USD', 'true'],
		]);
	});

	test('its amounts are written in the currency shown, on the axis and under the pointer', async () => {
		mount({ storage: memory('food').storage });
		await table();
		const ticks = () =>
			[
				...document.querySelectorAll(
					'.recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value',
				),
			].map((tick) => tick.textContent);
		expect(ticks()).toEqual(['0', '2', '4', '6', '8']);
		expect(document.querySelectorAll('.recharts-cartesian-grid-vertical')).toHaveLength(0);
		expect(document.querySelectorAll('.recharts-cartesian-axis-tick-line')).toHaveLength(5);
		await act(async () => {
			fireEvent.mouseMove(document.querySelector('.recharts-wrapper')!, {
				clientX: 320,
				clientY: 100,
			});
			await new Promise((done) => setTimeout(done, 50));
		});
		expect(document.querySelector('.recharts-tooltip-wrapper')!.textContent).toBe(
			'DecAmount: $5.00',
		);
	});

	test('one currency needs no switch', async () => {
		mount({ storage: memory('food').storage });
		await table();
		expect(screen.queryByRole('group', { name: 'Currency' })).toBeNull();
		expect(title()).toBe('Food, USD');
	});

	test('the other currency is chosen by the switch, and the chosen one stays', async () => {
		mount();
		await table();
		await click(await button('EUR'));
		expect(title()).toBe('Infra, EUR');
		expect(chart().amounts).toEqual([...none(7), 32, 32, 32, 96, 32]);
		await click(await button('EUR'));
		expect(title()).toBe('Infra, EUR');
	});

	test('choosing a row shows it alone in the chart, choosing it again brings the category back', async () => {
		mount();
		const name = await button('Hosting');
		await click(name);
		expect(name.getAttribute('aria-pressed')).toBe('true');
		expect(title()).toBe('Hosting, EUR');
		expect(chart()).toEqual({
			currency: 'EUR',
			months: MONTHS,
			amounts: [...none(7), 32, 32, 32, 96, 32],
			usual: [...none(10), 32, 32],
		});
		expect(lines()).toBe(1);
		await click(name);
		expect(name.getAttribute('aria-pressed')).toBe('false');
		// The category, in the currency of the row that was chosen.
		expect(title()).toBe('Infra, EUR');
		expect(chart().usual).toEqual(none(12));
	});

	test('a row of several vendors has no level line, one of its vendors has', async () => {
		mount();
		await click(await button('Software'));
		expect(title()).toBe('Software, USD');
		expect(chart().amounts).toEqual([20, ...none(4), 20, 20, 20, 20, 20, 32, undefined]);
		expect(chart().usual).toEqual(none(12));
		await click(await button('Vendors of Software'));
		await click(await button('Alpha Cloud'));
		expect(title()).toBe('Alpha Cloud, USD');
		expect(chart().usual).toEqual([...none(7), 20, 20, 20, 20, 20]);
		expect(screen.getByRole('button', { name: 'Software' }).getAttribute('aria-pressed')).toBe(
			'false',
		);
	});

	test('a currency whose charges are gone gives way to the main one', async () => {
		let items = INFRA;
		const client = newClient();
		mount({ client, spending: fakeSpending({ searchCashActivities: async () => ({ items }) }) });
		await click(await button('EUR'));
		items = INFRA.filter((operation) => operation.currency === 'USD');
		await act(async () => {
			await client.invalidateQueries();
			// The client tells its readers on the next tick.
			await new Promise((done) => setTimeout(done, 0));
		});
		expect(screen.queryByRole('group', { name: 'Currency' })).toBeNull();
		expect(title()).toBe('Infra, USD');
	});

	test('the currency switch drops the chosen row', async () => {
		mount();
		await click(await button('Hosting'));
		await click(await button('USD'));
		expect(title()).toBe('Infra, USD');
		expect(screen.getByRole('button', { name: 'Hosting' }).getAttribute('aria-pressed')).toBe(
			'false',
		);
		await click(await button('EUR'));
		expect(title()).toBe('Infra, EUR');
	});

	test('another category drops the chosen row', async () => {
		// Food has a subcategory of the same name, so it has a row with the same key.
		const items = {
			infra: [charge('Old', 'software', '2026-05-01', '1')],
			food: [charge('Old', 'apps', '2026-05-01', '2')],
		};
		mount({
			spending: fakeSpending({
				getCategories: async () => [...CATEGORIES, category('apps', 'Software', 'Food / Software')],
				searchCashActivities: async ({ categoryIds }: CashActivitySearchRequest) => ({
					items: items[categoryIds![0] as 'infra' | 'food'],
				}),
			}),
		});
		await table();
		// Both are read once, so that no loading state stands between them later.
		await choose('Food');
		await table();
		await choose('Infra');
		await click(await button('Software'));
		expect(title()).toBe('Software, USD');
		await choose('Food');
		expect(title()).toBe('Food, USD');
		expect(screen.getByRole('button', { name: 'Software' }).getAttribute('aria-pressed')).toBe(
			'false',
		);
	});

	const ticks = () =>
		[
			...document.querySelectorAll(
				'.recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value',
			),
		].map((tick) => tick.textContent);

	const mountFood = (items: object[]) =>
		mount({
			storage: memory('food').storage,
			spending: fakeSpending({ searchCashActivities: async () => ({ items }) }),
		});

	// The ticks step evenly from zero: a label says its own height only with every decimal of it.
	test.each([
		['2', ['0', '0.5', '1', '1.5', '2']],
		['0.4', ['0', '0.1', '0.2', '0.3', '0.4']],
		['0.03', ['0', '0.0075', '0.015', '0.0225', '0.03']],
		['750', ['0', '200', '400', '600', '800']],
		['5000', ['0', '1.5K', '3K', '4.5K', '6K']],
		['1000', ['0', '250', '500', '750', '1K']],
		['5', ['0', '2', '4', '6', '8']],
		['3500', ['0', '900', '1.8K', '2.7K', '3.6K']],
	])('a line of %s: every tick of the axis says its height', async (amount, expected) => {
		mountFood([charge('Delta AI', 'food', '2026-12-02', amount)]);
		await table();
		expect(ticks()).toEqual(expected);
	});

	test('the level is a dashed line with whole dots, also a level that stands alone', async () => {
		mountFood(['09', '10', '11', '12'].map((m) => charge('Delta AI', 'food', `2026-${m}-02`, '5')));
		await click(await button('Food'));
		// Three months before it give the first level, to December: one point, and no segment.
		expect(chart().usual).toEqual([undefined, undefined, undefined, 5]);
		const dots = [...document.querySelectorAll('.recharts-line-dot')];
		expect(
			dots.map((dot) => [dot.getAttribute('r'), dot.getAttribute('stroke-dasharray')]),
		).toEqual([['2.5', 'none']]);
		expect(document.querySelector('.recharts-line-curve')!.getAttribute('stroke-dasharray')).toBe(
			'4 3',
		);
	});
});
