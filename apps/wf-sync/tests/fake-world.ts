/** A world of tables for the tests: no sockets, no waiting. */

// `World` as a plugin gets it: from the SDK.
import type { World } from '../src/sdk.ts';
import type { ExchangeClient, ExchangeCredentials, WorldRequest } from '../src/world.ts';

/** The clock every fake world starts at. */
export const NOW = new Date('2028-01-15T12:00:00Z');

export type Handler = (req: Request, url: URL) => Response | Promise<Response>;

/** A server of a fake world: its answers, and what it was asked. A handler that throws is a network failure. */
export interface FakeServer {
	calls: { method: string; path: string; body: any }[];
	answer(req: Request): Promise<Response>;
}

export function fakeServer(handler: Handler): FakeServer {
	const calls: FakeServer['calls'] = [];
	return {
		calls,
		async answer(req) {
			const url = new URL(req.url);
			const text = req.method === 'GET' ? '' : await req.text();
			let body: any = text;
			try {
				body = text ? JSON.parse(text) : undefined;
			} catch {}
			calls.push({ method: req.method, path: url.pathname + url.search, body });
			return handler(
				new Request(req.url, { method: req.method, headers: req.headers, body: text || undefined }),
				url,
			);
		},
	};
}

/** A world of tables. Nothing in it waits: sleeping moves the clock. */
export class FakeWorld implements World {
	/** Now. A case may set it. */
	time: Date;
	/** Every pause, in ms. */
	readonly waits: number[] = [];
	/** Every exchange that was opened. */
	readonly opened: { id: string; credentials?: ExchangeCredentials }[] = [];
	private readonly servers: Record<string, FakeServer>;
	private readonly exchanges: Record<string, object | undefined>;

	constructor(
		options: {
			time?: Date;
			/** By host: { 'api.trongrid.io': server }. */
			servers?: Record<string, FakeServer>;
			/** By ccxt id. `undefined` is an exchange ccxt does not have. */
			exchanges?: Record<string, object | undefined>;
		} = {},
	) {
		this.time = new Date(options.time ?? NOW);
		this.servers = options.servers ?? {};
		this.exchanges = options.exchanges ?? {};
	}

	async fetch(url: string, init: WorldRequest): Promise<Response> {
		// `new Request` takes this; the real fetch does not.
		if (/^(GET|HEAD)$/i.test(init.method) && init.body !== undefined)
			throw new TypeError('fetch() request with GET/HEAD method cannot have body.');
		const server = this.servers[new URL(url).host];
		if (!server) throw new Error(`No server in the fake world for ${url}`);
		return server.answer(new Request(url, init));
	}

	now(): Date {
		return new Date(this.time);
	}

	/** Called as a pause starts: where a case acts in the middle of one. */
	beforeSleep?: (ms: number) => void;

	async sleep(ms: number): Promise<void> {
		this.beforeSleep?.(ms);
		this.waits.push(ms);
		this.time = new Date(this.time.getTime() + ms);
	}

	exchange(id: string, credentials?: ExchangeCredentials): ExchangeClient | undefined {
		if (!Object.hasOwn(this.exchanges, id))
			throw new Error(`No exchange '${id}' in the fake world`);
		const client = this.exchanges[id] as ExchangeClient | undefined;
		if (client) this.opened.push({ id, credentials });
		return client;
	}
}
