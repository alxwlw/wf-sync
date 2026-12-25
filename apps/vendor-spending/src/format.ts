/** How the page writes amounts and dates: with the formats the host is set to. */

import type { Dec } from '@alxwlw/wf-sync/spending';
import { useAmountFormatting, useDateFormatting } from '@wealthfolio/ui';

const TWO_DECIMALS = { minimumFractionDigits: 2, maximumFractionDigits: 2 };

export function useFormats() {
	const { formatAmount, formatDecimalAmount, formatCompactAmount } = useAmountFormatting();
	const { formatCalendarDate } = useDateFormatting();
	return {
		/** With the currency sign. */
		money: (value: Dec | number, currency: string) => formatAmount(value, currency),
		/** For a column of one currency: two decimals, no sign. */
		plain: (value: Dec | number, currency: string) =>
			formatDecimalAmount(value, currency, TWO_DECIMALS),
		tick: (value: number, currency: string) => formatCompactAmount(value, currency, false),
		/** A YYYY-MM month by its short name; January says the year too. */
		month: (month: string) =>
			formatCalendarDate(
				`${month}-01`,
				month.endsWith('-01') ? { month: 'short', year: 'numeric' } : { month: 'short' },
			),
		day: (date: string) => formatCalendarDate(date, { month: 'short', day: 'numeric' }),
	};
}
