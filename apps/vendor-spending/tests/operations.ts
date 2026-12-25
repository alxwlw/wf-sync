import type { CashActivity } from '@wealthfolio/addon-sdk';

import type { Family } from '../src/source.ts';

export const infra: Family = {
	id: 'infra',
	name: 'Infra',
	names: new Map([
		['infra', 'Infra'],
		['software', 'Software'],
		['cloud', 'Alpha Cloud'],
	]),
};

const TIME = '2026-12-01T00:00:00+00:00';

let built = 0;

/** A withdrawal with the fields a test names; `category` files it under that spending category. */
export function operation({
	category,
	...fields
}: Partial<CashActivity> & { category?: string } = {}): CashActivity {
	const id = `op-${++built}`;
	return {
		id,
		accountId: 'account',
		activityType: 'WITHDRAWAL',
		status: 'POSTED',
		activityDate: TIME,
		amount: '1',
		currency: 'UAH',
		isUserModified: false,
		needsReview: false,
		createdAt: TIME,
		updatedAt: TIME,
		cashFlowBucket: 'spending',
		assignments:
			category === undefined
				? []
				: [
						{
							id: `assignment-${id}`,
							activityId: id,
							taxonomyId: 'spending_categories',
							categoryId: category,
							weight: 10000,
							source: 'manual',
							createdAt: TIME,
							updatedAt: TIME,
						},
					],
		splits: [],
		netAmount: -1,
		...fields,
	};
}

/** The timestamp Wealthfolio keeps for a day given as YYYY-MM-DD. */
export const on = (day: string) => `${day}T12:00:00+00:00`;
