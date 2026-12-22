/** Fakes and fixtures shared by the engine test files. */

import { join } from 'node:path';

import type { Config } from '../src/config.ts';
import { Connector } from '../src/connectors/base.ts';
import { type AccountData, HoldingsSnapshot, type SpendingRule } from '../src/models.ts';
import type { NewWfActivity } from '../src/wealthfolio.ts';
import { json, mockServer } from './helpers.ts';

/** An activity as Wealthfolio returns it: metadata is sent as a string and comes back as an object. */
export function storedActivity(activity: NewWfActivity): Record<string, unknown> {
	const { metadata } = activity;
	return { ...activity, metadata: metadata === undefined ? null : JSON.parse(metadata) };
}

/** In-memory fake of the parts of the Wealthfolio API wf-sync uses. */
export function fakeWealthfolio() {
	const db = {
		accounts: [] as any[],
		assets: [] as any[],
		snapshots: [] as any[],
		activities: [] as any[],
		quotes: [] as any[],
		modes: [] as any[],
		spending: { enabled: true, accountIds: ['enrolled-by-hand'] },
		rules: [] as any[],
		categories: [] as { id: string; name: string; parentId: string | null }[],
	};
	let n = 0;
	/** Set → the next bulk write holding a key with this prefix fails. */
	let failNextBulk: string | undefined;
	let failSpending = false;
	let loseNextAnswer = false;
	const server = mockServer(async (req, url) => {
		const p = url.pathname.replace('/api/v1', '');
		if (p === '/auth/status') return json({ requiresPassword: true });
		if (p === '/auth/login') {
			const { password } = (await req.json()) as any;
			if (password !== 'pw') return json({ error: 'bad' }, 401);
			return new Response(JSON.stringify({ authenticated: true }), {
				headers: {
					'set-cookie': 'wf_session=tok123; HttpOnly; Path=/',
					'content-type': 'application/json',
				},
			});
		}
		if (req.headers.get('authorization') !== 'Bearer tok123')
			return json({ error: 'unauthorized' }, 401);
		const body = req.method === 'GET' ? undefined : await req.json().catch(() => undefined);
		if (p === '/accounts' && req.method === 'GET') return json(db.accounts);
		if (p === '/accounts' && req.method === 'POST') {
			const a = { id: `acc${++n}`, ...(body as object) };
			db.accounts.push(a);
			return json(a);
		}
		if (p === '/assets' && req.method === 'GET') return json(db.assets);
		if (p === '/assets' && req.method === 'POST') {
			const a = { id: `asset${++n}`, ...(body as object) };
			db.assets.push(a);
			return json(a);
		}
		if (p === '/snapshots') return (db.snapshots.push(body), new Response(null, { status: 200 }));
		if (p === '/activities/bulk') {
			const creates = (body as any).creates as any[];
			const fail = failNextBulk;
			if (fail !== undefined && creates.some((c) => c.idempotencyKey.startsWith(fail))) {
				failNextBulk = undefined;
				return json({ code: 500, message: 'database is locked' }, 500);
			}
			for (const c of creates) {
				if (db.activities.some((x) => x.idempotencyKey === c.idempotencyKey)) {
					// Same as the real server: the whole batch is rejected.
					return json({ code: 400, message: 'Duplicate activity detected' }, 400);
				}
			}
			db.activities.push(...creates);
			if (loseNextAnswer) {
				loseNextAnswer = false;
				return json({ code: 504, message: 'Gateway timeout' }, 504);
			}
			return json({ created: creates, updated: [], deleted: [], errors: [] });
		}
		if (p === '/activities/search') {
			const { page, pageSize, accountIdFilter } = body as any;
			const rows = db.activities.filter((x) => x.accountId === accountIdFilter);
			return json({
				data: rows.slice(page * pageSize, (page + 1) * pageSize),
				meta: { totalRowCount: rows.length },
			});
		}
		if (p.startsWith('/spending/') && failSpending) return json({ message: 'no such route' }, 404);
		if (p === '/spending/settings' && req.method === 'GET') return json(db.spending);
		if (p === '/spending/settings' && req.method === 'PUT') {
			Object.assign(db.spending, body);
			return json(db.spending);
		}
		if (p === '/spending/rules/upsert') return (db.rules.push(body), json(body));
		if (p === '/taxonomies/spending_categories') return json({ categories: db.categories });
		if (p === '/spending/cash-activities/search') {
			const { categoryIds, activityTypes, startDate, offset, limit } = body as any;
			const items = db.activities.flatMap((a) => {
				if (!db.spending.accountIds.includes(a.accountId)) return [];
				if (!activityTypes.includes(a.activityType) || a.activityDate < startDate) return [];
				// The real server applies its rules when a record arrives; this fake does it here.
				const categoryId = db.rules.find((r) =>
					new RegExp(r.pattern).test(a.notes ?? ''),
				)?.categoryId;
				if (!categoryIds.includes(categoryId)) return [];
				const assignments = [{ taxonomyId: 'spending_categories', categoryId }];
				return [{ ...storedActivity(a), assignments }];
			});
			return json({ items: items.slice(offset, offset + limit) });
		}
		if (p === '/market-data/quotes/latest') return json({});
		if (p === '/market-data/sync') return new Response(null, { status: 200 });
		if (p.startsWith('/market-data/quotes/'))
			return (db.quotes.push(body), new Response(null, { status: 204 }));
		if (p.startsWith('/assets/pricing-mode/'))
			return (db.modes.push({ id: p.split('/').pop(), ...(body as object) }), json({}));
		return json({ error: `unhandled ${req.method} ${p}` }, 404);
	});
	return {
		...server,
		db,
		failBulkOnce: (accountKey?: string) =>
			(failNextBulk = accountKey === undefined ? 'wfsync:' : `wfsync:${accountKey}:`),
		/** The next bulk write is stored, but its answer never arrives. */
		loseAnswerOnce: () => (loseNextAnswer = true),
		failSpending: (fail: boolean) => (failSpending = fail),
	};
}

