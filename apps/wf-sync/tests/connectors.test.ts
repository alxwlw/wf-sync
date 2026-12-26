import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConnector } from '../src/connectors/base.ts';
import { BitcoinConnector } from '../src/connectors/bitcoin.ts';
import { ExchangeConnector } from '../src/connectors/exchanges.ts';
import { MCC_RULES, mccTag } from '../src/connectors/mcc.ts';
import { MonobankConnector } from '../src/connectors/monobank.ts';
import { TronConnector } from '../src/connectors/tron.ts';
import { ZerionConnector } from '../src/connectors/zerion.ts';
import { buildConnectors } from '../src/engine.ts';
import { State } from '../src/state.ts';
import { makeConfig } from './engine-fakes.ts';
import { FakeWorld, fakeServer, type Handler, NOW } from './fake-world.ts';
import { ctx, json } from './helpers.ts';

// ---------------------------------------------------------------- exchanges

/** An exchange connector over a world of its one exchange, and the params every `fetchBalance` got. */
function exchange(
	type: string,
	balances: Record<string, Record<string, number>>,
	earnApi: Record<string, any> = {},
	options: Record<string, unknown> = {},
) {
	const params: object[] = [];
	const client = {
		fetchBalance: async (p: { type?: string; account?: string }) => {
			params.push(p);
			return { total: balances[p.type ?? p.account ?? 'default'] ?? {} };
		},
		...earnApi,
	};
	const ccxtId = type === 'ccxt' ? String(options.exchange) : type;
	const world = new FakeWorld({ exchanges: { [ccxtId]: client } });
	const ex = new ExchangeConnector(
		type,
		type,
		undefined,
		{ api_key: 'k', secret: 's', ...options },
		ctx({}, world),
	);
	return { ex, params, world };
}

describe('exchanges', () => {
	test('binance sums spot+funding, Simple Earn, drops LD shares, fiat to cash', async () => {
		const { ex } = exchange(
			'binance',
			{ spot: { BTC: 0.5, LDBTC: 0.1, EUR: 100, USDT: 10 }, funding: { USDT: 5, BTC: 0 } },
			{
				sapiGetSimpleEarnFlexiblePosition: async () => ({
					rows: [{ asset: 'BTC', totalAmount: '0.1' }],
				}),
				sapiGetSimpleEarnLockedPosition: async () => ({ rows: [{ asset: 'ETH', amount: '2' }] }),
			},
		);
		const [acc] = await ex.fetch();
		const pos = Object.fromEntries(acc!.holdings!.positions.map((p) => [p.symbol, p.quantity]));
		expect(pos).toEqual({ BTC: '0.6', USDT: '15', ETH: '2' });
		expect(acc!.holdings!.cash).toEqual({ EUR: '100' });
		expect(acc!.name).toBe('Binance');
	});

	test('binance without earn maps LD prefix', async () => {
		const { ex } = exchange('binance', { spot: { LDBTC: 0.1 }, funding: {} }, {}, { earn: false });
		const [acc] = await ex.fetch();
		expect(acc!.holdings!.positions).toMatchObject([{ symbol: 'BTC', quantity: '0.1' }]);
	});

	test('kraken staking suffixes collapse', async () => {
		const held = { 'ETH2.S': 1, ETH: 0.5, 'DOT.S': 10, 'USD.HOLD': 20 };
		const { ex } = exchange('kraken', { default: { ...held, XBT: 0.01, 'XBT.M': 0.02, XDG: 5 } });
		const [acc] = await ex.fetch();
		const pos = Object.fromEntries(acc!.holdings!.positions.map((p) => [p.symbol, p.quantity]));
		expect(pos).toEqual({ ETH: '1.5', DOT: '10', BTC: '0.03', DOGE: '5' });
		expect(acc!.holdings!.cash).toEqual({ USD: '20' });
	});

	test('whitebit selects wallets with `account` (ccxt strips `type`)', async () => {
		const { ex, params } = exchange('whitebit', { spot: { BTC: 1 }, main: { BTC: 2, USDT: 5 } });
		const [acc] = await ex.fetch();
		expect(params).toEqual([{ account: 'spot' }, { account: 'main' }]);
		expect(acc!.holdings!.positions.find((p) => p.symbol === 'BTC')!.quantity).toBe('3');
	});

	test('binance: unreadable Earn falls back to LD shares instead of dropping them', async () => {
		const { ex } = exchange(
			'binance',
			{ spot: { LDBTC: 0.1, ETH: 1 }, funding: {} },
			{
				sapiGetSimpleEarnFlexiblePosition: async () => {
					throw new Error('no earn permission');
				},
			},
		);
		const [acc] = await ex.fetch();
		const pos = Object.fromEntries(acc!.holdings!.positions.map((p) => [p.symbol, p.quantity]));
		expect(pos).toEqual({ ETH: '1', BTC: '0.1' });
	});

	test('earn failure only warns', async () => {
		const { ex } = exchange(
			'okx',
			{ trading: { SOL: 3 }, funding: {} },
			{
				privateGetFinanceSavingsBalance: async () => {
					throw new Error('permission denied');
				},
			},
		);
		const [acc] = await ex.fetch();
		expect(acc!.holdings!.positions).toMatchObject([{ symbol: 'SOL', quantity: '3' }]);
	});

	test('an exchange is opened with the keys of the config', async () => {
		const okx = exchange('okx', {}, {}, { password: 'p', earn: false });
		await okx.ex.fetch();
		expect(okx.world.opened).toEqual([
			{ id: 'okx', credentials: { apiKey: 'k', secret: 's', password: 'p' } },
		]);

		const gate = exchange('ccxt', {}, {}, { exchange: 'gate' });
		await gate.ex.fetch();
		expect(gate.world.opened).toEqual([{ id: 'gate', credentials: { apiKey: 'k', secret: 's' } }]);
	});

	test('an exchange is opened once for a pass', async () => {
		const { ex, params, world } = exchange(
			'binance',
			{},
			{
				sapiGetSimpleEarnFlexiblePosition: async () => ({ rows: [] }),
				sapiGetSimpleEarnLockedPosition: async () => ({ rows: [] }),
			},
		);
		await ex.fetch();
		await ex.fetch();
		expect(params).toHaveLength(4);
		expect(world.opened.map((o) => o.id)).toEqual(['binance']);
	});

	test('an exchange ccxt does not have fails the connector', async () => {
		const world = new FakeWorld({ exchanges: { nope: undefined } });
		const options = { api_key: 'k', secret: 's', exchange: 'nope' };
		const connector = new ExchangeConnector('other', 'ccxt', undefined, options, ctx({}, world));
		await expect(connector.fetch()).rejects.toThrow("[other] ccxt has no exchange 'nope'");
	});
});

