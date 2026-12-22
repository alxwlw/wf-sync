/** How wf-sync's own code reaches the network, the clock, pauses and exchanges: through this object. */

import type { Exchange } from 'ccxt';

/** What wf-sync cannot compute: the network, the clock, and time passing. */
export interface World {
	/** One attempt. Fails on a network error or after `timeoutMs`; any HTTP status is an answer. */
	fetch(url: string, init: WorldRequest): Promise<Response>;
	now(): Date;
	sleep(ms: number): Promise<void>;
	/** An exchange by its ccxt id, or undefined when ccxt has none. */
	exchange(id: string, credentials?: ExchangeCredentials): ExchangeClient | undefined;
}

export interface WorldRequest {
	method: string;
	headers: Record<string, string>;
	body?: string;
	timeoutMs: number;
}

export interface ExchangeCredentials {
	apiKey: string;
	secret: string;
	password?: string;
}

/** The part of a ccxt exchange wf-sync calls. Earn endpoints are not in ccxt's typings and are looked up by name. */
export type ExchangeClient = Pick<Exchange, 'fetchBalance' | 'fetchTickers'>;
