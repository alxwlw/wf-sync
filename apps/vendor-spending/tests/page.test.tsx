import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { QueryClient } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { AddonContext, CashActivitySearchRequest } from '@wealthfolio/addon-sdk';
import type { ComponentType } from 'react';

import enable from '../src/addon.tsx';
import { on, operation } from './operations.ts';
import {
	button,
	cellsOf,
	charge,
	choose,
	click,
	deferred,
	fakeSpending,
	FOOD,
	INFRA,
	layOut,
	memory,
	mount,
	newClient,
	NOW,
	stopLayingOut,
	table,
} from './page-kit.tsx';

beforeAll(layOut);
afterAll(stopLayingOut);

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
				'Spending is turned off in Wealthfolio. Turn it on in Settings → Spending tracker.',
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

describe('a read that fails when the data is already shown', () => {
	/** The client asks again, as it does when the window gets the focus. */
	const readAgain = (client: QueryClient) =>
		act(async () => {
			await client.refetchQueries();
			// The client tells its readers on the next tick.
			await new Promise((done) => setTimeout(done, 0));
		});

	test.each(['isEnabled', 'getCategories', 'searchCashActivities'] as const)(
		'%s: the table and the chosen row stay',
		async (call) => {
			let lost = false;
			const answering = fakeSpending() as unknown as Record<
				string,
				(...args: unknown[]) => Promise<unknown>
			>;
			const client = newClient();
			mount({
				client,
				spending: fakeSpending({
					[call]: async (...args: unknown[]) => {
						if (lost) throw new Error('lost');
						return answering[call]!(...args);
					},
				}),
			});
			await click(await button('Hosting'));
			lost = true;
			await readAgain(client);
			expect(
				client
					.getQueryCache()
					.findAll()
					.map((query) => query.state.status),
			).toContain('error');
			expect(screen.queryByRole('alert')).toBeNull();
			expect(screen.getByRole('table')).toBeDefined();
			expect(screen.getByRole('heading', { name: 'Hosting, EUR' })).toBeDefined();
		},
	);

	test('the storage: the category it gave before stays', async () => {
		let lost = false;
		const { storage } = memory('infra');
		const client = newClient();
		mount({
			client,
			storage: {
				...storage,
				get: async (key) => {
					if (lost) throw new Error('lost');
					return storage.get(key);
				},
			},
		});
		await table();
		lost = true;
		await readAgain(client);
		expect(screen.getByRole('table')).toBeDefined();
		expect(screen.getByRole('combobox', { name: 'Category' }).textContent).toBe('Infra');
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

describe('where the table is scrolled to', () => {
	// Wider than its box: the stub stands in for the layout happy-dom does not have.
	const WIDTH = 1500;
	beforeAll(() => {
		Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
			configurable: true,
			get: () => WIDTH,
		});
	});
	afterAll(() => void Reflect.deleteProperty(HTMLElement.prototype, 'scrollWidth'));

	const box = async () => (await table()).closest<HTMLElement>('.vs-scroll')!;

	test('it opens at its right end, at the latest months and the totals', async () => {
		mount();
		expect((await box()).scrollLeft).toBe(WIDTH);
	});

	test('a chosen row, an opened row and a refetch leave it where the reader has put it', async () => {
		let amount = '5';
		const client = newClient();
		mount({
			client,
			spending: fakeSpending({
				searchCashActivities: async () => ({
					items: [...INFRA, charge('Alpha Cloud', 'software', '2026-12-09', amount)],
				}),
			}),
		});
		const scroll = await box();
		scroll.scrollLeft = 40;
		await click(await button('Software'));
		expect(scroll.scrollLeft).toBe(40);
		await click(await button('Vendors of Software'));
		expect(scroll.scrollLeft).toBe(40);
		amount = '7';
		await act(() => client.refetchQueries());
		// The new data has reached the table.
		await waitFor(() => expect(cellsOf('Software')).toContain('7.00'));
		expect(await box()).toBe(scroll);
		expect(scroll.scrollLeft).toBe(40);
	});

	test('the table of another category opens at its right end too', async () => {
		mount();
		(await box()).scrollLeft = 40;
		await choose('Food');
		await screen.findByRole('rowheader', { name: 'Food' });
		expect((await box()).scrollLeft).toBe(WIDTH);
	});

	test('so does the table of a category seen before', async () => {
		mount();
		await box();
		await choose('Food');
		await screen.findByRole('rowheader', { name: 'Food' });
		(await box()).scrollLeft = 40;
		await choose('Infra');
		await button('Software');
		expect((await box()).scrollLeft).toBe(WIDTH);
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
		expect(screen.getByText('↑', { selector: '.vs-hint > span' }).className).toBe(
			'vs-mark vs-spike',
		);
		expect(screen.getByText('●').className).toBe('vs-mark vs-new');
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

	test('a usual number of payments with a half is told as both neighbours', async () => {
		// One payment in July and August, two in September and October: the median is 1.5.
		// November, the spike, has two payments of 10.
		const paid = { '07': [10], '08': [10], '09': [5, 5], '10': [5, 5], '11': [10, 10] };
		const items = Object.entries(paid).flatMap(([m, amounts]) =>
			amounts.map((amount) => charge('Alpha Cloud', 'software', `2026-${m}-05`, String(amount))),
		);
		mount({ spending: fakeSpending({ searchCashActivities: async () => ({ items }) }) });
		expect(await screen.findByText('2 payments, usually 1 or 2')).toBeDefined();
		expect(screen.queryByText(/payments, not/)).toBeNull();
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
