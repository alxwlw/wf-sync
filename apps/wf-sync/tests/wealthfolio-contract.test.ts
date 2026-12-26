/** What both adapters of `Wealthfolio` do, told in the words of the interface alone. */

import { beforeEach, describe, expect, test } from 'bun:test';

import type { Entry } from '../src/book.ts';
import { type CashTransaction, HoldingsSnapshot } from '../src/models.ts';
import { WealthfolioClient } from '../src/wealthfolio-http.ts';
import { AlreadyRecorded, type Category, type Wealthfolio } from '../src/wealthfolio.ts';
import { FakeWorld } from './fake-world.ts';
import { quietLog } from './helpers.ts';
import { MemoryWealthfolio } from './memory-wealthfolio.ts';
import { fakeWealthfolio, WEALTHFOLIO } from './wealthfolio-server.ts';

/** What Wealthfolio holds before the test starts. */
interface Given {
	categories?: Category[];
	/** Present and undefined → no base currency is chosen. */
	baseCurrency?: string | undefined;
	quoted?: { assetId: string; at: Date; usd: number }[];
}

interface Opened {
	wf: Wealthfolio;
	seed(given: Given): void;
	/** The interface has no way to read it back. */
	baseCurrency(): unknown;
}

function openMemory(): Opened {
	const wf = new MemoryWealthfolio();
	return {
		wf,
		seed(given) {
			wf.categoryList.push(...(given.categories ?? []));
			if ('baseCurrency' in given) wf.baseCurrency = given.baseCurrency;
			for (const q of given.quoted ?? []) wf.quotes.set(q.assetId, { at: q.at, usd: q.usd });
		},
		baseCurrency: () => wf.baseCurrency,
	};
}

function openHttp(): Opened {
	const server = fakeWealthfolio();
	return {
		wf: new WealthfolioClient(
			WEALTHFOLIO,
			'pw',
			new FakeWorld({ servers: { 'wealthfolio.test': server } }),
			quietLog,
		),
		seed(given) {
			const { db } = server;
			for (const c of given.categories ?? [])
				db.categories.push({ id: c.id, name: c.name, parentId: c.parentId ?? null });
			if ('baseCurrency' in given) db.settings.baseCurrency = given.baseCurrency;
			for (const q of given.quoted ?? [])
				db.latest[q.assetId] = { quote: { timestamp: q.at.toISOString(), close: q.usd } };
		},
		baseCurrency: () => server.db.settings.baseCurrency,
	};
}

const since = new Date('2026-10-01T00:00:00Z');
const later = new Date('2026-10-02T09:30:00Z');

const card = { key: 'bank:card', currency: 'UAH' };
const jar = { key: 'bank:jar', currency: 'EUR' };

const operation = (id: string, amount: string, extra: Partial<CashTransaction> = {}): Entry => ({
	kind: 'operation',
	operation: { id, time: later, amount, currency: 'UAH', ...extra },
});

const rule = (id: string, pattern: string, categoryId: string) => ({
	id,
	name: pattern,
	pattern,
	categoryId,
});

