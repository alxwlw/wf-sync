/** The months of one line as bars; a line of one vendor has its usual level over them. */

import {
	Bar,
	CartesianGrid,
	ChartContainer,
	ChartTooltip,
	ChartTooltipContent,
	ComposedChart,
	Line,
	XAxis,
	YAxis,
} from '@wealthfolio/ui/chart';

import { useFormats } from './format.ts';

export interface MonthPoint {
	month: string;
	/** Missing when the month has no charges. */
	amount?: number;
	/** Missing when the month has no level: the line breaks there. */
	usual?: number;
}

const SERIES = { amount: { label: 'Amount' }, usual: { label: 'Usual' } };

export function MonthChart({ currency, data }: { currency: string; data: MonthPoint[] }) {
	const { money, tick } = useFormats();
	return (
		<ChartContainer className="vs-chart" config={SERIES}>
			<ComposedChart data={data}>
				<CartesianGrid vertical={false} />
				<XAxis dataKey="month" tickLine={false} />
				<YAxis width={48} tickFormatter={(value: number) => tick(value, currency)} />
				<ChartTooltip
					content={
						<ChartTooltipContent
							formatter={(value, name) => `${String(name)}: ${money(Number(value), currency)}`}
						/>
					}
				/>
				<Bar dataKey="amount" name="Amount" fill="var(--chart-1)" isAnimationActive={false} />
				{data.some((point) => point.usual !== undefined) && (
					<Line
						dataKey="usual"
						name="Usual"
						stroke="var(--foreground)"
						strokeDasharray="4 3"
						// The dots take the dashes of the line unless told not to.
						dot={{ r: 2.5, fill: 'var(--foreground)', strokeDasharray: 'none' }}
						isAnimationActive={false}
					/>
				)}
			</ComposedChart>
		</ChartContainer>
	);
}
