/** The page of the addon: its states, the choice of a category, and what is chosen for the chart. */

import { toNumber } from '@alxwlw/wf-sync/spending';
import { skipToken, useQuery } from '@tanstack/react-query';
import type { StorageAPI } from '@wealthfolio/addon-sdk';
import {
	Button,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Skeleton,
	ToggleGroup,
	ToggleGroupItem,
} from '@wealthfolio/ui';
import { useState } from 'react';

import { useFormats } from './format.ts';
import { HintsCard } from './hints-card.tsx';
import { MonthChart } from './month-chart.tsx';
import { loadSince, type PageModel, pageModel, SHOWN_MONTHS } from './page-model.ts';
import { familiesOf, loadOperations, type SpendingSource } from './source.ts';
import { VendorTable } from './vendor-table.tsx';

// The id of the category chosen last, in the storage of the addon.
const CATEGORY_KEY = 'category';

function Loading() {
	return (
		<div role="status" aria-label="Loading" className="vs-loading">
			<Skeleton className="vs-skeleton" />
			<Skeleton className="vs-skeleton" />
		</div>
	);
}

function Failure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
	return (
		<div role="alert" className="vs-failure">
			<p>{error instanceof Error ? error.message : String(error)}</p>
			<Button variant="outline" size="sm" onClick={onRetry}>
				Try again
			</Button>
		</div>
	);
}

/** The hints, the chart and the table of one category. */
function Report({ model, category }: { model: PageModel; category: string }) {
	const { month } = useFormats();
	const [row, setRow] = useState<string>();
	const [picked, setPicked] = useState<string>();
	const currencies = model.groups.map((group) => group.currency);
	const currency = picked && currencies.includes(picked) ? picked : model.mainCurrency!;
	const group = model.groups.find((g) => g.currency === currency)!;
	const line = group.lines.flatMap((l) => [l, ...l.vendors]).find((l) => l.key === row);

	const choose = (of: string, key: string) => {
		setRow(key === row ? undefined : key);
		setPicked(of);
	};

	return (
		<>
			<HintsCard hints={model.hints} />
			<section className="vs-chart-section">
				<div className="vs-chart-head">
					{currencies.length > 1 && (
						<ToggleGroup
							aria-label="Currency"
							variant="outline"
							size="sm"
							value={[currency]}
							onValueChange={([next]) => {
								if (next === undefined) return;
								setPicked(next);
								setRow(undefined);
							}}
						>
							{currencies.map((c) => (
								<ToggleGroupItem key={c} value={c}>
									{c}
								</ToggleGroupItem>
							))}
						</ToggleGroup>
					)}
					<h2 className="vs-subtitle">
						{line?.label ?? category}, {currency}
					</h2>
				</div>
				<MonthChart
					currency={currency}
					data={(line ?? group.total).cells.map((cell) => ({
						month: month(cell.month),
						amount: cell.amount === undefined ? undefined : toNumber(cell.amount),
						usual: cell.usual,
					}))}
				/>
			</section>
			<VendorTable
				months={model.months}
				currentMonth={model.currentMonth}
				groups={model.groups}
				chosen={line?.key}
				onChoose={choose}
			/>
		</>
	);
}

export interface PageProps {
	api: { spending: SpendingSource; storage: StorageAPI };
	now?: () => Date;
}

export function Page({ api, now = () => new Date() }: PageProps) {
	// One moment for the request and for the model.
	const [today] = useState(now);
	const since = loadSince(today);
	const [picked, setPicked] = useState<string>();

	const spending = useQuery({
		queryKey: ['vendor-spending', 'enabled'],
		queryFn: () => api.spending.isEnabled(),
	});
	const categories = useQuery({
		queryKey: ['vendor-spending', 'categories'],
		queryFn: () => api.spending.getCategories('expense'),
	});
	// A storage that fails only forgets the choice. A failed read is not retried, so the page does
	// not wait for it; it is read again when the window gets the focus. A failure keeps what was
	// read before it. Nothing outlives the page: it writes there itself.
	const stored = useQuery({
		queryKey: ['vendor-spending', 'category'],
		queryFn: () => api.storage.get(CATEGORY_KEY),
		retry: false,
		gcTime: 0,
	});
	const families = familiesOf(categories.data ?? []);
	const family = families.find((f) => f.id === (picked ?? stored.data));
	const operations = useQuery({
		queryKey: ['vendor-spending', 'operations', family?.id, since.toISOString()],
		queryFn:
			family && spending.data ? () => loadOperations(api.spending, family, since) : skipToken,
	});

	const choose = (id: string) => {
		setPicked(id);
		api.storage.set(CATEGORY_KEY, id).catch(() => undefined);
	};

	const content = () => {
		if (spending.data === false) {
			return (
				<p>Spending is turned off in Wealthfolio. Turn it on in Settings → Spending tracker.</p>
			);
		}
		// The host reads again when the window gets the focus. A failure then leaves what is shown.
		const failed = [spending, categories, operations].filter(
			(query) => query.error !== null && query.data === undefined,
		);
		if (failed.length) {
			return (
				<Failure
					error={failed[0]!.error}
					onRetry={() => failed.forEach((query) => void query.refetch())}
				/>
			);
		}
		if (spending.isPending || categories.isPending) return <Loading />;
		if (picked === undefined && stored.isPending) return <Loading />;
		if (!family) return <p>Choose a category to see what each vendor costs.</p>;
		if (!operations.data) return <Loading />;
		const model = pageModel(operations.data, family, today);
		if (!model.groups.length) {
			return (
				<p>
					No charges in {family.name} in the last {SHOWN_MONTHS} months.
				</p>
			);
		}
		// Keyed, so that the chosen row and currency go with their category.
		return <Report key={family.id} model={model} category={family.name} />;
	};

	return (
		<div className="vs-page">
			<header className="vs-header">
				<h1 className="vs-title">Vendor spending</h1>
				{spending.data !== false && families.length > 0 && (
					<Select
						items={families.map((f) => ({ value: f.id, label: f.name }))}
						value={family?.id ?? null}
						onValueChange={(id) => choose(id as string)}
					>
						<SelectTrigger aria-label="Category" className="vs-category">
							<SelectValue placeholder="Choose a category" />
						</SelectTrigger>
						<SelectContent>
							{families.map((f) => (
								<SelectItem key={f.id} value={f.id}>
									{f.name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				)}
			</header>
			{content()}
		</div>
	);
}