describe.each([
	['memory', openMemory],
	['http', openHttp],
])('the %s adapter', (_name, open) => {
	let opened: Opened;
	let wf: Wealthfolio;
	beforeEach(() => {
		opened = open();
		wf = opened.wf;
	});

	const newAccount = async (key: string) =>
		wf.createAccount({
			key,
			name: `Account ${key}`,
			currency: 'UAH',
			accountType: 'CASH',
			transactions: [],
		});

	/** An account in the spending reports, with a rule for each of two categories. */
	const reported = async () => {
		const { id } = await newAccount(card.key);
		await wf.joinSpendingReports(id);
		await wf.putSpendingRule(rule('r1', 'Market', 'cat_groceries'));
		await wf.putSpendingRule(rule('r2', 'Cinema', 'cat_fun'));
		return id;
	};

	test('a created account is listed with its key and mode', async () => {
		const bank = await newAccount('bank:card');
		const exchange = await wf.createAccount({
			key: 'exchange',
			name: 'Exchange',
			currency: 'USD',
			accountType: 'CRYPTOCURRENCY',
			group: 'Crypto',
			holdings: new HoldingsSnapshot(),
		});

		expect(bank).toEqual({
			id: bank.id,
			name: 'Account bank:card',
			key: 'bank:card',
			mode: 'TRANSACTIONS',
		});
		expect(exchange).toEqual({
			id: exchange.id,
			name: 'Exchange',
			key: 'exchange',
			mode: 'HOLDINGS',
		});
		expect(exchange.id).not.toBe(bank.id);
		expect(await wf.accounts()).toEqual([bank, exchange]);
	});

	test('a created coin is listed in capitals, with its mode', async () => {
		const btc = await wf.createAsset('btc', undefined, 'MANUAL');
		const eth = await wf.createAsset('ETH', 'Ether', 'MARKET');

		expect(btc).toEqual({ id: btc.id, symbol: 'BTC', mode: 'MANUAL' });
		expect(eth.id).not.toBe(btc.id);
		expect(await wf.assets()).toEqual([btc, { id: eth.id, symbol: 'ETH', mode: 'MARKET' }]);
	});

	test('a changed quote mode is listed', async () => {
		const btc = await wf.createAsset('btc', undefined, 'MARKET');
		const eth = await wf.createAsset('eth', undefined, 'MARKET');
		await wf.setQuoteMode(btc.id, 'MANUAL');

		expect(await wf.assets()).toEqual([{ id: btc.id, symbol: 'BTC', mode: 'MANUAL' }, eth]);
	});

	test('held entries are signed and of the account only', async () => {
		const { id } = await newAccount(card.key);
		const other = await newAccount('bank:other');
		await wf.addEntries(id, card, [
			{ kind: 'opening', id: 'opening', time: since, amount: '-1000' },
			operation('a', '-168'),
			operation('b', '50'),
			{ kind: 'adjustment', id: 'adj-1', time: later, amount: '5' },
		]);
		await wf.addEntries(other.id, card, [operation('elsewhere', '-7')]);
		await wf.addEntries(id, jar, [operation('other-key', '-9')]);

		expect(await wf.heldEntries(id, card.key)).toEqual([
			{ id: 'opening', amount: '-1000' },
			{ id: 'a', amount: '-168' },
			{ id: 'b', amount: '50' },
			{ id: 'adj-1', amount: '5' },
		]);
	});

	test('a batch with a record Wealthfolio has is refused whole', async () => {
		const { id } = await newAccount(card.key);
		const other = await newAccount('bank:other');
		await wf.addEntries(id, card, [operation('a', '-168')]);

		const batch = [operation('b', '-1'), operation('a', '-168'), operation('c', '-2')];
		await expect(wf.addEntries(id, card, batch)).rejects.toBeInstanceOf(AlreadyRecorded);
		// The record is taken in the whole of Wealthfolio, not in one account.
		await expect(wf.addEntries(other.id, card, batch)).rejects.toBeInstanceOf(AlreadyRecorded);
		expect(await wf.heldEntries(id, card.key)).toEqual([{ id: 'a', amount: '-168' }]);
		expect(await wf.heldEntries(other.id, card.key)).toEqual([]);
	});

	test('a batch that repeats an id is refused whole', async () => {
		const { id } = await newAccount(card.key);
		const batch = [operation('a', '-1'), operation('b', '-2'), operation('a', '-1')];

		await expect(wf.addEntries(id, card, batch)).rejects.toBeInstanceOf(AlreadyRecorded);
		expect(await wf.heldEntries(id, card.key)).toEqual([]);
	});

	test('an operation id taken by another account key is not a duplicate', async () => {
		const { id } = await newAccount(card.key);
		await wf.addEntries(id, card, [operation('a', '-168')]);
		await wf.addEntries(id, jar, [operation('a', '-9')]);

		expect(await wf.heldEntries(id, card.key)).toEqual([{ id: 'a', amount: '-168' }]);
		expect(await wf.heldEntries(id, jar.key)).toEqual([{ id: 'a', amount: '-9' }]);
	});

	test('charges: money spent in the asked categories since a day, with the original amount', async () => {
		const id = await reported();
		await wf.addEntries(id, card, [
			operation('match', '-168', {
				description: 'Market one',
				original: { amount: '-4', currency: 'USD' },
			}),
			// No currency of its own: the one of the account.
			operation('first', '-20', { description: 'Market two', time: since, currency: '' }),
			operation('fun', '-30', { description: 'Cinema' }),
			// The currency of the operation goes before the one of the account.
			operation('abroad', '-11', { description: 'Market abroad', currency: 'EUR' }),
			operation('old', '-40', {
				description: 'Market old',
				time: new Date(since.getTime() - 1),
			}),
			operation('refund', '50', { description: 'Market refund' }),
			operation('unsorted', '-60', { description: 'Bakery' }),
		]);

		expect(await wf.charges(['cat_groceries'], since)).toEqual([
			{
				categoryId: 'cat_groceries',
				date: '2026-10-02',
				charged: { amount: '168', currency: 'UAH' },
				original: { amount: '-4', currency: 'USD' },
			},
			{
				categoryId: 'cat_groceries',
				date: '2026-10-01',
				charged: { amount: '20', currency: 'UAH' },
			},
			{
				categoryId: 'cat_groceries',
				date: '2026-10-02',
				charged: { amount: '11', currency: 'EUR' },
			},
		]);
		expect(
			(await wf.charges(['cat_groceries', 'cat_fun'], since)).map((c) => c.charged.amount),
		).toEqual(['168', '20', '30', '11']);
	});

	test('a rule put again under its id replaces it, in its old place', async () => {
		const { id } = await newAccount(card.key);
		await wf.joinSpendingReports(id);
		await wf.putSpendingRule(rule('r1', 'Market', 'cat_groceries'));
		await wf.putSpendingRule(rule('r2', 'Market', 'cat_rent'));
		await wf.putSpendingRule(rule('r1', 'Market', 'cat_fun'));
		await wf.addEntries(id, card, [operation('a', '-7', { description: 'Market' })]);

		expect(await wf.charges(['cat_groceries', 'cat_rent'], since)).toEqual([]);
		expect((await wf.charges(['cat_fun'], since)).map((c) => c.charged.amount)).toEqual(['7']);
	});

	test('a parent category does not include its children', async () => {
		opened.seed({
			categories: [
				{ id: 'cat_food', name: 'Food' },
				{ id: 'cat_groceries', name: 'Groceries', parentId: 'cat_food' },
			],
		});
		const id = await reported();
		await wf.addEntries(id, card, [operation('a', '-7', { description: 'Market' })]);

		expect(await wf.charges(['cat_food'], since)).toEqual([]);
		expect((await wf.charges(['cat_groceries'], since)).map((c) => c.charged.amount)).toEqual([
			'7',
		]);
	});

	test('an own transfer is not a charge', async () => {
		const id = await reported();
		await wf.addEntries(id, card, [
			operation('move', '-500', { description: 'Market', transfer: { group: 'g1' } }),
			operation('buy', '-7', { description: 'Market' }),
		]);

		expect((await wf.charges(['cat_groceries'], since)).map((c) => c.charged.amount)).toEqual([
			'7',
		]);
	});

	test('an account outside the reports has no charges', async () => {
		const id = await reported();
		const outside = await newAccount(jar.key);
		await wf.addEntries(id, card, [operation('a', '-7', { description: 'Market' })]);
		await wf.addEntries(outside.id, jar, [operation('a', '-9', { description: 'Market' })]);

		expect((await wf.charges(['cat_groceries'], since)).map((c) => c.charged.amount)).toEqual([
			'7',
		]);
	});

	test('joining twice is fine', async () => {
		const id = await reported();
		const second = await newAccount(jar.key);
		await wf.joinSpendingReports(second.id);
		await wf.joinSpendingReports(id);
		await wf.addEntries(id, card, [operation('a', '-7', { description: 'Market' })]);
		await wf.addEntries(second.id, jar, [operation('a', '-9', { description: 'Market' })]);

		// Neither a repeated join nor the join of another account takes one out.
		expect((await wf.charges(['cat_groceries'], since)).map((c) => c.charged.amount)).toEqual([
			'7',
			'9',
		]);
	});

	test('a base currency is set only when there is none', async () => {
		opened.seed({ baseCurrency: undefined });
		expect(await wf.ensureBaseCurrency('EUR')).toBe(true);
		expect(opened.baseCurrency()).toBe('EUR');
		expect(await wf.ensureBaseCurrency('USD')).toBe(false);
		expect(opened.baseCurrency()).toBe('EUR');

		opened.seed({ baseCurrency: 'GBP' });
		expect(await wf.ensureBaseCurrency('USD')).toBe(false);
		expect(opened.baseCurrency()).toBe('GBP');
	});

	test('last quotes hold only the assets that had one', async () => {
		opened.seed({ quoted: [{ assetId: 'quoted', at: later, usd: 2.5 }] });
		expect(await wf.lastQuotes(['quoted', 'silent'])).toEqual(
			new Map([['quoted', { at: later, usd: 2.5 }]]),
		);
	});

	test('categories are listed with their parents', async () => {
		const categories = [
			{ id: 'cat_food', name: 'Food' },
			{ id: 'cat_groceries', name: 'Groceries', parentId: 'cat_food' },
		];
		opened.seed({ categories });
		expect(await wf.categories()).toEqual(categories);
	});
});

