import { afterAll, describe, expect, test } from 'bun:test';

import type { Entry } from '../src/book.ts';
import { createLogger } from '../src/log.ts';
import type { CashTransaction } from '../src/models.ts';
import { originalOf, toActivity, WealthfolioClient } from '../src/wealthfolio.ts';
import { json, mockServer } from './helpers.ts';

const account = { key: 'bank:card', currency: 'UAH' };
const time = new Date('2026-10-01T10:00:00Z');

const operation = (amount: string, extra: Partial<CashTransaction> = {}): Entry => ({
	kind: 'operation',
	operation: { id: 'a', time, amount, currency: 'UAH', ...extra },
});
const made = (kind: 'opening' | 'adjustment', amount: string): Entry => ({
	kind,
	id: kind === 'opening' ? 'opening' : 'adj-1',
	time,
	amount,
});
/** What every record carries, whatever it is about. */
const common = (id: string) => ({
	accountId: 'acc1',
	activityDate: '2026-10-01T10:00:00.000Z',
	amount: '5',
	currency: 'UAH',
	sourceSystem: 'WF_SYNC',
	sourceRecordId: id,
	idempotencyKey: `wfsync:bank:card:${id}`,
	status: 'POSTED',
});
const convert = (entry: Entry) => toActivity('acc1', account, entry);

describe('toActivity', () => {
	test.each([
		['5', 'DEPOSIT'],
		['-5', 'WITHDRAWAL'],
	])('an operation of %s', (amount, activityType) => {
		const extra = { description: 'Shop', metadata: { mcc: '5411' } };
		expect(convert(operation(amount, extra))).toMatchObject({
			...common('a'),
			activityType,
			notes: 'Shop',
			metadata: '{"mcc":"5411"}',
		});
	});

	test.each([
		['5', 'TRANSFER_IN'],
		['-5', 'TRANSFER_OUT'],
	])('a transfer of %s', (amount, activityType) => {
		const record = convert(operation(amount, { transfer: { group: 'g1' } }));
		expect(record).toMatchObject({
			...common('a'),
			activityType,
			sourceGroupId: 'g1',
		});
		expect(record.metadata).toBeUndefined();
	});

	test('the original amount is stored over the metadata of the connector', () => {
		const record = convert(
			operation('-168', {
				original: { amount: '-4', currency: 'USD' },
				metadata: { mcc: 5411, operationCurrency: 'mine' },
			}),
		);
		expect(JSON.parse(record.metadata!)).toEqual({
			mcc: 5411,
			operationAmount: '-4',
			operationCurrency: 'USD',
		});
	});

	test('metadata of a connector does not make a transfer', () => {
		const metadata = { transfer: true, transferGroup: 'g1' };
		const record = convert(operation('-5', { metadata }));
		expect(record.activityType).toBe('WITHDRAWAL');
		expect(record.sourceGroupId).toBeUndefined();
	});

	test('a positive opening balance', () => {
		const record = convert(made('opening', '5'));
		expect(record).toMatchObject({
			...common('opening'),
			activityType: 'CREDIT',
			notes: 'Opening balance (wf-sync)',
			needsReview: false,
		});
		expect(record.sourceGroupId).toBeUndefined();
	});

	test('a negative opening balance', () => {
		expect(convert(made('opening', '-5'))).toMatchObject({
			...common('opening'),
			activityType: 'TRANSFER_OUT',
			notes: 'Opening balance (wf-sync)',
			needsReview: false,
			sourceGroupId: 'wfsync:opening:bank:card',
		});
	});

	test.each([
		['5', 'CREDIT'],
		['-5', 'WITHDRAWAL'],
	])('an adjustment of %s', (amount, activityType) => {
		const record = convert(made('adjustment', amount));
		expect(record).toMatchObject({
			...common('adj-1'),
			activityType,
			notes: 'Balance adjustment (wf-sync)',
			needsReview: true,
		});
		expect(record.sourceGroupId).toBeUndefined();
	});

	test('an operation of zero is a withdrawal', () => {
		expect(convert(operation('0.00')).activityType).toBe('WITHDRAWAL');
	});

	test('an operation without description and metadata has no notes and metadata', () => {
		expect(convert(operation('5', { description: '' })).notes).toBeUndefined();

		const record = convert(operation('5'));
		expect(record.notes).toBeUndefined();
		expect(record.metadata).toBeUndefined();
		expect(record.sourceGroupId).toBeUndefined();
	});

	test('the currency of the operation wins over the currency of the account', () => {
		expect(convert(operation('5', { currency: 'EUR' })).currency).toBe('EUR');
		expect(convert(operation('5', { currency: '' })).currency).toBe('UAH');
	});
});