/** Fake of DefiLlama's price endpoint. */
export function fakeLlama() {
	return mockServer((_req, url) => {
		const ids = url.pathname.split('/').pop()!.split(',');
		const coins: Record<string, any> = {};
		for (const id of ids) {
			if (id === 'coingecko:bitcoin')
				coins[id] = { price: 100000, symbol: 'BTC', confidence: 0.99 };
			if (id === 'solana:MintJTO') coins[id] = { price: 2, symbol: 'JTO', confidence: 0.99 };
		}
		return json({ coins });
	});
}

export class StaticConnector extends Connector {
	accounts: AccountData[] = [];
	synced = 0;
	async fetch() {
		return structuredClone(this.accounts).map((a) => {
			if (a.holdings) {
				const h = new HoldingsSnapshot();
				h.positions = a.holdings.positions;
				h.cash = a.holdings.cash;
				a.holdings = h;
			}
			a.transactions = a.transactions?.map((t) => ({ ...t, time: new Date(t.time) }));
			return a;
		});
	}
	override onSynced() {
		this.synced++;
	}
}

export class CategorizingConnector extends StaticConnector {
	rules: SpendingRule[] = [{ id: 'r1', name: 'One', pattern: 'x$', categoryId: 'cat_groceries' }];
	override spendingRules() {
		return this.rules;
	}
}

export function makeConfig(url: string, dir: string): Config {
	return {
		wealthfolioUrl: url,
		wealthfolioPassword: 'pw',
		baseCurrency: 'USD',
		intervalMinutes: 60,
		stateFile: join(dir, 'state.json'),
		minValueUsd: 1,
		stablecoinsAsCash: true,
		pricing: { manualSymbols: [], exchanges: [] },
		connectors: [],
	};
}

/** The clock the engine tests run at. */
export const NOW = new Date('2028-01-15T12:00:00Z');
