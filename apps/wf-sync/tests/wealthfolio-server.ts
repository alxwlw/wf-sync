/** A fake of the Wealthfolio server, for the tests of the HTTP client. */

import type { NewWfActivity } from '../src/wealthfolio-http.ts';
import { fakeServer } from './fake-world.ts';
import { json } from './helpers.ts';

/** Where the tests put this fake in their world. */
export const WEALTHFOLIO = 'http://wealthfolio.test';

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
		/** What GET /settings answers; PUT merges into it. */
		settings: { baseCurrency: 'USD' } as Record<string, unknown>,
		/** What /market-data/quotes/latest answers, by asset id. */
		latest: {} as Record<string, unknown>,
	};
	let n = 0;
	const server = fakeServer(async (req, url) => {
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
		if (p === '/settings' && req.method === 'GET') return json(db.settings);
		if (p === '/settings' && req.method === 'PUT') {
			Object.assign(db.settings, body);
			return json(db.settings);
		}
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
			const taken = new Set(db.activities.map((x) => x.idempotencyKey));
			for (const c of creates) {
				if (taken.has(c.idempotencyKey)) {
					// Same as the real server: the whole batch is rejected.
					return json({ code: 400, message: 'Duplicate activity detected' }, 400);
				}
				taken.add(c.idempotencyKey);
			}
			db.activities.push(...creates);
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
		if (p === '/spending/settings' && req.method === 'GET') return json(db.spending);
		if (p === '/spending/settings' && req.method === 'PUT') {
			Object.assign(db.spending, body);
			return json(db.spending);
		}
		if (p === '/spending/rules/upsert') return (db.rules.push(body), json(body));
		if (p === '/taxonomies/spending_categories') return json({ categories: db.categories });
		if (p === '/spending/cash-activities/search') {
			const { categoryIds, activityTypes, startDate, offset, limit } = body as any;
			// The real server upserts a rule by its id: the latest put wins, in the place of the first.
			const rules = [...new Map(db.rules.map((r) => [r.id, r])).values()];
			const items = db.activities.flatMap((a) => {
				if (!db.spending.accountIds.includes(a.accountId)) return [];
				if (!activityTypes.includes(a.activityType) || a.activityDate < startDate) return [];
				// The real server applies its rules when a record arrives; this fake does it here.
				const categoryId = rules.find((r) => new RegExp(r.pattern).test(a.notes ?? ''))?.categoryId;
				if (!categoryIds.includes(categoryId)) return [];
				const assignments = [{ taxonomyId: 'spending_categories', categoryId }];
				return [{ ...storedActivity(a), assignments }];
			});
			return json({ items: items.slice(offset, offset + limit) });
		}
		if (p === '/market-data/quotes/latest') return json(db.latest);
		if (p === '/market-data/sync') return new Response(null, { status: 200 });
		if (p.startsWith('/market-data/quotes/'))
			return (db.quotes.push(body), new Response(null, { status: 204 }));
		if (p.startsWith('/assets/pricing-mode/')) {
			const id = p.split('/').pop();
			db.modes.push({ id, ...(body as object) });
			const asset = db.assets.find((a) => a.id === id);
			if (asset) Object.assign(asset, body);
			return json({});
		}
		return json({ error: `unhandled ${req.method} ${p}` }, 404);
	});
	return { ...server, db };
}
