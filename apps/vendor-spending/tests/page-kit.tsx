/** What the tests of the page share: a fake Wealthfolio with invented charges, and the steps. */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, type RenderResult, screen } from '@testing-library/react';
import type {
	CashActivity,
	CashActivitySearchRequest,
	SpendCategory,
	StorageAPI,
} from '@wealthfolio/addon-sdk';

import { Page, type PageProps } from '../src/page.tsx';
import type { SpendingSource } from '../src/source.ts';
import { on, operation } from './operations.ts';

export const NOW = new Date('2026-12-20T12:00:00Z');

/** happy-dom lays nothing out, and the chart draws only into a box with a size. */
const BOX = { clientWidth: 600, clientHeight: 240 };

export function layOut() {
	for (const [name, value] of Object.entries(BOX)) {
		Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value });
	}
}

export function stopLayingOut() {
	for (const name of Object.keys(BOX)) Reflect.deleteProperty(HTMLElement.prototype, name);
}

export const category = (categoryId: string, name: string, path = name) =>
	({ categoryId, name, path }) as SpendCategory;

export const CATEGORIES = [
	category('infra', 'Infra'),
	category('software', 'Software', 'Infra / Software'),
	category('hosting', 'Hosting', 'Infra / Hosting'),
	category('food', 'Food'),
];

export const charge = (
	name: string,
	filed: string,
	day: string,
	amount: string,
	currency = 'USD',
) =>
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
export const INFRA = [
	...['01', '06', '07', '08', '09', '10', '11'].map((m) =>
		charge('Alpha Cloud', 'software', `2026-${m}-05`, '20'),
	),
	charge('Delta AI', 'software', '2026-11-13', '12'),
	...['08', '09', '10', '11', '11', '11', '12'].map((m) =>
		charge('Beta Host', 'hosting', `2026-${m}-07`, '32', 'EUR'),
	),
];

export const FOOD = [charge('Delta AI', 'food', '2026-12-02', '5')];

export function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

export function fakeSpending(over: Partial<Record<keyof SpendingSource, unknown>> = {}) {
	return {
		isEnabled: async () => true,
		getCategories: async () => CATEGORIES,
		searchCashActivities: async ({ categoryIds }: CashActivitySearchRequest) => ({
			items: categoryIds!.includes('infra') ? INFRA : FOOD,
		}),
		...over,
	} as unknown as SpendingSource;
}

export function memory(chosen?: string) {
	const values = new Map(chosen === undefined ? [] : [['category', chosen]]);
	const storage: StorageAPI = {
		get: async (key) => values.get(key) ?? null,
		set: async (key, value) => void values.set(key, value),
		delete: async (key) => void values.delete(key),
	};
	return { values, storage };
}

export const newClient = (staleTime = 0) =>
	new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } });

export function mount({
	spending = fakeSpending(),
	storage = memory('infra').storage,
	client = newClient(),
	now = () => NOW,
}: Partial<PageProps['api']> & { client?: QueryClient; now?: () => Date } = {}): RenderResult {
	return render(
		<QueryClientProvider client={client}>
			<Page api={{ spending, storage }} now={now} />
		</QueryClientProvider>,
	);
}

export const click = (element: HTMLElement) =>
	act(async () => {
		fireEvent.click(element);
	});

export async function choose(name: string) {
	await click(await screen.findByRole('combobox', { name: 'Category' }));
	const option = await screen.findByRole('option', { name });
	// The list takes a click only on the highlighted item, or from a finger.
	await act(async () => {
		fireEvent.pointerDown(option, { pointerType: 'touch' });
		fireEvent.click(option);
	});
}

export const button = (name: string) => screen.findByRole('button', { name });
export const table = () => screen.findByRole('table');

/** The texts of the cells of the table row whose name starts with `name`. */
export function cellsOf(name: string) {
	const header = screen
		.getAllByRole('rowheader')
		.find((th) => th.textContent!.replace(/^[▸▾]/, '') === name)!;
	return [...header.closest('tr')!.children].slice(1).map((cell) => cell.textContent);
}