/** What the engine tests use and the interface knows nothing of. */
describe('MemoryWealthfolio alone', () => {
	const entries = [operation('a', '-168')];

	test('a failed write stores nothing, once, and only for the account key asked', async () => {
		const wf = new MemoryWealthfolio();
		wf.failEntriesOnce(card.key);
		await wf.addEntries('acc1', jar, entries);
		const failed = wf.addEntries('acc1', card, entries);
		await expect(failed).rejects.toThrow('nothing was stored');
		await expect(failed).rejects.not.toBeInstanceOf(AlreadyRecorded);
		expect(await wf.heldEntries('acc1', card.key)).toEqual([]);
		await wf.addEntries('acc1', card, entries);
		expect(await wf.heldEntries('acc1', card.key)).toEqual([{ id: 'a', amount: '-168' }]);

		wf.failEntriesOnce();
		await expect(wf.addEntries('acc1', card, [operation('b', '-1')])).rejects.toThrow(
			'nothing was stored',
		);
	});

	test('a lost answer comes after the batch is stored, once', async () => {
		const wf = new MemoryWealthfolio();
		wf.loseAnswerOnce();
		const lost = wf.addEntries('acc1', card, entries);
		await expect(lost).rejects.toThrow('answer was lost');
		await expect(lost).rejects.not.toBeInstanceOf(AlreadyRecorded);
		expect(await wf.heldEntries('acc1', card.key)).toEqual([{ id: 'a', amount: '-168' }]);
		await wf.addEntries('acc1', card, [operation('b', '-1')]);
	});

	test('spending reports and settings can be out of reach', async () => {
		const wf = new MemoryWealthfolio();
		wf.spendingFails = true;
		wf.settingsFail = true;
		await expect(wf.joinSpendingReports('acc1')).rejects.toThrow('spending reports');
		await expect(wf.putSpendingRule(rule('r1', 'Market', 'cat_fun'))).rejects.toThrow(
			'spending rules',
		);
		await expect(wf.ensureBaseCurrency('EUR')).rejects.toThrow('settings');
		expect([...wf.joined]).toEqual(['enrolled-by-hand']);
		expect(wf.rules).toEqual([]);
	});

	test('what was written is kept, with the calls in order', async () => {
		const wf = new MemoryWealthfolio();
		await wf.login();
		await wf.createAccount({
			key: 'exchange',
			name: 'Exchange',
			currency: 'EUR',
			accountType: 'CRYPTOCURRENCY',
			group: 'Crypto',
			holdings: new HoldingsSnapshot(),
		});
		const coin = await wf.createAsset('jto', 'Jito', 'MARKET');
		const positions = [{ assetId: coin.id, symbol: 'JTO', quantity: '10' }];
		await wf.saveSnapshot('acc1', positions, { EUR: '50' });
		await wf.setQuoteMode(coin.id, 'MANUAL');
		await wf.putQuote(coin.id, 2, later);
		await wf.refreshQuotes(['asset9', coin.id]);
		await wf.putSpendingRule(rule('r1', 'Market', 'cat_fun'));
		await wf.putSpendingRule(rule('r1', 'Cinema', 'cat_fun'));

		expect(wf.stored).toEqual([
			{
				id: 'acc1',
				name: 'Exchange',
				key: 'exchange',
				mode: 'HOLDINGS',
				accountType: 'CRYPTOCURRENCY',
				currency: 'EUR',
				group: 'Crypto',
			},
		]);
		expect(wf.coins).toEqual([{ id: coin.id, symbol: 'JTO', mode: 'MANUAL', name: 'Jito' }]);
		expect(wf.snapshots).toEqual([{ accountId: 'acc1', positions, cash: { EUR: '50' } }]);
		expect(wf.prices).toEqual([{ assetId: coin.id, usd: 2, at: later }]);
		expect(wf.refreshed).toEqual([['asset9', coin.id]]);
		expect(wf.rules.map((r) => r.pattern)).toEqual(['Market', 'Cinema']);
		expect(wf.calls).toEqual([
			'login',
			'createAccount',
			'createAsset',
			'saveSnapshot',
			'setQuoteMode',
			'putQuote',
			'refreshQuotes',
			'putSpendingRule',
			'putSpendingRule',
		]);
	});

	test('every method is recorded by its name', async () => {
		const wf = new MemoryWealthfolio();
		await wf.login();
		await wf.ensureBaseCurrency('EUR');
		await wf.accounts();
		await wf.createAccount({
			key: card.key,
			name: 'Card',
			currency: 'UAH',
			accountType: 'CASH',
			transactions: [],
		});
		await wf.saveSnapshot('acc1', [], {});
		await wf.addEntries('acc1', card, entries);
		await wf.heldEntries('acc1', card.key);
		await wf.assets();
		await wf.createAsset('jto', undefined, 'MARKET');
		await wf.setQuoteMode('asset2', 'MANUAL');
		await wf.lastQuotes(['asset2']);
		await wf.putQuote('asset2', 2, later);
		await wf.refreshQuotes(['asset2']);
		await wf.joinSpendingReports('acc1');
		await wf.putSpendingRule(rule('r1', 'Market', 'cat_fun'));
		await wf.categories();
		await wf.charges(['cat_fun'], since);

		expect(wf.calls).toEqual([
			'login',
			'ensureBaseCurrency',
			'accounts',
			'createAccount',
			'saveSnapshot',
			'addEntries',
			'heldEntries',
			'assets',
			'createAsset',
			'setQuoteMode',
			'lastQuotes',
			'putQuote',
			'refreshQuotes',
			'joinSpendingReports',
			'putSpendingRule',
			'categories',
			'charges',
		]);
	});

	test('what is stored does not change with the objects passed in or out', async () => {
		const wf = new MemoryWealthfolio();
		const passed = operation('a', '-168', {
			description: 'Market',
			original: { amount: '-4', currency: 'USD' },
		});
		const cash = { EUR: '50' };
		const asked = ['asset1'];
		const position = { assetId: 'asset1', symbol: 'JTO', quantity: '10' };
		const put = rule('r1', 'Market', 'cat_fun');
		const at = new Date(later);
		wf.categoryList.push({ id: 'cat_fun', name: 'Fun' });
		wf.quotes.set('asset1', { at: new Date(later), usd: 2 });
		await wf.addEntries('acc1', card, [passed]);
		await wf.saveSnapshot('acc1', [position], cash);
		await wf.refreshQuotes(asked);
		await wf.joinSpendingReports('acc1');
		await wf.putSpendingRule(put);
		await wf.putQuote('asset1', 2, at);

		if (passed.kind === 'operation') passed.operation.original!.amount = '-9';
		position.quantity = '99';
		cash.EUR = '99';
		asked.push('asset2');
		(await wf.charges(['cat_fun'], since))[0]!.original!.amount = '-9';
		put.pattern = 'other';
		at.setTime(0);
		(await wf.categories())[0]!.name = 'Changed';
		(await wf.lastQuotes(['asset1'])).get('asset1')!.at.setTime(0);

		expect(wf.entries[0]!.entry).toMatchObject({ operation: { original: { amount: '-4' } } });
		expect(wf.snapshots[0]!.positions[0]!.quantity).toBe('10');
		expect(wf.snapshots[0]!.cash).toEqual({ EUR: '50' });
		expect(wf.refreshed).toEqual([['asset1']]);
		expect(wf.rules[0]!.pattern).toBe('Market');
		expect(wf.prices[0]!.at).toEqual(later);
		expect(wf.categoryList[0]!.name).toBe('Fun');
		expect(wf.quotes.get('asset1')).toEqual({ at: later, usd: 2 });
	});
});
