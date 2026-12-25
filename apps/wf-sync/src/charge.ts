/** A Wealthfolio record read as a charge. No I/O: the browser entry `spending.ts` imports it. */

import { abs } from './decimal.ts';
import { arr, path, str } from './json.ts';
import type { Money } from './models.ts';
import type { Charge } from './wealthfolio.ts';

export const SPENDING_TAXONOMY = 'spending_categories';

// Records already in Wealthfolio hold these names: never rename them.
export const ORIGINAL_AMOUNT = 'operationAmount';
export const ORIGINAL_CURRENCY = 'operationCurrency';

/** The amount in the currency of the operation, as toActivity stored it. */
export function originalOf(activity: unknown): Money | undefined {
	const amount = str(path(activity, 'metadata', ORIGINAL_AMOUNT));
	const currency = str(path(activity, 'metadata', ORIGINAL_CURRENCY));
	return amount === undefined || currency === undefined ? undefined : { amount, currency };
}

/** A row of the cash activity search as a charge. */
export function chargeOf(item: unknown): Charge {
	const assignment = arr(path(item, 'assignments')).find(
		(a) => path(a, 'taxonomyId') === SPENDING_TAXONOMY,
	);
	return {
		categoryId: str(path(assignment, 'categoryId')),
		date: (str(path(item, 'activityDate')) ?? '').slice(0, 10),
		charged: {
			amount: abs(str(path(item, 'amount')) ?? '0'),
			currency: str(path(item, 'currency')) ?? '?',
		},
		original: originalOf(item),
	};
}
