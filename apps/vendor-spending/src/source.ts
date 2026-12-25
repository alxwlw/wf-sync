/** Reading from Wealthfolio: the spending categories as families, and the operations of one. */

import type { AddonContext, CashActivity, SpendCategory } from '@wealthfolio/addon-sdk';

export type SpendingSource = Pick<
	AddonContext['api']['spending'],
	'isEnabled' | 'getCategories' | 'searchCashActivities'
>;

/** A top category with its children; `names` maps the id of each of them to its name. */
export interface Family {
	id: string;
	name: string;
	names: ReadonlyMap<string, string>;
}

// The server cuts a search page at this many rows, whatever the request asks for.
const PAGE_SIZE = 1000;

/** `path` is "Parent / Child", and a name may hold a slash itself: only an exact match is a child. */
export function familiesOf(categories: readonly SpendCategory[]): Family[] {
	return categories
		.filter((category) => category.path === category.name)
		.map((top) => ({
			id: top.categoryId,
			name: top.name,
			names: new Map(
				categories
					.filter((c) => c === top || c.path === `${top.path} / ${c.name}`)
					.map((c) => [c.categoryId, c.name]),
			),
		}));
}

export async function loadOperations(
	source: SpendingSource,
	family: Family,
	since: Date,
): Promise<CashActivity[]> {
	const categoryIds = [...family.names.keys()];
	const operations: CashActivity[] = [];
	for (let offset = 0; ; offset += PAGE_SIZE) {
		const { items } = await source.searchCashActivities({
			categoryIds,
			activityTypes: ['WITHDRAWAL'],
			startDate: since.toISOString(),
			limit: PAGE_SIZE,
			offset,
		});
		operations.push(...items);
		if (items.length < PAGE_SIZE) return operations;
	}
}
