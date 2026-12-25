import { describe, expect, test } from 'bun:test';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AddonContext, CashActivitySearchRequest } from '@wealthfolio/addon-sdk';
import { type ComponentType, createElement } from 'react';

import enable from '../src/addon.tsx';
import { Page } from '../src/page.tsx';

function mount(spending: object) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const api = { spending } as unknown as AddonContext['api'];
	render(createElement(QueryClientProvider, { client }, createElement(Page, { api })));
	return client;
}

const choose = (value: string) =>
	fireEvent.change(screen.getByRole('combobox'), { target: { value } });

const category = (categoryId: string, name: string) => ({ categoryId, name, path: name });

describe('Page', () => {
	test('the chosen category shows how many operations it has', async () => {
		const kinds: unknown[] = [];
		const requests: CashActivitySearchRequest[] = [];
		mount({
			getCategories: async (kind: unknown) => {
				kinds.push(kind);
				return [category('c1', 'Infra'), category('c2', 'Groceries')];
			},
			searchCashActivities: async (request: CashActivitySearchRequest) => {
				requests.push(request);
				return { items: [{ id: 'a' }, { id: 'b' }] };
			},
		});
		await screen.findByRole('option', { name: 'Infra' });
		expect(requests).toEqual([]);
		choose('c1');
		expect(await screen.findByText('2 operations')).toBeDefined();
		expect(kinds).toEqual(['expense']);
		expect(requests.map((request) => request.categoryIds)).toEqual([['c1']]);
		const now = new Date();
		expect(requests[0]!.startDate).toBe(
			new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 13, 1)).toISOString(),
		);
	});

	test('a failed read of the categories is shown', async () => {
		mount({
			getCategories: async () => {
				throw new Error('denied');
			},
		});
		expect((await screen.findByRole('alert')).textContent).toBe('denied');
	});

	test('a failed read of the operations is shown', async () => {
		mount({
			getCategories: async () => [category('c1', 'Infra')],
			searchCashActivities: async () => {
				throw new Error('no operations for you');
			},
		});
		await screen.findByRole('option', { name: 'Infra' });
		choose('c1');
		expect((await screen.findByRole('alert')).textContent).toBe('no operations for you');
	});

	test('each category has its own count, cached under the addon keys', async () => {
		const client = mount({
			getCategories: async () => [category('c1', 'Infra'), category('c2', 'Groceries')],
			searchCashActivities: async ({ categoryIds }: CashActivitySearchRequest) => ({
				items: categoryIds![0] === 'c1' ? [{ id: 'a' }, { id: 'b' }] : [{ id: 'c' }],
			}),
		});
		await screen.findByRole('option', { name: 'Infra' });
		choose('c1');
		expect(screen.getByText('Loading…')).toBeDefined();
		expect(await screen.findByText('2 operations')).toBeDefined();
		choose('c2');
		expect(await screen.findByText('1 operations')).toBeDefined();
		expect(
			client
				.getQueryCache()
				.getAll()
				.map((query) => query.queryKey),
		).toEqual([
			['vendor-spending', 'categories'],
			['vendor-spending', 'operations', 'c1'],
			['vendor-spending', 'operations', 'c2'],
		]);
	});
});

describe('the route component', () => {
	test('shows the page with the context of the addon, and nothing once it is disabled', async () => {
		let Route: ComponentType | undefined;
		let disable = () => {};
		const client = new QueryClient();
		void enable({
			router: { add: (route: { component: ComponentType }) => (Route = route.component) },
			onDisable: (callback: () => void) => (disable = callback),
			api: {
				query: { getClient: () => client },
				spending: { getCategories: async () => [category('c1', 'Infra')] },
			},
		} as unknown as AddonContext);
		const shown = render(createElement(Route!));
		expect(await screen.findByRole('option', { name: 'Infra' })).toBeDefined();
		shown.unmount();
		disable();
		expect(render(createElement(Route!)).container.innerHTML).toBe('');
	});
});
