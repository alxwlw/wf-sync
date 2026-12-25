import { describe, expect, test } from 'bun:test';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AddonContext, CashActivitySearchRequest } from '@wealthfolio/addon-sdk';
import { createElement } from 'react';

import { Page } from '../src/page.tsx';

function mount(spending: object) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const api = { spending } as unknown as AddonContext['api'];
	render(createElement(QueryClientProvider, { client }, createElement(Page, { api })));
}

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
		fireEvent.change(screen.getByRole('combobox'), { target: { value: 'c1' } });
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
		fireEvent.change(screen.getByRole('combobox'), { target: { value: 'c1' } });
		expect((await screen.findByRole('alert')).textContent).toBe('no operations for you');
	});
});