// ---------------------------------------------------------------- Zerion

describe('zerion', () => {
	const evm = '0xAbCdEf0123456789aBcDeF0123456789abCDef01';
	const sol = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

	// Fields as the live API returns them.
	const position = (
		chain: string,
		symbol: string,
		quantity: string,
		price: number | null,
		more: { type?: string; name?: string; verified?: boolean; contract?: string } = {},
	) => ({
		type: 'positions',
		attributes: {
			name: more.name ?? 'Asset',
			position_type: more.type ?? 'wallet',
			quantity: { numeric: quantity },
			price,
			fungible_info: {
				symbol,
				flags: { verified: more.verified ?? true },
				implementations: [
					{ chain_id: 'other-chain', address: '0xnotthisone' },
					{ chain_id: chain, address: more.contract ?? null },
				],
			},
		},
		relationships: { chain: { data: { type: 'chains', id: chain } } },
	});

	const wallets: Record<string, unknown[]> = {};
	const nextPage: Record<string, string> = {};
	const api = fakeServer((req, url) => {
		if (req.headers.get('authorization') !== `Basic ${btoa('key:')}`)
			return json({ errors: [{ title: 'Unauthorized' }] }, 401);
		const address = url.pathname.split('/')[3] ?? '';
		// The live API's answer for Solana.
		if (address === sol && url.searchParams.get('filter[positions]') === 'no_filter')
			return json({ errors: [{ title: 'Malformed parameter was sent' }] }, 400);
		if (url.searchParams.get('page') === '2') return json({ data: wallets[`${address}:2`] });
		return json({ data: wallets[address] ?? [], links: { next: nextPage[address] } });
	});

	const connector = (address: string, more: Record<string, unknown> = {}, name?: string) =>
		new ZerionConnector(
			'wallets',
			'zerion',
			name,
			{ api_key: 'key', addresses: [address], ...more },
			ctx({}, new FakeWorld({ servers: { 'api.zerion.io': api } })),
		);
	const positions = async (address: string) => {
		const [acc] = await connector(address).fetch();
		return acc!.holdings!.positions;
	};

	test('EVM: the same coin adds up across chains, wrapped coins collapse into it', async () => {
		wallets[evm] = [
			position('ethereum', 'ETH', '0.5', 2000),
			position('base', 'ETH', '0.25', 2000),
			position('base', 'WETH', '0.25', 2000, { contract: '0x4200' }),
			position('ethereum', 'WBTC', '0.1', 60000, { contract: '0x2260' }),
		];
		const [acc] = await connector(evm).fetch();
		expect(acc).toMatchObject({
			key: `wallets:${evm.toLowerCase()}`,
			name: 'EVM 0xAbCd…ef01',
			currency: 'USD',
			accountType: 'CRYPTOCURRENCY',
			group: 'Wallets',
		});
		expect(acc!.holdings!.positions).toMatchObject([
			{ symbol: 'ETH', quantity: '1', priceUsd: 2000 },
			{ symbol: 'BTC', quantity: '0.1', priceUsd: 60000 },
		]);
	});

	test('EVM asks for protocol positions too, and leaves trash out', async () => {
		wallets[evm] = [];
		api.calls.length = 0;
		await connector(evm).fetch();
		expect(api.calls[0]!.path).toStartWith(`/v1/wallets/${evm}/positions/?`);
		const params = new URL(`http://x${api.calls[0]!.path}`).searchParams;
		expect(params.get('filter[positions]')).toBe('no_filter');
		expect(params.get('filter[trash]')).toBe('only_non_trash');
		expect(params.get('currency')).toBe('usd');
	});

	test("Solana: the address keeps its case, the request is one the API accepts, rent isn't counted", async () => {
		wallets[sol] = [
			position('solana', 'SOL', '0.5', 90),
			position('solana', 'SOL', '0.05', 90, { type: 'locked', name: 'Rent' }),
		];
		const [acc] = await connector(sol, {}, 'Phantom').fetch();
		expect(acc).toMatchObject({ key: `wallets:${sol}`, name: 'Phantom 9WzD…AWWM' });
		expect(acc!.holdings!.positions).toMatchObject([{ symbol: 'SOL', quantity: '0.5' }]);
	});

	test("a token carries its contract, with DefiLlama's name of the chain; a native or unwrapped coin has none", async () => {
		wallets[evm] = [
			position('ethereum', 'ETH', '1', null),
			position('ethereum', 'AAA', '1', null, { contract: '0xaaa' }),
			position('binance-smart-chain', 'BBB', '1', 2, { contract: '0xbbb' }),
			position('zksync-era', 'CCC', '1', null, { contract: '0xccc' }),
			position('ethereum', 'WBTC', '1', null, { contract: '0x2260' }),
		];
		expect((await positions(evm)).map((p) => [p.symbol, p.priceRef])).toEqual([
			['ETH', undefined],
			['AAA', 'ethereum:0xaaa'],
			['BBB', 'bsc:0xbbb'],
			['CCC', 'era:0xccc'],
			['BTC', undefined],
		]);
	});

	test('an unverified token without a price is dropped', async () => {
		wallets[evm] = [
			position('ethereum', 'ETH', '1', 2000),
			position('base', 'DOGE', '100000', null, { verified: false, contract: '0xdead' }),
		];
		expect((await positions(evm)).map((p) => p.symbol)).toEqual(['ETH']);
	});

	test('a priced unverified token keeps its own symbol: a fake USDT is not cash, a fake ETH adds nothing to ETH', async () => {
		wallets[evm] = [
			position('ethereum', 'ETH', '1', 2000),
			position('base', 'ETH', '500', 0.01, { verified: false, contract: '0xfake0123' }),
			position('base', 'USDT', '1000', 0.01, { verified: false, contract: '0xbad00123' }),
		];
		expect(await positions(evm)).toMatchObject([
			{ symbol: 'ETH', quantity: '1', priceUsd: 2000 },
			{ symbol: 'ETH-fake01', quantity: '500', name: 'ETH', priceUsd: 0.01 },
			{ symbol: 'USDT-bad001', quantity: '1000', name: 'USDT', priceUsd: 0.01 },
		]);
	});

	test('an unverified Solana LP token keeps its value, with the mint in its symbol', async () => {
		wallets[sol] = [
			position('solana', 'SOL-USDC', '0.11', 259, { verified: false, contract: '8HoQnePLq' }),
		];
		expect(await positions(sol)).toMatchObject([
			{ symbol: 'SOL-USDC-8HoQne', name: 'SOL-USDC', priceUsd: 259 },
		]);
	});

	test('a verified coin without a price stays for the engine to price', async () => {
		wallets[evm] = [position('ethereum', 'AAA', '1', null), position('base', 'AAA', '1', 5)];
		expect(await positions(evm)).toMatchObject([{ symbol: 'AAA', quantity: '2', priceUsd: 5 }]);
	});

	test('staked and deposited coins count, debt does not', async () => {
		wallets[evm] = [
			position('ethereum', 'ETH', '1', 2000),
			position('ethereum', 'ETH', '2', 2000, { type: 'staked' }),
			position('ethereum', 'USDC', '100', 1, { type: 'deposit' }),
			position('ethereum', 'DAI', '50', 1, { type: 'loan' }),
		];
		expect(await positions(evm)).toMatchObject([
			{ symbol: 'ETH', quantity: '3' },
			{ symbol: 'USDC', quantity: '100' },
		]);
	});

	test('zero balances are skipped', async () => {
		wallets[evm] = [position('ethereum', 'ETH', '0.000', 2000)];
		expect(await positions(evm)).toEqual([]);
	});

	test('follows links.next when the API paginates', async () => {
		wallets[evm] = [position('ethereum', 'ETH', '1', 2000)];
		wallets[`${evm}:2`] = [position('ethereum', 'BNB', '1', 600)];
		nextPage[evm] = `https://api.zerion.io/v1/wallets/${evm}/positions/?page=2`;
		const symbols = (await positions(evm)).map((p) => p.symbol);
		delete nextPage[evm];
		expect(symbols).toEqual(['ETH', 'BNB']);
	});

	test('an API error fails the connector instead of writing an empty snapshot', async () => {
		wallets[evm] = [position('ethereum', 'ETH', '1', 2000)];
		await expect(connector(evm, { api_key: 'wrong' }).fetch()).rejects.toThrow('HTTP 401');
	});

	test('an address of neither kind is rejected before any request', async () => {
		api.calls.length = 0;
		await expect(connector('0x123').fetch()).rejects.toThrow('invalid wallet address');
		expect(api.calls).toEqual([]);
	});

	test('the connector is built in', async () => {
		expect(await resolveConnector('zerion')).toBe(ZerionConnector);
	});
});

