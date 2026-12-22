import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from 'bun:test';

import type { Config } from '../src/config.ts';
import { Connector } from '../src/connectors/base.ts';
import { SyncEngine } from '../src/engine.ts';
import { createLogger } from '../src/log.ts';
import { type AccountData, HoldingsSnapshot } from '../src/models.ts';
import { State } from '../src/state.ts';
import { WealthfolioClient } from '../src/wealthfolio-http.ts';
import {
	CategorizingConnector,
	fakeLlama,
	makeConfig,
	NOW,
	StaticConnector,
} from './engine-fakes.ts';
import { ctx } from './helpers.ts';
import { fakeWealthfolio } from './wealthfolio-server.ts';

describe('state commits', () => {
	const wf = fakeWealthfolio();
	const llama = fakeLlama();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-commits-'));
	const config = makeConfig(wf.url, dir);
	const log = createLogger('test');
	const client = new WealthfolioClient(wf.url, 'pw', log);

	beforeAll(() => {
		setSystemTime(NOW);
		process.env.WF_SYNC_LLAMA_URL = llama.url;
	});
	afterAll(() => {
		setSystemTime();
		wf.stop();
		llama.stop();
		delete process.env.WF_SYNC_LLAMA_URL;
		rmSync(dir, { recursive: true, force: true });
	});

	const own = (name: string) => {
		const stateFile = join(dir, `commit-${name}.json`);
		return { cfg: { ...config, stateFile }, state: new State(stateFile), stateFile };
	};
	const engine = (cfg: Config, state: State) => new SyncEngine(cfg, state, client, log);
	const cash = (key: string): AccountData => ({
		key,
		name: key,
		currency: 'USD',
		accountType: 'CASH',
		holdings: Object.assign(new HoldingsSnapshot(), { cash: { USD: '1' } }),
	});
	const card = (key: string): AccountData => ({
		key,
		name: key,
		currency: 'UAH',
		accountType: 'CASH',
		transactions: [
			{
				id: `${key}-1`,
				time: new Date('2028-01-14T10:00:00Z'),
				amount: '-5',
				currency: 'UAH',
				balanceAfter: '95',
			},
		],
	});
	const stamp = Math.floor(NOW.getTime() / 1000);

	/** Stores something of its own and then fails. */
	class Rotating extends Connector {
		async fetch(): Promise<AccountData[]> {
			this.stored('token', () => 'fresh');
			throw new Error('boom');
		}
	}

	test('one save per connector pass', async () => {
		const { cfg, state } = own('count');
		const connectors = ['count-a', 'count-b'].map((id) => {
			const c = new StaticConnector(id, 'x', undefined, {}, ctx());
			c.accounts = [cash(id)];
			return c;
		});
		const save = spyOn(state, 'save');

		const summary = await engine(cfg, state).run(connectors);

		expect(summary.ok).toEqual(['count-a', 'count-b']);
		expect(save).toHaveBeenCalledTimes(2);
	});

	test('what a connector stored survives its own failed fetch', async () => {
		const { cfg, state, stateFile } = own('failed-fetch');

		await engine(cfg, state).run([
			new Rotating('p', 'x', undefined, {}, ctx(state.connector('p'))),
		]);

		expect(new State(stateFile).connector('p').token).toBe('fresh');
	});

	test('a dry run saves nothing, a failed fetch included', async () => {
		const { cfg, state, stateFile } = own('dry-failed');

		await engine(cfg, state).run(
			[new Rotating('p', 'x', undefined, {}, ctx(state.connector('p')))],
			{ dryRun: true },
		);

		expect(existsSync(stateFile)).toBe(false);
	});

	test('an asset switched to MANUAL stays switched when no connector ran', async () => {
		const { cfg, state, stateFile } = own('audit');
		state.assets.OBSCURE = { id: 'obscure', mode: 'MARKET', createdAt: 0 };

		await engine(cfg, state).run([]);

		expect(new State(stateFile).assets.OBSCURE?.mode).toBe('MANUAL');
	});

	test('an audit that switches nothing saves nothing', async () => {
		const { cfg, state } = own('audit-quoted');
		state.assets.QUOTED = { id: 'quoted', mode: 'MARKET', createdAt: 0 };
		const latest = spyOn(client, 'lastQuotes').mockResolvedValue(new Map([['quoted', NOW]]));
		const save = spyOn(state, 'save');

		try {
			await engine(cfg, state).run([]);
		} finally {
			latest.mockRestore();
		}

		expect(save).not.toHaveBeenCalled();
	});

	test('an asset Wealthfolio already has under the symbol is used, in its mode', async () => {
		const { cfg, state } = own('held-asset');
		const account = cash('held-card');
		account.holdings!.positions = [{ symbol: 'XYZ', quantity: '2' }];
		const c = new StaticConnector('held', 'x', undefined, {}, ctx());
		c.accounts = [account];
		const assets = spyOn(client, 'assets').mockResolvedValue([
			{ id: 'other', symbol: 'ABC', mode: 'MARKET' },
			{ id: 'held', symbol: 'XYZ', mode: 'MANUAL' },
		]);
		const create = spyOn(client, 'createAsset');

		try {
			await engine(cfg, state).run([c]);
			expect(create).not.toHaveBeenCalled();
		} finally {
			assets.mockRestore();
			create.mockRestore();
		}

		expect(state.assets.XYZ).toEqual({ id: 'held', mode: 'MANUAL', createdAt: NOW.getTime() });
	});

	test.each([
		[true, ['Wealthfolio had no base currency; set it to USD (base_currency in config)']],
		[false, []],
	])('a base currency set by this pass (%p) is announced', async (wasSet, warnings) => {
		const { cfg, state } = own(`currency-${wasSet}`);
		const ensure = spyOn(client, 'ensureBaseCurrency').mockResolvedValue(wasSet);
		const warn = spyOn(log, 'warn');

		try {
			await engine(cfg, state).run([]);
			expect(warn.mock.calls.map((call) => call[0])).toEqual(warnings);
		} finally {
			ensure.mockRestore();
			warn.mockRestore();
		}
	});

	test('a market quote older than four days is warned about, with its time', async () => {
		const { cfg, state } = own('stale');
		state.assets.OLD = { id: 'old', mode: 'MARKET', createdAt: 0 };
		state.assets.EDGE = { id: 'edge', mode: 'MARKET', createdAt: 0 };
		const fourDaysAgo = NOW.getTime() - 4 * 86_400_000;
		const latest = spyOn(client, 'lastQuotes').mockResolvedValue(
			new Map([
				['old', new Date(fourDaysAgo - 1)],
				['edge', new Date(fourDaysAgo)],
			]),
		);
		const warn = spyOn(log, 'warn');

		try {
			await engine(cfg, state).run([]);
			expect(warn.mock.calls.map((call) => call[0])).toEqual([
				'OLD: last market quote is from 2028-01-11T11:59:59.999Z; check Wealthfolio market data',
			]);
		} finally {
			latest.mockRestore();
			warn.mockRestore();
		}
	});

	test("the engine leaves the connector's state alone", async () => {
		const { cfg, state, stateFile } = own('places');
		const c = new CategorizingConnector(
			'places',
			'x',
			undefined,
			{},
			ctx(state.connector('places')),
		);
		c.accounts = [card('places-card')];

		await engine(cfg, state).run([c]);

		const saved = new State(stateFile);
		const accountId = saved.accounts['places-card']!;
		expect(saved.connector('places')).toEqual({});
		expect(saved.books).toEqual({
			'places-card': { ids: { 'places-card-1': stamp }, balance: '95', nextAdjustment: 1 },
		});
		expect(saved.spending).toEqual({
			accounts: { [accountId]: true },
			rules: { places: String(Bun.hash(JSON.stringify(c.rules))) },
		});
	});

	test('a failed first import leaves no book behind', async () => {
		const { cfg, state, stateFile } = own('no-book');
		const c = new StaticConnector('no-book', 'x', undefined, {}, ctx());
		c.accounts = [card('no-book-card')];
		wf.failBulkOnce();

		const summary = await engine(cfg, state).run([c]);

		expect(summary.failed.map((f) => f.id)).toEqual(['no-book']);
		expect(existsSync(stateFile)).toBe(true);
		expect(new State(stateFile).books).toStrictEqual({});
	});

	test('a failed write keeps the books of the accounts written before it', async () => {
		const { cfg, state, stateFile } = own('half');
		const c = new StaticConnector('half', 'x', undefined, {}, ctx());
		c.accounts = [card('half-first'), card('half-second')];
		wf.failBulkOnce('half-second');

		const summary = await engine(cfg, state).run([c]);

		expect(summary.failed.map((f) => f.id)).toEqual(['half']);
		expect(existsSync(stateFile)).toBe(true);
		expect(new State(stateFile).books).toStrictEqual({
			'half-first': { ids: { 'half-first-1': stamp }, balance: '95', nextAdjustment: 1 },
		});
	});

	test("a pass keeps the book's adjustment number", async () => {
		const { cfg, stateFile } = own('number');
		writeFileSync(
			stateFile,
			JSON.stringify({
				version: 2,
				books: { 'number-card': { ids: {}, balance: '100', nextAdjustment: 7 } },
			}),
		);
		const c = new StaticConnector('number', 'x', undefined, {}, ctx());
		c.accounts = [card('number-card')];

		await engine(cfg, new State(stateFile)).run([c]);

		expect(new State(stateFile).books['number-card']).toEqual({
			ids: { 'number-card-1': stamp },
			balance: '95',
			nextAdjustment: 7,
		});
	});
});
