/** Yes-or-no options of the connectors: a value from `${NAME}` is always a string. */

import { describe, expect, test } from 'bun:test';

import { Connector } from '../src/connectors/base.ts';
import { ExchangeConnector } from '../src/connectors/exchanges.ts';
import { MonobankConnector } from '../src/connectors/monobank.ts';
import type { AccountData } from '../src/models.ts';
import { FakeWorld, fakeServer, NOW } from './fake-world.ts';
import { ctx, json } from './helpers.ts';

class Plain extends Connector {
	async fetch(): Promise<AccountData[]> {
		return [];
	}
}

const plain = (options: Record<string, unknown>) =>
	new Plain('mine', 'plain', undefined, options, ctx());

describe('flag', () => {
	describe.each([true, false])('with the fallback %p', (fallback) => {
		test.each([false, 'false', 'False', ' false '])('%j is no', (value) => {
			expect(plain({ x: value }).flag('x', fallback)).toBe(false);
		});

		test.each([true, 'true', 'TRUE', '\ttrue\n'])('%j is yes', (value) => {
			expect(plain({ x: value }).flag('x', fallback)).toBe(true);
		});

		test.each([{}, { x: undefined }, { x: null }, { x: '' }])('%j is not given', (options) => {
			expect(plain(options).flag('x', fallback)).toBe(fallback);
		});

		test.each(['no', 'off', 0, 1, ' ', 'swordfish'])('%j is refused without the value', (value) => {
			let message = '';
			try {
				plain({ x: value }).flag('x', fallback);
			} catch (e) {
				message = (e as Error).message;
			}
			expect(message).toBe("[mine] option 'x' must be true or false");
		});
	});
});

describe('binance', () => {
	test("earn: 'false' asks nothing of Earn and counts the LD shares", async () => {
		const earnCalls: string[] = [];
		const earn = (method: string) => async () => {
			earnCalls.push(method);
			return { rows: [] };
		};
		const client = {
			fetchBalance: async (p: { type?: string }) => ({
				total: p.type === 'spot' ? { LDBTC: 0.1 } : {},
			}),
			sapiGetSimpleEarnFlexiblePosition: earn('flexible'),
			sapiGetSimpleEarnLockedPosition: earn('locked'),
		};
		const connector = new ExchangeConnector(
			'binance',
			'binance',
			undefined,
			{ api_key: 'k', secret: 's', earn: 'false' },
			ctx({}, new FakeWorld({ exchanges: { binance: client } })),
		);
		const [acc] = await connector.fetch();
		expect(earnCalls).toEqual([]);
		expect(acc!.holdings!.positions).toMatchObject([{ symbol: 'BTC', quantity: '0.1' }]);
	});
});

describe('monobank', () => {
	const purchase = {
		id: 'tx',
		time: Math.floor(NOW.getTime() / 1000) - 60,
		description: 'Shop',
		mcc: 5411,
		hold: false,
		amount: -100,
		operationAmount: -100,
		currencyCode: 980,
		commissionRate: 0,
		cashbackAmount: 0,
		balance: 0,
	};

	function monobank(options: Record<string, unknown>) {
		const bank = fakeServer((_req, url) =>
			json(
				url.pathname === '/personal/client-info'
					? {
							accounts: [
								{ id: 'card', balance: 0, creditLimit: 0, type: 'black', currencyCode: 980 },
							],
							jars: [{ id: 'jar', title: 'Trip', currencyCode: 980, balance: 100 }],
						}
					: [purchase],
			),
		);
		const connector = new MonobankConnector(
			'mono',
			'monobank',
			undefined,
			{ token: 'tok', ...options },
			ctx({}, new FakeWorld({ servers: { 'api.monobank.ua': bank } })),
		);
		return { connector, bank };
	}

	test("jars: 'false' reads no jars", async () => {
		const accounts = await monobank({ jars: 'false' }).connector.fetch();
		expect(accounts.map((a) => a.key)).toEqual(['mono:card']);
	});

	test("categories: 'false' leaves the notes and the reports alone", async () => {
		const { connector } = monobank({ categories: 'false' });
		const [card] = await connector.fetch();
		expect(card!.transactions![0]!.description).toBe('Shop');
		expect(connector.spendingRules()).toEqual([]);
	});

	test.each(['jars', 'categories'])("%s: 'no' fails before the bank is asked", async (key) => {
		const { connector, bank } = monobank({ [key]: 'no' });
		await expect(connector.fetch()).rejects.toThrow(`[mono] option '${key}' must be true or false`);
		expect(bank.calls).toEqual([]);
	});
});
