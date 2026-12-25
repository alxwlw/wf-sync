import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type {
	AddonContext,
	CashActivity,
	CashActivitySearchRequest,
	SpendCategory,
	StorageAPI,
} from '@wealthfolio/addon-sdk';
import type { ComponentType } from 'react';

import enable from '../src/addon.tsx';
import * as charts from '../src/month-chart.tsx';
import { Page, type PageProps } from '../src/page.tsx';
import type { SpendingSource } from '../src/source.ts';
import { on, operation } from './operations.ts';

const NOW = new Date('2026-12-20T12:00:00Z');

// The chart is checked by what it is given; the real one still draws.
const drawn = spyOn(charts, 'MonthChart');
beforeEach(() => drawn.mockClear());
afterAll(() => drawn.mockRestore());

// happy-dom lays nothing out, and the chart draws only into a box with a size.
const SIZE = { clientWidth: 600, clientHeight: 240 };
beforeAll(() => {
	for (const [name, value] of Object.entries(SIZE)) {
		Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value });
	}
});
afterAll(() => {
	for (const name of Object.keys(SIZE)) Reflect.deleteProperty(HTMLElement.prototype, name);
});

const category = (categoryId: string, name: string, path = name) =>
	({ categoryId, name, path }) as SpendCategory;

const CATEGORIES = [
	category('infra', 'Infra'),
	category('software', 'Software', 'Infra / Software'),
	category('hosting', 'Hosting', 'Infra / Hosting'),
	category('food', 'Food'),
];

const charge = (name: string, filed: string, day: string, amount: string, currency = 'USD') =>
	operation({
		payee: { id: `p-${name}`, name } as CashActivity['payee'],
		category: filed,
		currency,
		amount,
		activityDate: on(day),
	});

/**
 * USD: Alpha Cloud 20 a month but December, and Delta AI new in November.
 * EUR: Beta Host 32 a month, 96 in three payments in November.
 */
const INFRA = [
	...['01', '06', '07', '08', '09', '10', '11'].map((m) =>
		charge('Alpha Cloud', 'software', `2026-${m}-05`, '20'),
	),
	charge('Delta AI', 'software', '2026-11-13', '12'),
	...['08', '09', '10', '11', '11', '11', '12'].map((m) =>
		charge('Beta Host', 'hosting', `2026-${m}-07`, '32', 'EUR'),
	),
];

const FOOD = [charge('Delta AI', 'food', '2026-12-02', '5')];

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function fakeSpending(over: Partial<Record<keyof SpendingSource, unknown>> = {}) {
	return {
		isEnabled: async () => true,
		getCategories: async () => CATEGORIES,
		searchCashActivities: async ({ categoryIds }: CashActivitySearchRequest) => ({
			items: categoryIds!.includes('infra') ? INFRA : FOOD,
		}),
		...over,
	} as unknown as SpendingSource;
}

function memory(chosen?: string) {
	const values = new Map(chosen === undefined ? [] : [['category', chosen]]);
	const storage: StorageAPI = {
		get: async (key) => values.get(key) ?? null,
		set: async (key, value) => void values.set(key, value),
		delete: async (key) => void values.delete(key),
	};
	return { values, storage };
}

const newClient = (staleTime = 0) =>
	new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } });

function mount({
	spending = fakeSpending(),
	storage = memory('infra').storage,
	client = newClient(),
	now = () => NOW,
}: Partial<PageProps['api']> & { client?: QueryClient; now?: () => Date } = {}) {
	return render(
		<QueryClientProvider client={client}>
			<Page api={{ spending, storage }} now={now} />
		</QueryClientProvider>,
	);
}

const click = (element: HTMLElement) =>
	act(async () => {
		fireEvent.click(element);
	});

async function choose(name: string) {
	await click(await screen.findByRole('combobox', { name: 'Category' }));
	const option = await screen.findByRole('option', { name });
	// The list takes a click only on the highlighted item, or from a finger.
	await act(async () => {
		fireEvent.pointerDown(option, { pointerType: 'touch' });
		fireEvent.click(option);
	});
}

const button = (name: string) => screen.findByRole('button', { name });
const table = () => screen.findByRole('table');

/** The texts of the cells of the table row whose name starts with `name`. */
function cellsOf(name: string) {
	const header = screen
		.getAllByRole('rowheader')
		.find((th) => th.textContent!.replace(/^[▸▾]/, '') === name)!;
	return [...header.closest('tr')!.children].slice(1).map((cell) => cell.textContent);
}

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

const NOT_CHOSEN = 'Choose a category to see what each vendor costs.';

