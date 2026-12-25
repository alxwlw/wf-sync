import { describe, expect, test } from 'bun:test';

import type {
	CashActivity,
	CashActivitySearchRequest,
	SpendCategory,
} from '@wealthfolio/addon-sdk';

import { familiesOf, type Family, loadOperations, type SpendingSource } from '../src/source.ts';

const category = (categoryId: string, path: string, name: string): SpendCategory => ({
	kind: 'expense',
	taxonomyId: 'spending_categories',
	categoryId,
	key: categoryId,
	name,
	path,
});

const idsOf = (categories: SpendCategory[]) =>
	familiesOf(categories).map((family) => [family.name, ...family.names.keys()]);

describe('familiesOf', () => {
	test('a family is a top category with its children', () => {
		const families = familiesOf([
			category('c1', 'Infra', 'Infra'),
			category('c2', 'Infra / Alpha Cloud', 'Alpha Cloud'),
			category('c3', 'Groceries', 'Groceries'),
		]);
		expect(families.map((family) => [family.id, family.name])).toEqual([
			['c1', 'Infra'],
			['c3', 'Groceries'],
		]);
		expect([...families[0]!.names]).toEqual([
			['c1', 'Infra'],
			['c2', 'Alpha Cloud'],
		]);
		expect([...families[1]!.names]).toEqual([['c3', 'Groceries']]);
	});

	test('a name with a slash is not a parent', () => {
		expect(
			idsOf([
				category('c1', 'Food', 'Food'),
				category('c2', 'Food / Out', 'Food / Out'),
				category('c3', 'Food / Out / Cafe', 'Cafe'),
			]),
		).toEqual([
			['Food', 'c1'],
			['Food / Out', 'c2', 'c3'],
		]);
	});

	test('a grandchild is in no family', () => {
		expect(
			idsOf([
				category('c1', 'Infra', 'Infra'),
				category('c2', 'Infra / Beta Host', 'Beta Host'),
				category('c3', 'Infra / Beta Host / Delta AI', 'Delta AI'),
			]),
		).toEqual([['Infra', 'c1', 'c2']]);
	});
});

const family: Family = {
	id: 'c1',
	name: 'Infra',
	names: new Map([
		['c1', 'Infra'],
		['c2', 'Alpha Cloud'],
	]),
};
const since = new Date('2025-11-01T00:00:00.000Z');

/** A source that answers the calls with pages of these sizes, in order. */
function paged(...sizes: number[]) {
	const requests: CashActivitySearchRequest[] = [];
	let served = 0;
	const source = {
		searchCashActivities: async (request: CashActivitySearchRequest) => {
			const size = sizes[requests.length];
			if (size === undefined) throw new Error('a request past the last page');
			requests.push(request);
			const items = Array.from({ length: size }, () => ({ id: `op-${served++}` }) as CashActivity);
			return { items, totalCount: 0 };
		},
	} as unknown as SpendingSource;
	return { source, requests };
}

const conditions = (offset: number) => ({
	categoryIds: ['c1', 'c2'],
	activityTypes: ['WITHDRAWAL'],
	startDate: '2025-11-01T00:00:00.000Z',
	limit: 1000,
	offset,
});

describe('loadOperations', () => {
	test('every page is read', async () => {
		const { source, requests } = paged(1000, 1000, 3);
		const operations = await loadOperations(source, family, since);
		expect(requests).toStrictEqual([conditions(0), conditions(1000), conditions(2000)] as never);
		expect(operations.map((operation) => operation.id)).toEqual(
			Array.from({ length: 2003 }, (_, i) => `op-${i}`),
		);
	});

	test('a page of exactly the limit is followed by one more request', async () => {
		const { source, requests } = paged(1000, 0);
		expect(await loadOperations(source, family, since)).toHaveLength(1000);
		expect(requests.map((request) => request.offset)).toEqual([0, 1000]);
	});
});