// ---------------------------------------------------------------- TRON

describe('tron', () => {
	const address = 'TFakeAddress1111111111111111111111';
	const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
	let answer: { status: number; body: unknown };
	let suspended = 0;
	const api = fakeServer((_req, url) => {
		if (suspended > 0) {
			suspended--;
			return json({ Error: 'request rate exceeded the allowed_rps(1)' }, 429);
		}
		return url.pathname === `/v1/accounts/${address}`
			? json(answer.body, answer.status)
			: json({ success: false }, 404);
	});
	const connector = (more: Record<string, unknown> = {}, name?: string, world = tronWorld()) =>
		new TronConnector('tr', 'tron', name, { addresses: [address], ...more }, ctx({}, world));
	const tronWorld = () => new FakeWorld({ servers: { 'api.trongrid.io': api } });

	test('TRX with its staked part and listed tokens; airdropped tokens are ignored', async () => {
		answer = {
			status: 200,
			body: {
				success: true,
				data: [
					{
						balance: 173036824,
						frozenV2: [{ amount: 5000000 }, { type: 'ENERGY' }],
						trc20: [{ [USDT]: '488216' }, { TSpamToken1111111111111111111111111: '9999999' }],
					},
				],
			},
		};
		const [acc] = await connector({}, 'hot').fetch();
		expect(acc).toMatchObject({
			key: `tr:${address}`,
			name: 'hot TFak…1111',
			currency: 'USD',
			accountType: 'CRYPTOCURRENCY',
			group: 'Wallets',
		});
		expect(acc!.holdings!.positions).toMatchObject([
			{ symbol: 'TRX', quantity: '178.036824', priceRef: 'coingecko:tron' },
			{ symbol: 'USDT', quantity: '0.488216' },
		]);
	});

	test('an address that was never activated is an empty wallet, not an error', async () => {
		answer = { status: 200, body: { success: true, data: [] } };
		const [acc] = await connector().fetch();
		expect(acc!.name).toBe('TRON TFak…1111');
		expect(acc!.holdings!.positions).toEqual([]);
	});

	test('waits out a TronGrid suspension, which lasted up to 7 s when measured', async () => {
		answer = { status: 200, body: { success: true, data: [] } };
		suspended = 4;
		const world = tronWorld();
		try {
			const [acc] = await connector({}, undefined, world).fetch();
			expect(acc!.holdings!.positions).toEqual([]);
			expect(world.waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(7000);
		} finally {
			suspended = 0;
		}
	});

	test('an unsuccessful answer fails the connector instead of writing a zero snapshot', async () => {
		answer = { status: 200, body: { success: false, error: 'busy' } };
		await expect(connector().fetch()).rejects.toThrow('TronGrid');
		answer = { status: 403, body: {} };
		await expect(connector().fetch()).rejects.toThrow('HTTP 403');
	});

	test('an invalid address is rejected before any request', async () => {
		api.calls.length = 0;
		await expect(connector({ addresses: ['0x123'] }).fetch()).rejects.toThrow(
			'invalid TRON address',
		);
		expect(api.calls).toEqual([]);
	});

	test('the connector is built in', async () => {
		expect(await resolveConnector('tron')).toBe(TronConnector);
	});
});

// ---------------------------------------------------------------- Bitcoin

describe('bitcoin', () => {
	const address = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
	const stats = (funded: number, spent: number) => ({
		funded_txo_sum: funded,
		spent_txo_sum: spent,
		tx_count: 1,
	});
	let answer: { status: number; body: unknown };
	const api = fakeServer((_req, url) =>
		url.pathname === `/api/address/${address}` ? json(answer.body, answer.status) : json({}, 404),
	);
	const connector = (more: Record<string, unknown> = {}, name?: string) =>
		new BitcoinConnector(
			'btc',
			'bitcoin',
			name,
			{ addresses: [address], ...more },
			ctx({}, new FakeWorld({ servers: { 'mempool.space': api } })),
		);

	test('the balance is what came in minus what went out, a pending spend included', async () => {
		answer = {
			status: 200,
			body: { chain_stats: stats(500000, 100000), mempool_stats: stats(0, 38887) },
		};
		const [acc] = await connector({}, 'cold').fetch();
		expect(acc).toMatchObject({
			key: `btc:${address}`,
			name: 'cold bc1qar…5mdq',
			currency: 'USD',
			accountType: 'CRYPTOCURRENCY',
			group: 'Wallets',
		});
		expect(acc!.holdings!.positions).toEqual([
			{ symbol: 'BTC', quantity: '0.00361113', priceRef: 'coingecko:bitcoin' },
		]);
	});

	test('an empty address has no position', async () => {
		answer = { status: 200, body: { chain_stats: stats(5, 5), mempool_stats: stats(0, 0) } };
		const [acc] = await connector().fetch();
		expect(acc!.name).toBe('Bitcoin bc1qar…5mdq');
		expect(acc!.holdings!.positions).toEqual([]);
	});

	test('an answer without stats fails the connector instead of writing a zero snapshot', async () => {
		answer = { status: 200, body: { error: 'busy' } };
		await expect(connector().fetch()).rejects.toThrow('no balance');
		answer = { status: 403, body: {} };
		await expect(connector().fetch()).rejects.toThrow('HTTP 403');
	});

	test('an invalid address is rejected before any request', async () => {
		api.calls.length = 0;
		await expect(connector({ addresses: ['0x123'] }).fetch()).rejects.toThrow(
			'invalid Bitcoin address',
		);
		expect(api.calls).toEqual([]);
	});

	test('the connector is built in', async () => {
		expect(await resolveConnector('bitcoin')).toBe(BitcoinConnector);
	});
});

// ---------------------------------------------------------------- Monobank

describe('monobank', () => {
	const now = Math.floor(NOW.getTime() / 1000);
	const items = Array.from({ length: 3 }, (_, i) => ({
		id: `tx${i}`,
		time: now - (3 - i) * 3600,
		description: i === 1 ? 'На банку «Відпустка»' : `Shop ${i}`,
		mcc: 5411,
		hold: false,
		amount: i === 2 ? 50000 : -10000, // -100, -100, +500 UAH
		operationAmount: i === 2 ? 50000 : -10000,
		currencyCode: 980,
		commissionRate: 0,
		cashbackAmount: 0,
		balance: [90000, 80000, 130000][i]! + 100000, // includes 1000 UAH credit limit
	}));
	const server = fakeServer((req, url) => {
		if (req.headers.get('x-token') !== 'tok')
			return json({ errorDescription: "Unknown 'X-Token'" }, 403);
		if (url.pathname === '/personal/client-info') {
			return json({
				accounts: [
					{
						id: 'acc1',
						balance: 230000,
						creditLimit: 100000,
						type: 'black',
						currencyCode: 980,
						maskedPan: ['537541******1234'],
						iban: 'UA01',
					},
					{
						id: 'acc2',
						balance: 0,
						creditLimit: 0,
						type: 'white',
						currencyCode: 840,
						maskedPan: ['444111******9999'],
						iban: 'UA02',
					},
				],
				jars: [
					{ id: 'jar1', title: 'Відпустка', currencyCode: 980, balance: 10000, goal: 1000000 },
				],
			});
		}
		if (url.pathname.startsWith('/personal/statement/acc1/')) return json([...items].reverse());
		if (url.pathname.startsWith('/personal/statement/')) return json([]);
		return json({}, 404);
	});
	/** The context of a connector whose only server is this bank. */
	const at = (bank: typeof server, state: Record<string, any> = {}) =>
		ctx(state, new FakeWorld({ servers: { 'api.monobank.ua': bank } }));

	test('cards as transaction accounts, own funds, jar transfers, jars as snapshots', async () => {
		const state: Record<string, any> = {};
		const c = new MonobankConnector(
			'mono',
			'monobank',
			undefined,
			{ token: 'tok', accounts: ['1234'] },
			at(server, state),
		);
		const accs = await c.fetch();
		expect(accs.map((a) => a.key)).toEqual(['mono:acc1', 'mono:jar:jar1']);
		const card = accs[0]!;
		expect(card.currency).toBe('UAH');
		expect(card.currentBalance).toBe('1300');
		expect(card.name).toBe('Monobank black UAH *1234');
		expect(card.transactions!.map((t) => [t.id, t.amount, t.balanceAfter])).toEqual([
			['tx0', '-100', '900'],
			['tx1', '-100', '800'],
			['tx2', '500', '1300'],
		]);
		// The minute of the operation and its amount: records already written carry this text.
		expect(card.transactions![1]!.transfer).toEqual({
			group: `monobank:${Math.floor(items[1]!.time / 60)}:10000`,
		});
		expect(card.transactions![0]!.transfer).toBeUndefined();
		expect(card.transactions![0]!.original).toEqual({ amount: '-100', currency: 'UAH' });
		expect(card.transactions![0]!.metadata).toEqual({
			hold: false,
			mcc: 5411,
			cashback: '0',
			commission: '0',
		});
		expect(accs[1]!.holdings!.cash).toEqual({ UAH: '100' });

		expect(state.cursors).toEqual({}); // only committed after a successful write
		c.onSynced();
		expect(state.cursors.acc1).toBe(items[2]!.time);
	});

	describe('transfers between own cards', () => {
		// The last second of a minute, so the two legs of a pair fall in different minutes.
		const t = Math.floor(now / 60) * 60 - 601;
		const op = (id: string, time: number, amount: number, description: string, mcc = 4829) => ({
			...items[0]!,
			id,
			time,
			amount,
			operationAmount: amount,
			description,
			mcc,
		});
		const fetchCards = async (statements: Record<string, ReturnType<typeof op>[]>) => {
			const bank = fakeServer((_req, url) => {
				if (url.pathname === '/personal/client-info') {
					return json({
						accounts: Object.keys(statements).map((id) => ({
							id,
							balance: 0,
							creditLimit: 0,
							type: 'white',
							currencyCode: 980,
							maskedPan: [`444111******${id}`],
							iban: id,
						})),
						jars: [],
					});
				}
				const [, , , id] = url.pathname.split('/');
				return json([...(statements[id!] ?? [])].reverse());
			});
			const c = new MonobankConnector('mono', 'monobank', undefined, { token: 'tok' }, at(bank));
			const accs = await c.fetch();
			return Object.fromEntries(accs.flatMap((a) => a.transactions!).map((tx) => [tx.id, tx]));
		};

		test('the two legs become one internal transfer', async () => {
			const tx = await fetchCards({
				white: [op('out', t, -50000, 'Переказ на картку')],
				black: [op('in', t + 1, 50000, 'З Білої картки')],
			});
			expect(tx.out!.transfer).toEqual({ group: 'monobank:out' });
			expect(tx.in!.transfer).toEqual({ group: 'monobank:out' });
		});

		test('what only looks like a pair stays as it is', async () => {
			const tx = await fetchCards({
				white: [
					op('purchase', t, -70000, 'Shop', 5411),
					op('friend', t + 2, -90000, 'Друг'),
					op('earlier', t - 3000, -30000, 'Друг'),
					op('reversal-out', t + 4, -40000, 'Друг'),
					op('reversal-in', t + 5, 40000, 'Скасування'),
					op('bought', t - 6000, -11000, 'Shop', 5411),
					op('sent', t - 9000, -22000, 'Друг'),
					op('sent-more', t - 12000, -33000, 'Друг'),
				],
				black: [
					op('refund', t, 70000, 'Shop', 5411),
					op('later', t - 3000 + 300, 30000, 'Від друга'),
					op('same-sum-from-friend', t - 6000, 11000, 'Від друга'),
					op('same-sum-refund', t - 9000, 22000, 'Shop', 5411),
					op('other-sum', t - 12000, 34000, 'Від друга'),
				],
			});
			for (const id of Object.keys(tx)) expect(tx[id]!.transfer).toBeUndefined();
		});

		test('one incoming leg pairs with one outgoing leg', async () => {
			const tx = await fetchCards({
				white: [op('first', t, -50000, 'Друг'), op('second', t, -50000, 'Друг')],
				black: [op('in', t, 50000, 'З Білої картки')],
			});
			expect(['first', 'second'].filter((id) => tx[id]!.transfer)).toHaveLength(1);
		});
	});

	test('a currency code without a name stays a code', async () => {
		const bank = fakeServer((_req, url) => {
			if (url.pathname === '/personal/client-info') {
				return json({
					accounts: [{ id: 'x', balance: 0, creditLimit: 0, type: 'black', currencyCode: 980 }],
				});
			}
			return json([{ ...items[0]!, operationAmount: -400, currencyCode: 36 }]);
		});
		const c = new MonobankConnector('mono', 'monobank', undefined, { token: 'tok' }, at(bank));
		const accs = await c.fetch();
		expect(accs[0]!.transactions![0]!.original).toEqual({ amount: '-4', currency: '36' });
	});

	test('an idle card costs one request on the next pass', async () => {
		const old = now - 200 * 86400;
		let requests: Record<string, number> = {};
		const idle = fakeServer((_req, url) => {
			if (url.pathname === '/personal/client-info') {
				return json({
					accounts: ['empty', 'stale'].map((id) => ({
						id,
						balance: 0,
						creditLimit: 0,
						type: 'white',
						currencyCode: 980,
						maskedPan: [`444111******${id}`],
						iban: id,
					})),
					jars: [],
				});
			}
			const [, , , id, from, to] = url.pathname.split('/');
			requests[id!] = (requests[id!] ?? 0) + 1;
			const holdsTheOldOne = id === 'stale' && Number(from) <= old && old <= Number(to);
			return json(holdsTheOldOne ? [{ ...items[0]!, id: 'old', time: old }] : []);
		});
		const c = new MonobankConnector(
			'mono',
			'monobank',
			undefined,
			{ token: 'tok', history_days: 308 },
			at(idle),
		);

		await c.fetch();
		expect(requests.empty).toBeGreaterThan(1);
		c.onSynced();

		requests = {};
		await c.fetch();
		expect(requests).toEqual({ empty: 1, stale: 1 });
	});

	test("same-second operations keep the API's order", async () => {
		const t = now - 100;
		const srv = fakeServer((_req, url) => {
			if (url.pathname === '/personal/client-info') {
				return json({
					accounts: [{ id: 'x', balance: 0, creditLimit: 0, type: 'black', currencyCode: 980 }],
				});
			}
			// newest first, as the API returns: the fee (zzz) was booked after the purchase (aaa)
			return json([
				{
					id: 'zzz-fee',
					time: t,
					description: 'fee',
					mcc: 0,
					hold: false,
					amount: -100,
					operationAmount: -100,
					currencyCode: 980,
					commissionRate: 0,
					cashbackAmount: 0,
					balance: 0,
				},
				{
					id: 'aaa-buy',
					time: t,
					description: 'buy',
					mcc: 0,
					hold: false,
					amount: -1000,
					operationAmount: -1000,
					currencyCode: 980,
					commissionRate: 0,
					cashbackAmount: 0,
					balance: 100,
				},
			]);
		});
		const c = new MonobankConnector(
			'm',
			'monobank',
			undefined,
			{ token: 'tok', jars: false },
			at(srv),
		);
		const [acc] = await c.fetch();
		expect(acc!.transactions!.map((x) => x.id)).toEqual(['aaa-buy', 'zzz-fee']);
	});

	test('bad token surfaces an error', async () => {
		const c = new MonobankConnector('mono', 'monobank', undefined, { token: 'bad' }, at(server));
		await expect(c.fetch()).rejects.toThrow(/403/);
	});

	test('a note ends with its MCC, for the rules that sort it into a category', async () => {
		const c = new MonobankConnector(
			'mono',
			'monobank',
			undefined,
			{ token: 'tok', accounts: ['1234'] },
			at(server),
		);
		const [card] = await c.fetch();
		expect(card!.transactions![0]!.description).toBe('Shop 0 [mcc 5411]');
		expect(c.spendingRules()).toBe(MCC_RULES);
	});

	test('categories: false leaves the notes and the reports alone', async () => {
		const c = new MonobankConnector(
			'mono',
			'monobank',
			undefined,
			{ token: 'tok', accounts: ['1234'], categories: false },
			at(server),
		);
		const [card] = await c.fetch();
		expect(card!.transactions![0]!.description).toBe('Shop 0');
		expect(c.spendingRules()).toEqual([]);
	});
	const card = (id: string) => ({
		id,
		balance: 0,
		creditLimit: 0,
		type: 'black',
		currencyCode: 980,
	});
	const op = (id: string, time: number) => ({ ...items[0]!, id, time });

	/**
	 * One connector with a bank and a clock of its own. The bank gives up after ten requests: a
	 * loop that never ends fails its case instead of hanging the run.
	 */
	const limited = (
		handler: Handler,
		state: Record<string, any> = {},
		saveState: () => void = () => {},
	) => {
		let asked = 0;
		const bank = fakeServer((req, url) => {
			if (++asked > 10) throw new Error('asked too often');
			return handler(req, url);
		});
		const world = new FakeWorld({ servers: { 'api.monobank.ua': bank } });
		const connector = new MonobankConnector(
			'mono',
			'monobank',
			undefined,
			{ token: 'tok' },
			{ ...ctx(state, world), saveState },
		);
		return { connector, bank, world };
	};
	const oneCard =
		(statement: (url: URL) => unknown = () => []): Handler =>
		(_req, url) =>
			json(url.pathname === '/personal/client-info' ? { accounts: [card('x')] } : statement(url));
	const jarOnly = {
		accounts: [],
		jars: [{ id: 'j', title: 'Trip', currencyCode: 980, balance: 100 }],
	};

	describe('the rate limit', () => {
		test('a request waits until a minute after the one before', async () => {
			const { connector, bank, world } = limited(oneCard());
			await connector.fetch();
			expect(bank.calls).toHaveLength(2);
			expect(world.waits).toEqual([61_000]);
		});

		test('a restart within the minute waits for the rest of it', async () => {
			const { connector, world } = limited(oneCard(), { lastCallAt: NOW.getTime() - 20_000 });
			await connector.fetch();
			expect(world.waits[0]).toBe(41_000);
		});

		test('the time of a request is saved before the request is sent', async () => {
			const state: Record<string, any> = {};
			let saved: unknown;
			const seen: unknown[] = [];
			const answer = oneCard();
			const { connector } = limited(
				(req, url) => {
					seen.push(saved);
					return seen.length === 1 ? json({}, 429) : answer(req, url);
				},
				state,
				() => (saved = state.lastCallAt),
			);
			await connector.fetch();
			expect(seen).toEqual([0, 1, 2].map((i) => NOW.getTime() + i * 61_000));
		});

		test('a 429 is asked again after the interval', async () => {
			let asked = 0;
			const { connector, world } = limited(() => (++asked <= 2 ? json({}, 429) : json(jarOnly)));
			const accounts = await connector.fetch();
			expect(accounts.map((a) => a.key)).toEqual(['mono:jar:j']);
			expect(world.waits).toEqual([61_000, 61_000]);
		});

		test('the third 429 fails the connector', async () => {
			const { connector, bank } = limited(() => json({}, 429));
			await expect(connector.fetch()).rejects.toThrow('HTTP 429');
			expect(bank.calls).toHaveLength(3);
		});

		test('a network failure is asked again once, after a second', async () => {
			let asked = 0;
			const failing = (times: number) => () => {
				if (++asked <= times) throw new Error('connection reset');
				return json(jarOnly);
			};

			const once = limited(failing(1));
			const accounts = await once.connector.fetch();
			expect(accounts.map((a) => a.key)).toEqual(['mono:jar:j']);
			expect(once.world.waits[0]).toBe(1000);

			asked = 0;
			const twice = limited(failing(2));
			await expect(twice.connector.fetch()).rejects.toThrow('connection reset');
			expect(twice.bank.calls).toHaveLength(2);
		});
	});

	describe('the statement', () => {
		const statements = (bank: { calls: { path: string }[] }) =>
			bank.calls.map((c) => c.path).filter((p) => p.startsWith('/personal/statement/'));
		/** 500 operations a second apart, newest first: a full page. */
		const fullPage = Array.from({ length: 500 }, (_, i) => op(`op${i}`, now - 100 - i));

		test('the first import asks for 31 days up to now', async () => {
			const { connector, bank } = limited(oneCard());
			await connector.fetch();
			expect(statements(bank)).toEqual([`/personal/statement/x/${now - 31 * 86400}/${now}`]);
		});

		test('a full page goes on below its oldest operation', async () => {
			const oldest = now - 599;
			const from = now - 31 * 86400;
			const { connector, bank } = limited(
				oneCard((url) =>
					url.pathname.endsWith(`/${now}`) ? fullPage : [fullPage[499]!, op('last', oldest - 1)],
				),
			);
			const [account] = await connector.fetch();
			expect(statements(bank)).toEqual([
				`/personal/statement/x/${from}/${now}`,
				`/personal/statement/x/${from}/${oldest}`,
			]);
			expect(account!.transactions!.map((t) => t.id)).toEqual([
				'last',
				...fullPage.map((x) => x.id).reverse(),
			]);
		});

		test('a full page within one second does not ask for itself again', async () => {
			const { connector, bank } = limited(
				oneCard(() => Array.from({ length: 500 }, (_, i) => op(`op${i}`, now))),
			);
			await connector.fetch();
			expect(statements(bank)).toHaveLength(1);
		});
	});
});

describe('mcc rules', () => {
	const categories = (note: string) =>
		MCC_RULES.filter((r) => new RegExp(r.pattern).test(note)).map((r) => r.categoryId);
	const of = (mcc: number) => categories(`Shop ${mccTag(mcc)}`);

	test('a code lands in its category', () => {
		expect(of(5411)).toEqual(['cat_groceries']);
		expect(of(5812)).toEqual(['cat_food_restaurants']);
		expect(of(4121)).toEqual(['cat_transport_rideshare']);
		expect(of(5912)).toEqual(['cat_health_pharmacy']);
		expect(of(5734)).toEqual(['cat_bills_software']);
		expect(of(3000)).toEqual(['cat_travel']);
		expect(of(3999)).toEqual(['cat_travel']);
		expect(of(5262)).toEqual(['cat_shopping_online']);
		expect(of(4215)).toEqual(['cat_shopping_online']);
		expect(of(5137)).toEqual(['cat_shopping_clothing']);
		expect(of(2741)).toEqual(['cat_bills_subscriptions']);
		expect(of(5192)).toEqual(['cat_bills_subscriptions']);
		expect(of(7277)).toEqual(['cat_other_expense']);
		expect(of(8999)).toEqual(['cat_other_expense']);
	});

	test('money moves stay uncategorized: they say nothing about what was bought', () => {
		for (const mcc of [0, 4829, 6010, 6011, 6012, 6051, 6538, 6540]) expect(of(mcc)).toEqual([]);
	});

	test('no code belongs to two categories', () => {
		for (let mcc = 0; mcc <= 9999; mcc++) expect(of(mcc).length).toBeLessThanOrEqual(1);
	});

	test('only the tag at the end of a note counts', () => {
		expect(categories('Paid [mcc 5411] by mistake [mcc 4829]')).toEqual([]);
		expect(categories('5411')).toEqual([]);
	});

	test("every target is a category Wealthfolio 3.12's database has", () => {
		const seeded = new Set(
			[
				'housing housing_rent housing_utilities housing_insurance housing_maintenance housing_furnishing',
				'groceries food food_restaurants food_coffee food_delivery food_alcohol',
				'transport transport_gas transport_parking transport_public transport_rideshare',
				'transport_maintenance transport_insurance',
				'shopping shopping_clothing shopping_electronics shopping_home shopping_online',
				'entertainment entertainment_streaming entertainment_movies entertainment_games',
				'entertainment_hobbies entertainment_sports',
				'health health_medical health_pharmacy health_dental health_vision health_fitness health_insurance',
				'bills bills_phone bills_internet bills_subscriptions bills_software',
				'personal education travel gifts fees fees_bank fees_atm fees_interest fees_late other_expense',
			]
				.join(' ')
				.split(' ')
				.map((id) => `cat_${id}`),
		);
		for (const r of MCC_RULES) expect(seeded.has(r.categoryId)).toBe(true);
	});
});

// ---------------------------------------------------------------- the world

test('a connector is built with the world it was given', async () => {
	const world = new FakeWorld({ time: new Date('2029-03-04T05:06:07Z') });
	const dir = mkdtempSync(join(tmpdir(), 'wf-sync-build-'));
	try {
		const config = {
			...makeConfig(dir),
			connectors: [{ id: 'cash', type: 'manual', enabled: true, options: {} }],
		};

		const { connectors } = await buildConnectors(
			config,
			new State(config.stateFile),
			world,
			ctx().log,
		);

		expect(connectors.map((c) => c.now().toISOString())).toEqual(['2029-03-04T05:06:07.000Z']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- plugins

test('a plugin outside the repo reaches the network through the same world', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'wf-sync-plugin-'));
	writeFileSync(
		join(dir, 'remote-bank.ts'),
		`import { Connector, HoldingsSnapshot, type AccountData } from 'wf-sync';

export default class RemoteBank extends Connector {
	async fetch(): Promise<AccountData[]> {
		const { balance } = await this.http<{ balance: number }>('https://bank.example/balance');
		await this.sleep(2000);
		const raw = await this.request('https://bank.example/currency');
		const currency = await raw.text();
		const snap = new HoldingsSnapshot();
		snap.addCash(currency, String(balance));
		const name = this.now().toISOString();
		return [{ key: this.id, name, currency, accountType: 'CASH', holdings: snap }];
	}
}
`,
	);
	const bank = fakeServer((_req, url) =>
		url.pathname === '/balance' ? json({ balance: 17 }) : new Response('PLN'),
	);
	const world = new FakeWorld({ servers: { 'bank.example': bank } });
	try {
		const Cls = await resolveConnector('./remote-bank.ts', dir);
		const c = new Cls('remote', './remote-bank.ts', undefined, {}, ctx({}, world));

		const [acc] = await c.fetch();

		expect(acc!.holdings!.cash).toEqual({ PLN: '17' });
		expect(acc!.name).toBe(new Date(NOW.getTime() + 2000).toISOString());
		expect(world.waits).toEqual([2000]);
		expect(bank.calls.map((x) => x.path)).toEqual(['/balance', '/currency']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the SDK gives no way around the world', async () => {
	expect(Object.keys(await import('../src/sdk.ts')).sort()).toEqual([
		'Connector',
		'HoldingsSnapshot',
		'HttpError',
		'abs',
		'add',
		'cmp',
		'fromUnits',
		'isZero',
		'neg',
		'sub',
		'toNumber',
	]);
});

test('plugin loading by path', async () => {
	const Cls = await resolveConnector('./example-bank.ts', `${import.meta.dir}/../plugins`);
	const c = new Cls('ex', './example-bank.ts', 'Test', { balance: 42, currency: 'EUR' }, ctx());
	const [acc] = await c.fetch();
	expect(acc!.holdings!.cash).toEqual({ EUR: '42' });
	await expect(resolveConnector('nope')).rejects.toThrow(/Unknown connector type/);
});
