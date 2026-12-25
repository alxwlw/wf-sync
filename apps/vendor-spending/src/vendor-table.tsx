/** The table "vendor × month", grouped by currency. A row of several vendors opens into them. */

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@wealthfolio/ui';
import { useLayoutEffect, useRef, useState } from 'react';

import { useFormats } from './format.ts';
import type { CurrencyGroup, Line, TableLine } from './page-model.ts';

interface Choice {
	/** The key of the row chosen for the chart. */
	chosen?: string;
	onChoose: (currency: string, key: string) => void;
}

function Figures({ line, currency }: { line: Line; currency: string }) {
	const { plain } = useFormats();
	return (
		<>
			{line.cells.map(({ month, amount, spike }) => (
				<TableCell key={month} className="vs-num">
					{spike && (
						<span role="img" aria-label="above usual" className="vs-spike">
							↑
						</span>
					)}
					{amount === undefined ? '–' : plain(amount, currency)}
				</TableCell>
			))}
			<TableCell className="vs-num vs-total">{plain(line.total, currency)}</TableCell>
			<TableCell className="vs-num">
				{line.average === undefined ? '–' : plain(line.average, currency)}
			</TableCell>
		</>
	);
}

function LineName({ line, currency, chosen, onChoose }: Choice & { line: Line; currency: string }) {
	return (
		<button
			type="button"
			className="vs-row"
			aria-pressed={line.key === chosen}
			onClick={() => onChoose(currency, line.key)}
		>
			{line.label}
		</button>
	);
}

function RowLines({ line, ...choice }: Choice & { line: TableLine; currency: string }) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<TableRow>
				<TableHead scope="row" className="vs-name">
					<span className="vs-label">
						{line.vendors.length ? (
							<button
								type="button"
								className="vs-expand"
								aria-expanded={open}
								aria-label={`Vendors of ${line.label}`}
								onClick={() => setOpen(!open)}
							>
								{open ? '▾' : '▸'}
							</button>
						) : (
							<span className="vs-expand" />
						)}
						<LineName line={line} {...choice} />
					</span>
				</TableHead>
				<Figures line={line} currency={choice.currency} />
			</TableRow>
			{open &&
				line.vendors.map((vendor) => (
					<TableRow key={vendor.key} className="vs-vendor">
						<TableHead scope="row" className="vs-name">
							<span className="vs-label">
								<span className="vs-expand" />
								<LineName line={vendor} {...choice} />
							</span>
						</TableHead>
						<Figures line={vendor} currency={choice.currency} />
					</TableRow>
				))}
		</>
	);
}

interface VendorTableProps extends Choice {
	months: readonly string[];
	currentMonth: string;
	groups: readonly CurrencyGroup[];
}

export function VendorTable({ months, currentMonth, groups, ...choice }: VendorTableProps) {
	const { month: monthName } = useFormats();
	const box = useRef<HTMLDivElement>(null);
	// Opens at the right end, where the latest months and the sums are. Once: another category is
	// another table, and nothing else may move what the reader has scrolled to.
	useLayoutEffect(() => {
		const scroll = box.current!.querySelector('.vs-scroll')!;
		scroll.scrollLeft = scroll.scrollWidth;
	}, []);
	return (
		<div ref={box}>
			<Table containerClassName="vs-scroll" className="vs-table">
				<TableHeader>
					<TableRow>
						<TableHead scope="col" className="vs-name">
							<span className="vs-hidden">Vendor</span>
						</TableHead>
						{months.map((month) => (
							<TableHead key={month} scope="col" className="vs-num">
								{monthName(month)}
								{month === currentMonth && '*'}
							</TableHead>
						))}
						<TableHead scope="col" className="vs-num">
							Total
						</TableHead>
						<TableHead scope="col" className="vs-num">
							Avg
						</TableHead>
					</TableRow>
				</TableHeader>
				{groups.map(({ currency, lines, total }) => (
					<TableBody key={currency}>
						<TableRow className="vs-group">
							<TableHead scope="rowgroup" className="vs-name">
								{currency}
							</TableHead>
							<TableCell colSpan={months.length + 2} />
						</TableRow>
						{lines.map((line) => (
							<RowLines key={line.key} line={line} currency={currency} {...choice} />
						))}
						<TableRow className="vs-sum">
							<TableHead scope="row" className="vs-name">
								{total.label} {currency}
							</TableHead>
							<Figures line={total} currency={currency} />
						</TableRow>
					</TableBody>
				))}
			</Table>
			<p className="vs-muted vs-note">* month is not over</p>
		</div>
	);
}
