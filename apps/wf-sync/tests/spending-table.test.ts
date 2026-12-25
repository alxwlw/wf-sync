import { describe, expect, test } from 'bun:test';

import {
	type Charge,
	type CountedCharge,
	countedAmount,
	type Money,
	monthsBefore,
	monthsBetween,
	spendingRows,
	totalRow,
} from '../src/spending.ts';

const charged = (amount: string, original?: Money): Charge => ({
	date: '2026-03-01',
	charged: { amount, currency: 'UAH' },
	original,
});

const counted = (
	name: string,
	amount: string,
	currency: string,
	month = '2026-03',
): CountedCharge => ({ name, month, amount, currency });

describe('spending table', () => {
	test('an amount in the currency of the operation, without a sign', () => {
		expect(countedAmount(charged('168', { amount: '-4', currency: 'USD' }))).toEqual({
			amount: '4',
			currency: 'USD',
		});
		expect(countedAmount(charged('1010', { amount: '-1000', currency: 'UAH' }))).toEqual({
			amount: '1010',
			currency: 'UAH',
		});
		expect(countedAmount(charged('-12'))).toEqual({ amount: '12', currency: 'UAH' });
	});

	test('currencies in order of the alphabet, rows by total inside', () => {
		const rows = spendingRows([
			counted('Alpha Cloud', '20', 'USD'),
			counted('Beta Host', '5', 'EUR'),
			counted('Delta AI', '30', 'USD'),
		]);
		expect(rows.map((r) => r.name)).toEqual(['Beta Host', 'Delta AI', 'Alpha Cloud']);
	});

	test('one name in two currencies is two rows', () => {
		const rows = spendingRows([
			counted('Alpha Cloud', '20', 'USD', '2026-01'),
			counted('Alpha Cloud', '7', 'EUR'),
			counted('Alpha Cloud', '1.5', 'USD', '2026-01'),
			counted('Alpha Cloud', '2', 'USD'),
		]);
		expect(rows).toEqual([
			{ name: 'Alpha Cloud', currency: 'EUR', byMonth: new Map([['2026-03', '7']]), total: '7' },
			{
				name: 'Alpha Cloud',
				currency: 'USD',
				byMonth: new Map([
					['2026-01', '21.5'],
					['2026-03', '2'],
				]),
				total: '23.5',
			},
		]);
	});

	test('the total of one currency, month by month', () => {
		const rows = spendingRows([
			counted('Alpha Cloud', '20', 'USD', '2026-01'),
			counted('Beta Host', '3', 'USD', '2026-01'),
			counted('Beta Host', '4', 'USD'),
		]);
		expect(totalRow('Total', rows)).toEqual({
			name: 'Total',
			currency: 'USD',
			byMonth: new Map([
				['2026-01', '23'],
				['2026-03', '4'],
			]),
			total: '27',
		});
	});

	test('months without a gap across a year', () => {
		expect(monthsBetween('2025-11', '2026-02')).toEqual([
			'2025-11',
			'2025-12',
			'2026-01',
			'2026-02',
		]);
		expect(monthsBetween('2026-04', '2026-02')).toEqual(['2026-04']);
	});

	test('the first day of an earlier month', () => {
		expect(monthsBefore(new Date('2026-03-31T23:00:00Z'), 11).toISOString()).toBe(
			'2025-04-01T00:00:00.000Z',
		);
	});

	test('the entry for the browser needs neither Bun nor Node', async () => {
		const build = await Bun.build({
			entrypoints: [`${import.meta.dir}/../src/spending.ts`],
			target: 'browser',
		});
		expect(build.success).toBe(true);
		const bundle = await build.outputs[0]!.text();
		expect(bundle).toContain('function spendingRows(');
		expect(bundle).not.toContain('Bun.');
		expect(bundle).not.toContain('node:');
		expect(bundle).not.toContain('fetch(');
	});

	// The bundle keeps a global such as `process` as written, and Bun stubs a Node built-in: the
	// compiler sees both once it has no types of Bun, Node or the DOM.
	test('the entry for the browser compiles without the types of a runtime', () => {
		const app = `${import.meta.dir}/..`;
		const tsc = Bun.spawnSync([
			process.execPath,
			`${app}/../../node_modules/typescript/bin/tsc`,
			'--project',
			`${app}/tsconfig.spending.json`,
			'--listFiles',
			'--pretty',
			'false',
		]);
		const lines = `${tsc.stdout}${tsc.stderr}`.split('\n').filter(Boolean);
		// `--listFiles` prints absolute paths; every other line is the compiler's message.
		const messages = lines.filter((line) => !line.startsWith('/'));
		expect({ exitCode: tsc.exitCode, messages }).toEqual({ exitCode: 0, messages: [] });
		// The list is read at all: an empty one would pass the check below.
		expect(lines.some((file) => file.endsWith('/src/charge.ts'))).toBe(true);
		// A type-only import can pull those types back in, and their globals with them.
		expect(lines.filter((file) => /@types\/(node|bun)\/|bun-types|lib\.dom/.test(file))).toEqual(
			[],
		);
	});
});
