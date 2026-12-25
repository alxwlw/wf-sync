/** A Monobank statement through the connector and the engine to the text of the spending report. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import {
	MonobankConnector,
	type MonoAccount,
	type MonoStatementItem,
} from '../src/connectors/monobank.ts';
import { type RunSummary, SyncEngine } from '../src/engine.ts';
import { spendingReport } from '../src/report.ts';
import { State } from '../src/state.ts';
import { WealthfolioClient } from '../src/wealthfolio-http.ts';
import { makeConfig } from './engine-fakes.ts';
import { FakeWorld, fakeServer, NOW } from './fake-world.ts';
import { ctx, json, quietLog, tableCells } from './helpers.ts';
import { fakeWealthfolio, WEALTHFOLIO } from './wealthfolio-server.ts';
import { TablePrices } from './table-prices.ts';

const card = (id: string, balance: number, digits: string): MonoAccount => ({
	id,
	balance,
	creditLimit: 0,
	type: 'black',
	currencyCode: 980,
	maskedPan: [`537541******${digits}`],
});
const CARDS = [card('first', 802200, '1111'), card('second', 50000, '2222')];

const item = (
	id: string,
	time: string,
	description: string,
	mcc: number,
	amount: number,
	operationAmount: number,
	currencyCode: number,
	balance: number,
): MonoStatementItem => ({
	id,
	time: Date.parse(time) / 1000,
	description,
	mcc,
	hold: false,
	amount,
	operationAmount,
	currencyCode,
	commissionRate: 0,
	cashbackAmount: 0,
	balance,
});

/** Oldest first; the bank answers newest first. */
const STATEMENTS: Record<string, MonoStatementItem[]> = {
	first: [
		item('foreign', '2028-01-10T10:00:00Z', 'Software', 5734, -16800, -400, 840, 983200),
		item('local', '2028-01-11T10:00:00Z', 'Hosting', 5734, -101000, -100000, 980, 882200),
		item('jar', '2028-01-12T10:00:00Z', 'На банку «Trip»', 5734, -30000, -30000, 980, 852200),
		item('out', '2028-01-13T10:00:00Z', 'Переказ на картку', 4829, -50000, -50000, 980, 802200),
		{
			...item('person', '2028-01-14T10:00:00Z', 'Одержувач', 4829, -10000, -10000, 980, 792200),
			comment: 'Дякую',
		},
		item('cash', '2028-01-15T10:00:00Z', 'Банкомат', 6011, -10000, -10000, 980, 782200),
		item('sender', '2028-01-15T11:00:00Z', 'Відправник', 4829, 20000, 20000, 980, 802200),
	],
	second: [item('in', '2028-01-13T10:00:01Z', 'З картки', 4829, 50000, 50000, 980, 50000)],
};

describe('monobank statement to spending report', () => {
	const wf = fakeWealthfolio();
	const bank = fakeServer((_req, url) => {
		if (url.pathname === '/personal/client-info') return json({ accounts: CARDS });
		const [, , , id, from, to] = url.pathname.split('/');
		const items = STATEMENTS[id!]!.filter((x) => x.time >= Number(from) && x.time <= Number(to));
		return json(items.toReversed());
	});
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-'));
	let summary: RunSummary;
	let table: string;

	const stored = (id: string) => {
		const record = wf.db.activities.find((x) => x.sourceRecordId === id);
		return [record?.activityType, record?.sourceGroupId];
	};

	beforeAll(async () => {
		wf.db.categories = [
			{ id: 'cat_bills', name: 'Bills', parentId: null },
			{ id: 'cat_bills_software', name: 'Software', parentId: 'cat_bills' },
		];
		const config = makeConfig(dir);
		const state = new State(config.stateFile);
		const log = quietLog;
		const world = new FakeWorld({
			servers: { 'api.monobank.ua': bank, 'wealthfolio.test': wf },
		});
		const client = new WealthfolioClient(WEALTHFOLIO, 'pw', world, log);
		const connector = new MonobankConnector(
			'bank',
			'monobank',
			undefined,
			{ token: 't', jars: false },
			ctx(state.connector('bank'), world),
		);
		summary = await new SyncEngine(config, state, client, new TablePrices(), world, log).run([
			connector,
		]);
		table = await spendingReport(client, 'Bills', NOW);
	});
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test('the report shows what was charged, in the currency charged, without own transfers', () => {
		expect(summary.failed).toEqual([]);
		expect(tableCells(table)).toEqual([
			['Bills, by the month charged, in the currency charged'],
			['2028-01', 'Total'],
			['Software', 'UAH', '1010.00', '1010.00'],
			['Total', 'UAH', '1010.00', '1010.00'],
			['Software', 'USD', '4.00', '4.00'],
			['Total', 'USD', '4.00', '4.00'],
		]);
	});

	test('own transfers are stored as transfers, both legs of a pair in one group', () => {
		expect(stored('out')).toEqual(['TRANSFER_OUT', 'monobank:out']);
		expect(stored('in')).toEqual(['TRANSFER_IN', 'monobank:out']);
		expect(stored('jar')).toEqual(['TRANSFER_OUT', expect.stringMatching(/^monobank:\d+:30000$/)]);
	});

	test('a purchase names its merchant, a transfer names whoever got it', () => {
		const payees = wf.db.activities
			.filter((x) => x.sourceRecordId !== 'opening')
			.map((x) => [x.sourceRecordId, x.payee]);
		expect(Object.fromEntries(payees)).toStrictEqual({
			foreign: 'Software',
			local: 'Hosting',
			jar: undefined,
			out: undefined,
			person: 'Одержувач',
			cash: undefined,
			sender: undefined,
			in: undefined,
		});
	});

	test('the statement adds up: no adjustment is written', () => {
		expect(wf.db.activities.filter((x) => x.needsReview)).toEqual([]);
	});
});
