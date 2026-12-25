/** How the page writes amounts and dates: with the formats the host is set to. */

import type { Dec } from '@alxwlw/wf-sync/spending';
import { useAmountFormatting, useDateFormatting } from '@wealthfolio/ui';

const TWO_DECIMALS = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
// The ticks are round numbers: every decimal they have is printed, and no other.
const COMPACT = { notation: 'compact', maximumFractionDigits: 8 } as const;

export function useFormats() {
	const { formatAmount, formatDecimalAmount, currencyLocale } = useAmountFormatting();
	const { formatCalendarDate } = useDateFormatting();
	return {
		/** With the currency sign. */
		money: (value: Dec | number, currency: string) => formatAmount(value, currency),
		/** For a column of one currency: two decimals, no sign. */
		plain: (value: Dec | number, currency: string) =>
			formatDecimalAmount(value, currency, TWO_DECIMALS),
		/** A tick of an axis: compact from a thousand up, and with the decimals that tell ticks apart. */
		tick: (value: number, currency: string) =>
			new Intl.NumberFormat(currencyLocale(currency), COMPACT).format(value),
		/** A YYYY-MM month by its short name; January says the year too. */
		month: (month: string) =>
			formatCalendarDate(
				`${month}-01`,
				month.endsWith('-01') ? { month: 'short', year: 'numeric' } : { month: 'short' },
			),
		day: (date: string) => formatCalendarDate(date, { month: 'short', day: 'numeric' }),
	};
}
