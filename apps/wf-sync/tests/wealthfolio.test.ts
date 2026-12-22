import { describe, expect, test } from 'bun:test';

import type { Entry } from '../src/book.ts';
import type { CashTransaction } from '../src/models.ts';
import { toActivity } from '../src/wealthfolio.ts';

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
		const metadata = { transfer: true, transferGroup: 'g1' };
		expect(convert(operation(amount, { metadata }))).toMatchObject({
			...common('a'),
			activityType,
			sourceGroupId: 'g1',
		});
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