describe('the states of the page', () => {
	test('loading, while Wealthfolio has not answered', async () => {
		mount({ spending: fakeSpending({ isEnabled: () => new Promise(() => {}) }) });
		await act(async () => {});
		expect(screen.getByRole('status', { name: 'Loading' })).toBeDefined();
		expect(screen.queryByRole('table')).toBeNull();
	});

	test('loading, not a question, while it is unknown whether spending is on', async () => {
		mount({
			storage: memory().storage,
			spending: fakeSpending({ isEnabled: () => new Promise(() => {}) }),
		});
		await screen.findByRole('combobox', { name: 'Category' });
		await act(async () => {});
		expect(screen.getByRole('status', { name: 'Loading' })).toBeDefined();
		expect(screen.queryByText(NOT_CHOSEN)).toBeNull();
	});

	test('loading, while the operations are on their way', async () => {
		mount({ spending: fakeSpending({ searchCashActivities: () => new Promise(() => {}) }) });
		await screen.findByRole('combobox', { name: 'Category' });
		await act(async () => {});
		expect(screen.getByRole('status', { name: 'Loading' })).toBeDefined();
	});

	test('loading, while the categories are on their way', async () => {
		mount({ spending: fakeSpending({ getCategories: () => new Promise(() => {}) }) });
		// Whatever else is asked has answered by now.
		await act(() => new Promise((done) => setTimeout(done, 20)));
		expect(screen.getByRole('status', { name: 'Loading' })).toBeDefined();
		expect(screen.queryByRole('combobox')).toBeNull();
	});

	test('loading, while the storage has not said what was chosen', async () => {
		const { storage } = memory();
		mount({ storage: { ...storage, get: () => new Promise(() => {}) } });
		await screen.findByRole('combobox', { name: 'Category' });
		expect(screen.getByRole('status', { name: 'Loading' })).toBeDefined();
		expect(screen.queryByText(NOT_CHOSEN)).toBeNull();
		await choose('Infra');
		expect(await table()).toBeDefined();
	});

	test('spending turned off: what to turn on, and no category to choose', async () => {
		let searches = 0;
		mount({
			spending: fakeSpending({
				isEnabled: async () => false,
				searchCashActivities: async () => {
					searches++;
					return { items: [] };
				},
			}),
		});
		expect(
			await screen.findByText(
				'Spending is turned off in Wealthfolio. Turn it on in Settings → Spending.',
			),
		).toBeDefined();
		expect(screen.queryByRole('combobox')).toBeNull();
		expect(searches).toBe(0);
	});

	test('no category chosen: the page asks and reads no operations', async () => {
		let searches = 0;
		mount({
			storage: memory().storage,
			spending: fakeSpending({
				searchCashActivities: async () => {
					searches++;
					return { items: [] };
				},
			}),
		});
		expect(await screen.findByText(NOT_CHOSEN)).toBeDefined();
		expect(screen.getByRole('combobox', { name: 'Category' }).textContent).toBe(
			'Choose a category',
		);
		expect(searches).toBe(0);
	});

	test('a category without charges', async () => {
		mount({ spending: fakeSpending({ searchCashActivities: async () => ({ items: [] }) }) });
		expect(await screen.findByText('No charges in Infra in the last 12 months.')).toBeDefined();
		expect(screen.queryByRole('table')).toBeNull();
	});

	test.each(['isEnabled', 'getCategories', 'searchCashActivities'] as const)(
		'a failed %s: its text and Try again',
		async (call) => {
			mount({
				spending: fakeSpending({
					[call]: async () => {
						throw new Error(`${call} is denied`);
					},
				}),
			});
			const alert = await screen.findByRole('alert');
			expect(within(alert).getByText(`${call} is denied`)).toBeDefined();
			expect(within(alert).getByRole('button', { name: 'Try again' })).toBeDefined();
			expect(screen.queryByRole('status')).toBeNull();
		},
	);

	test('an error that is no Error is shown as it is', async () => {
		mount({
			spending: fakeSpending({
				getCategories: () => Promise.reject('the host said no'),
			}),
		});
		expect(await screen.findByText('the host said no')).toBeDefined();
	});

	test('Try again asks once more and shows the table', async () => {
		let calls = 0;
		mount({
			spending: fakeSpending({
				searchCashActivities: async () => {
					if (calls++ === 0) throw new Error('lost');
					return { items: INFRA };
				},
			}),
		});
		await click(await button('Try again'));
		expect(await table()).toBeDefined();
		expect(screen.queryByRole('alert')).toBeNull();
		expect(calls).toBe(2);
	});
});

