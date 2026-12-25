/**
 * The calculation behind `wf-sync report`, for code that runs in a browser: the entry
 * `@alxwlw/wf-sync/spending`. Nothing reachable from here may use Bun, Node or the network.
 */

export { chargeOf } from './charge.ts';
export { add, type Dec, toNumber } from './decimal.ts';
export type { Money } from './models.ts';
export {
	countedAmount,
	type CountedCharge,
	monthsBefore,
	monthsBetween,
	type SpendingRow,
	spendingRows,
	totalRow,
} from './spending-table.ts';
export type { Charge } from './wealthfolio.ts';