// The keys are literals here on purpose: records already written hold them.
describe('originalOf', () => {
	test('reads a record written before', () => {
		const metadata = { operationAmount: '-4', operationCurrency: 'USD', transfer: true };
		expect(originalOf({ metadata })).toEqual({ amount: '-4', currency: 'USD' });
	});

	test('a currency code the connector did not know is a number in older records', () => {
		const metadata = { operationAmount: '-4', operationCurrency: 36 };
		expect(originalOf({ metadata })).toEqual({ amount: '-4', currency: '36' });
	});

	test('zero is an amount', () => {
		const metadata = { operationAmount: '0', operationCurrency: 'USD' };
		expect(originalOf({ metadata })).toEqual({ amount: '0', currency: 'USD' });
	});

	test.each([null, undefined, {}, { operationAmount: '-4' }, { operationCurrency: 'USD' }])(
		'nothing in %p',
		(metadata) => {
			expect(originalOf({ metadata })).toBeUndefined();
		},
	);
});

describe('heldEntries', () => {
	let rows: Record<string, unknown>[] = [];
	/** Set → every page is full, however far the client reads. */
	let endless = false;
	const server = mockServer(async (req, url) => {
		if (url.pathname !== '/api/v1/activities/search') return json({}, 404);
		const { page, pageSize } = (await req.json()) as { page: number; pageSize: number };
		const data = endless
			? Array.from({ length: pageSize }, () => ({ idempotencyKey: 'other' }))
			: rows.slice(page * pageSize, (page + 1) * pageSize);
		return json({ data });
	});
	afterAll(() => {
		server.stop();
	});
	const client = new WealthfolioClient(server.url, undefined, createLogger('test'));
	const row = (idempotencyKey: string | null, extra: Record<string, unknown> = {}) => ({
		idempotencyKey,
		activityType: 'DEPOSIT',
		amount: '5',
		status: 'POSTED',
		...extra,
	});
	const read = async (stored: Record<string, unknown>[]) => {
		rows = stored;
		return client.heldEntries('acc1', 'bank:card');
	};

	test('the type gives the sign', async () => {
		const signs = {
			CREDIT: '5',
			DEPOSIT: '5',
			TRANSFER_IN: '5',
			INTEREST: '5',
			DIVIDEND: '5',
			WITHDRAWAL: '-5',
			TRANSFER_OUT: '-5',
			FEE: '-5',
			TAX: '-5',
			ADJUSTMENT: '0',
			SPLIT: '0',
		};
		const held = await read(
			Object.keys(signs).map((activityType) =>
				row(`wfsync:bank:card:${activityType}`, { activityType }),
			),
		);
		expect(Object.fromEntries(held.map((h) => [h.id, h.amount]))).toEqual(signs);
	});

	test('the amount is a magnitude, and a missing one is zero', async () => {
		const held = await read([
			row('wfsync:bank:card:signed', { activityType: 'WITHDRAWAL', amount: '-7' }),
			row('wfsync:bank:card:none', { amount: null }),
		]);
		expect(held).toEqual([
			{ id: 'signed', amount: '-7' },
			{ id: 'none', amount: '0' },
		]);
	});

	test('a record that is not POSTED holds its id but moves nothing', async () => {
		const held = await read(
			['VOID', 'DRAFT', 'PENDING'].map((status) => row(`wfsync:bank:card:${status}`, { status })),
		);
		expect(held).toEqual([
			{ id: 'VOID', amount: '0' },
			{ id: 'DRAFT', amount: '0' },
			{ id: 'PENDING', amount: '0' },
		]);
	});

	test("only this account key's records, whole ids", async () => {
		const held = await read(
			['wfsync:bank:card:op:1', 'wfsync:bank:card2:x', 'other', null].map((key) => row(key)),
		);
		expect(held).toEqual([{ id: 'op:1', amount: '5' }]);
	});

	test('reads every page', async () => {
		const from = server.calls.length;
		const held = await read(Array.from({ length: 501 }, (_, i) => row(`wfsync:bank:card:${i}`)));
		expect(held).toHaveLength(501);
		expect(held.at(-1)?.id).toBe('500');
		expect(server.calls.slice(from).map((c) => c.body)).toEqual([
			{ page: 0, pageSize: 500, accountIdFilter: 'acc1' },
			{ page: 1, pageSize: 500, accountIdFilter: 'acc1' },
		]);
	});

	test('fails rather than returning a part of the records', async () => {
		endless = true;
		const from = server.calls.length;
		try {
			await expect(client.heldEntries('acc1', 'bank:card')).rejects.toThrow(
				'bank:card: more than 100000 records',
			);
		} finally {
			endless = false;
		}
		expect(server.calls.length - from).toBe(200);
	});
});