describe('the category', () => {
	test('the category chosen before opens by itself', async () => {
		const requests: CashActivitySearchRequest[] = [];
		mount({
			spending: fakeSpending({
				searchCashActivities: async (request: CashActivitySearchRequest) => {
					requests.push(request);
					return { items: INFRA };
				},
			}),
		});
		expect(await table()).toBeDefined();
		expect(screen.getByRole('combobox', { name: 'Category' }).textContent).toBe('Infra');
		expect(requests.map((r) => [r.categoryIds, r.startDate])).toEqual([
			[['infra', 'software', 'hosting'], '2025-11-01T00:00:00.000Z'],
		]);
	});

	// The client is the one of the host: every key of the addon starts with its id.
	test('the answers are cached under the keys of the addon', async () => {
		const client = newClient();
		mount({ client });
		await table();
		expect(
			client
				.getQueryCache()
				.getAll()
				.map((query) => query.queryKey),
		).toEqual([
			['vendor-spending', 'enabled'],
			['vendor-spending', 'categories'],
			['vendor-spending', 'category'],
			['vendor-spending', 'operations', undefined, '2025-11-01T00:00:00.000Z'],
			['vendor-spending', 'operations', 'infra', '2025-11-01T00:00:00.000Z'],
		]);
	});

	test('the clock is read once, when the page opens', async () => {
		let reads = 0;
		mount({ now: () => (reads++, NOW) });
		await table();
		await click(await button('Hosting'));
		expect(reads).toBe(1);
	});

	test('a category that is gone asks to choose again', async () => {
		mount({ storage: memory('deleted').storage });
		expect(await screen.findByText(NOT_CHOSEN)).toBeDefined();
		expect(screen.queryByRole('status')).toBeNull();
	});

	test('a storage that fails leaves the page working', async () => {
		const failing = async () => {
			throw new Error('no storage');
		};
		// A client that asks again after a failure, as the one of the host does.
		mount({ storage: { get: failing, set: failing, delete: failing }, client: new QueryClient() });
		expect(await screen.findByText(NOT_CHOSEN)).toBeDefined();
		await choose('Infra');
		expect(await table()).toBeDefined();
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('choosing a category remembers it', async () => {
		const { values, storage } = memory();
		mount({ storage });
		await choose('Food');
		await table();
		expect([...values]).toEqual([['category', 'food']]);
	});

	test('the page opened again reads the storage again', async () => {
		const { storage } = memory();
		// A host that never calls its answers stale.
		const client = newClient(Infinity);
		const first = mount({ storage, client });
		await choose('Food');
		await table();
		first.unmount();
		await act(() => new Promise((done) => setTimeout(done, 0)));
		mount({ storage, client });
		expect(await table()).toBeDefined();
		expect(screen.getByRole('combobox', { name: 'Category' }).textContent).toBe('Food');
	});

	test('the answer of the category left behind is not shown', async () => {
		const answers = { infra: deferred<object>(), food: deferred<object>() };
		mount({
			storage: memory().storage,
			spending: fakeSpending({
				searchCashActivities: ({ categoryIds }: CashActivitySearchRequest) =>
					answers[categoryIds![0] as 'infra' | 'food'].promise,
			}),
		});
		await choose('Infra');
		await choose('Food');
		await act(async () => answers.food.resolve({ items: FOOD }));
		await table();
		await act(async () => answers.infra.resolve({ items: INFRA }));
		expect(screen.getByRole('button', { name: 'Food' })).toBeDefined();
		expect(screen.queryByRole('button', { name: 'Hosting' })).toBeNull();
	});
});

describe('the table', () => {
	test('a row per subcategory in each currency, with its months, total and average', async () => {
		mount();
		await table();
		expect(screen.getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
			'Vendor',
			'Jan 2026',
			'Feb',
			'Mar',
			'Apr',
			'May',
			'Jun',
			'Jul',
			'Aug',
			'Sep',
			'Oct',
			'Nov',
			'Dec*',
			'Total',
			'Avg',
		]);
		expect(screen.getByText('* month is not over')).toBeDefined();
		// The row of a currency fills the table: the name and one cell over every other column.
		expect(screen.getByRole('rowheader', { name: 'EUR' }).nextElementSibling).toHaveProperty(
			'colSpan',
			14,
		);
		expect(screen.getAllByRole('rowheader').map((th) => th.textContent)).toEqual([
			'EUR',
			'Hosting',
			'Total EUR',
			'USD',
			'▸Software',
			'Total USD',
		]);
		const gap = ['–', '–', '–', '–', '–', '–', '–'];
		expect(cellsOf('Hosting')).toEqual([
			...gap,
			'32.00',
			'32.00',
			'32.00',
			'↑96.00',
			'32.00',
			'224.00',
			'48.00',
		]);
		const usd = ['20.00', '–', '–', '–', '–', '20.00', '20.00', '20.00', '20.00', '20.00'];
		expect(cellsOf('Total USD')).toEqual([...usd, '32.00', '–', '152.00', '13.82']);
		expect(screen.getAllByRole('img', { name: 'above usual' })).toHaveLength(1);
	});

	test('a row without a finished month has no average', async () => {
		mount({ storage: memory('food').storage });
		await table();
		expect(cellsOf('Food')).toEqual(['5.00', '5.00', '–']);
	});

	test('a row opens into its vendors', async () => {
		mount();
		const expand = await button('Vendors of Software');
		expect(expand.getAttribute('aria-expanded')).toBe('false');
		expect(screen.queryByRole('button', { name: 'Delta AI' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Vendors of Hosting' })).toBeNull();
		await click(expand);
		expect(expand.getAttribute('aria-expanded')).toBe('true');
		expect(screen.getAllByRole('rowheader').map((th) => th.textContent)).toEqual([
			'EUR',
			'Hosting',
			'Total EUR',
			'USD',
			'▾Software',
			'Alpha Cloud',
			'Delta AI',
			'Total USD',
		]);
		expect(cellsOf('Delta AI').slice(-4)).toEqual(['12.00', '–', '12.00', '12.00']);
		await click(expand);
		expect(screen.queryByRole('button', { name: 'Delta AI' })).toBeNull();
	});
});

describe('the hints', () => {
	const hints = () =>
		within(screen.getByRole('heading', { name: 'Worth a look' }).parentElement!)
			.getAllByRole('listitem')
			.map((item) => [...item.children].map((part) => part.textContent!.trim()));

	test('a spike says the month, both sums and the payments; a new vendor its first charge', async () => {
		mount();
		await table();
		expect(hints()).toEqual([
			['↑', 'Beta Host Hosting', 'Nov', '€96.00, usually €32.00', '3 payments, not 1'],
			['●', 'Delta AI Software', 'new, first charged Nov 13, $12.00'],
		]);
		// The warning colour is for spikes only.
		expect(screen.getByText('↑', { selector: '.vs-hint > span' }).className).toBe('vs-spike');
		expect(screen.getByText('●').className).toBe('vs-new');
		expect(screen.queryByRole('button', { name: /^Show/ })).toBeNull();
	});

	test('a vendor with the name of its row, and as many payments as usual', async () => {
		const items = ['08', '09', '10', '11'].map((m) =>
			operation({
				notes: 'Hosting',
				category: 'hosting',
				currency: 'EUR',
				amount: m === '11' ? '50' : '10',
				activityDate: on(`2026-${m}-07`),
			}),
		);
		mount({ spending: fakeSpending({ searchCashActivities: async () => ({ items }) }) });
		await table();
		expect(hints()).toEqual([['↑', 'Hosting', 'Nov', '€50.00, usually €10.00']]);
	});

	test('nothing to tell: no card', async () => {
		mount({ storage: memory('food').storage });
		await table();
		expect(screen.queryByRole('heading', { name: 'Worth a look' })).toBeNull();
	});

	test('five hints are shown, the rest behind a button', async () => {
		const newcomers = ['1', '2', '3', '4', '5', '6', '7'].map((n) =>
			charge(`Vendor ${n}`, 'software', `2026-12-0${n}`, n),
		);
		const items = [charge('Old', 'software', '2026-05-01', '1'), ...newcomers];
		mount({ spending: fakeSpending({ searchCashActivities: async () => ({ items }) }) });
		await table();
		const names = () => hints().map(([, name]) => name);
		expect(names()).toHaveLength(5);
		await click(await button('Show 2 more'));
		expect(names()).toEqual([7, 6, 5, 4, 3, 2, 1].map((n) => `Vendor ${n} Software`));
		expect(screen.queryByRole('button', { name: /^Show/ })).toBeNull();
	});
});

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
});

describe('the route component', () => {
	test('shows the page with the context of the addon, and nothing once it is disabled', async () => {
		let Route: ComponentType | undefined;
		let disable = () => {};
		const client = newClient();
		void enable({
			router: { add: (route: { component: ComponentType }) => (Route = route.component) },
			onDisable: (callback: () => void) => (disable = callback),
			api: {
				query: { getClient: () => client },
				spending: fakeSpending(),
				storage: memory().storage,
			},
		} as unknown as AddonContext);
		const Shown = Route!;
		const shown = render(<Shown />);
		expect(await screen.findByText(NOT_CHOSEN)).toBeDefined();
		shown.unmount();
		disable();
		expect(render(<Shown />).container.innerHTML).toBe('');
	});
});
