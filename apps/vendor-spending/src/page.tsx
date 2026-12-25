/** Temporary: a category and the number of its operations, to prove that the addon reads. */

import { useQuery } from '@tanstack/react-query';
import type { AddonContext } from '@wealthfolio/addon-sdk';
import { useState } from 'react';

import { familiesOf, type Family, loadOperations } from './source.ts';

const MONTHS_LOADED = 14;

/** The first day, in UTC, of the month `MONTHS_LOADED - 1` before the current one. */
function loadedSince(now: Date): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (MONTHS_LOADED - 1), 1));
}

function Count({ api, family }: { api: AddonContext['api']; family: Family }) {
	const operations = useQuery({
		queryKey: ['vendor-spending', 'operations', family.id],
		queryFn: () => loadOperations(api.spending, family, loadedSince(new Date())),
	});
	if (operations.error) return <p role="alert">{operations.error.message}</p>;
	if (!operations.data) return <p>Loading…</p>;
	return <p>{operations.data.length} operations</p>;
}

export function Page({ api }: { api: AddonContext['api'] }) {
	const [chosen, setChosen] = useState('');
	const categories = useQuery({
		queryKey: ['vendor-spending', 'categories'],
		queryFn: () => api.spending.getCategories('expense'),
	});
	const families = familiesOf(categories.data ?? []);
	const family = families.find((f) => f.id === chosen);

	return (
		<div>
			<h1>Vendor spending</h1>
			{categories.error && <p role="alert">{categories.error.message}</p>}
			<select
				aria-label="Category"
				value={chosen}
				onChange={(event) => setChosen(event.target.value)}
			>
				<option value="">Choose a category</option>
				{families.map((f) => (
					<option key={f.id} value={f.id}>
						{f.name}
					</option>
				))}
			</select>
			{family && <Count api={api} family={family} />}
		</div>
	);
}
