/** Requests of a World with a timeout, JSON handling and retries on 429/5xx/network errors. */

import type { World } from './world.ts';

type Network = Pick<World, 'fetch' | 'sleep'>;

export class HttpError extends Error {
	constructor(
		readonly status: number,
		readonly body: string,
		readonly url: string,
	) {
		super(`HTTP ${status} for ${url}: ${body.slice(0, 300)}`);
	}
}

/**
 * The longest `Retry-After` that is waited out: a server that names a day would stop the daemon for
 * a day. A longer one gets the answer back, and the next pass asks again.
 */
const MAX_RETRY_AFTER_S = 120;

export interface RequestOptions {
	method?: string;
	headers?: Record<string, string>;
	json?: unknown;
	timeoutMs?: number;
	retries?: number;
	/** Retry on 429 too (default true). Monobank's limiter is better served by waiting outside. */
	retryOn429?: boolean;
}

export async function request(
	world: Network,
	url: string,
	opts: RequestOptions = {},
): Promise<Response> {
	const { method = 'GET', json, timeoutMs = 30_000, retries = 2, retryOn429 = true } = opts;
	const headers: Record<string, string> = { 'user-agent': 'wf-sync/0.1', ...opts.headers };
	let body: string | undefined;
	if (json !== undefined) {
		headers['content-type'] = 'application/json';
		body = JSON.stringify(json);
	}
	let lastErr: unknown;
	for (let attempt = 0; attempt <= retries; attempt++) {
		try {
			const res = await world.fetch(url, { method, headers, body, timeoutMs });
			const retryable = res.status >= 500 || (res.status === 429 && retryOn429);
			if (retryable && attempt < retries) {
				const ra = Number(res.headers.get('retry-after'));
				const named = Number.isFinite(ra) && ra > 0;
				if (named && ra > MAX_RETRY_AFTER_S) return res;
				await world.sleep(named ? ra * 1000 : 1000 * 2 ** attempt);
				continue;
			}
			return res;
		} catch (e) {
			lastErr = e;
			if (attempt < retries) await world.sleep(1000 * 2 ** attempt);
		}
	}
	throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function requestJson<T = unknown>(
	world: Network,
	url: string,
	opts: RequestOptions = {},
): Promise<T> {
	const res = await request(world, url, opts);
	const text = await res.text();
	if (!res.ok) throw new HttpError(res.status, text, url);
	return (text ? JSON.parse(text) : undefined) as T;
}
