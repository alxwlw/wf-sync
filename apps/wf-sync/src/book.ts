/** The book of operations: what wf-sync keeps about the money it has written. */

import type { Dec } from './decimal.ts';

/** What wf-sync has written to one Wealthfolio account. */
export interface Book {
	balance: Dec;
	/** Operation id → unix seconds of the last pass in which the source returned it. */
	ids: Record<string, number>;
	/** Number of the next adjustment. A retry after a failed pass gets the same one. */
	nextAdjustment: number;
}
