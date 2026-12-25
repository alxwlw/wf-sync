import { beforeEach, describe, expect, test } from 'bun:test';

import type { Entry } from '../src/book.ts';
import { HttpError } from '../src/http.ts';
import type { AccountData, CashTransaction } from '../src/models.ts';
import { chargeOf, originalOf, toActivity, WealthfolioClient } from '../src/wealthfolio-http.ts';
import { AlreadyRecorded } from '../src/wealthfolio.ts';
import { FakeWorld, fakeServer, type Handler } from './fake-world.ts';
import { json, quietLog } from './helpers.ts';
import { storedActivity, WEALTHFOLIO } from './wealthfolio-server.ts';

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

	test.each([
		['the name the source gave', 'Corner Shop', 'Corner Shop'],
		['no name', undefined, undefined],
		['a blank name', '  ', undefined],
		// Wealthfolio refuses a longer one, and the whole batch with it.
		['a name of 201 characters', `${'я'.repeat(199)}🛒!`, `${'я'.repeat(199)}🛒`],
	])('the payee: %s', (_, payee, sent) => {
		expect(convert(operation('-5', { payee })).payee).toBe(sent);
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

describe('chargeOf', () => {
	const original = { amount: '-4', currency: 'USD' };
	const row = {
		...storedActivity(convert(operation('-168', { original }))),
		assignments: [
			{ taxonomyId: 'other', categoryId: 'cat_x' },
			{ taxonomyId: 'spending_categories', categoryId: 'cat_infra' },
		],
	};

	test('a stored operation reads back', () => {
		expect(chargeOf(row)).toEqual({
			categoryId: 'cat_infra',
			date: '2026-10-01',
			charged: { amount: '168', currency: 'UAH' },
			original,
		});
	});

	test('a record without an amount, a currency and a category', () => {
		const bare = { activityDate: '2026-10-01T10:00:00Z', amount: null, currency: null };
		expect(chargeOf(bare)).toEqual({
			date: '2026-10-01',
			charged: { amount: '0', currency: '?' },
		});
		expect(chargeOf({}).date).toBe('');
	});

	test('an amount entered by hand with a minus is a magnitude', () => {
		expect(chargeOf({ ...row, amount: '-7' }).charged.amount).toBe('7');
	});
});

describe('heldEntries', () => {
	let rows: Record<string, unknown>[] = [];
	/** Set → every page is full, however far the client reads. */
	let endless = false;
	const server = fakeServer(async (req, url) => {
		if (url.pathname !== '/api/v1/activities/search') return json({}, 404);
		const { page, pageSize } = (await req.json()) as { page: number; pageSize: number };
		const data = endless
			? Array.from({ length: pageSize }, () => ({ idempotencyKey: 'other' }))
			: rows.slice(page * pageSize, (page + 1) * pageSize);
		return json({ data });
	});
	const world = new FakeWorld({ servers: { 'wealthfolio.test': server } });
	const client = new WealthfolioClient(WEALTHFOLIO, undefined, world, quietLog);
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

describe('the HTTP client', () => {
	let handler: Handler = () => json({}, 404);
	const server = fakeServer((req, url) => handler(req, url));
	let world: FakeWorld;
	let from = 0;
	beforeEach(() => {
		world = new FakeWorld({ servers: { 'wealthfolio.test': server } });
		from = server.calls.length;
	});
	/** Requests of the running test, as "METHOD path". */
	const sent = () => server.calls.slice(from).map((c) => `${c.method} ${c.path.slice(7)}`);
	const bodies = () => server.calls.slice(from).map((c) => c.body);
	const client = (password?: string) =>
		new WealthfolioClient(WEALTHFOLIO, password, world, quietLog);
	const answer = (data: unknown, status = 200) => {
		handler = () => json(data, status);
	};
	const unavailable = () =>
		new Response('{"message":"unavailable"}', {
			status: 503,
			headers: { 'retry-after': '3' },
		});
	const session = (token: string) =>
		new Response('{}', { headers: { 'set-cookie': `wf_session=${token}; HttpOnly; Path=/` } });
	const caught = async (promise: Promise<unknown>): Promise<Error> => {
		try {
			await promise;
		} catch (e) {
			return e as Error;
		}
		throw new Error('nothing was thrown');
	};
	const bank: AccountData = {
		key: 'bank:card',
		name: 'Card',
		currency: 'UAH',
		accountType: 'CASH',
		transactions: [],
	};
	const entries = [operation('-5')];
	const writes = {
		addEntries: (wf: WealthfolioClient) => wf.addEntries('acc1', account, entries),
		createAccount: (wf: WealthfolioClient) => wf.createAccount(bank),
		createAsset: (wf: WealthfolioClient) => wf.createAsset('BTC', 'Bitcoin', 'MARKET'),
	};

	describe('the session', () => {
		/** Tokens the server hands out, one for each login; the requests carry them. */
		let tokens: string[] = [];
		let carried: (string | null)[] = [];
		/** A server with a password whose other routes are answered by `route`. */
		const secured = (route: Handler) => {
			tokens = ['old', 'new'];
			carried = [];
			handler = (req, url) => {
				if (url.pathname === '/api/v1/auth/status') return json({ requiresPassword: true });
				if (url.pathname === '/api/v1/auth/login') return session(tokens.shift()!);
				carried.push(req.headers.get('authorization'));
				return route(req, url);
			};
		};
		/** Answers 401 to the first `times` requests, `data` after them. */
		const expired = (times: number, data: unknown): Handler => {
			let left = times;
			return () => (left-- > 0 ? json({ error: 'unauthorized' }, 401) : json(data));
		};
		const relogin = ['GET /auth/status', 'POST /auth/login'];

		test('a refused password is an error', async () => {
			handler = (_req, url) =>
				url.pathname === '/api/v1/auth/status'
					? json({ requiresPassword: true })
					: json({ error: 'bad' }, 401);

			await expect(client('wrong').login()).rejects.toThrow('HTTP 401 for /auth/login');
		});

		test('a login without a session cookie is an error', async () => {
			answer({ authenticated: true });

			await expect(client('pw').login()).rejects.toThrow('no session cookie was returned');
		});

		test('without a password nothing is sent but the status question', async () => {
			answer({ requiresPassword: false });

			await client().login();

			expect(sent()).toEqual(['GET /auth/status']);
		});

		test('an expired session logs in once and repeats the request', async () => {
			secured(expired(1, []));
			const wf = client('pw');
			await wf.login();
			from = server.calls.length;

			expect(await wf.accounts()).toEqual([]);

			expect(sent()).toEqual(['GET /accounts', ...relogin, 'GET /accounts']);
			expect(carried).toEqual(['Bearer old', 'Bearer new']);
		});

		test('entries refused with 401 are sent again after the login, once', async () => {
			secured(expired(1, { created: [{}], errors: [] }));

			await client('pw').addEntries('acc1', account, entries);

			const bulk = 'POST /activities/bulk';
			expect(sent()).toEqual([bulk, ...relogin, bulk]);
			expect(bodies()[3]).toEqual(bodies()[0]);
		});

		test.each(['createAccount', 'createAsset'] as const)(
			'%s refused with 401 is sent again after the login',
			async (write) => {
				secured(expired(1, { id: '1' }));

				await writes[write](client('pw'));

				const post = write === 'createAccount' ? 'POST /accounts' : 'POST /assets';
				expect(sent()).toEqual([post, ...relogin, post]);
			},
		);

		test('a status question answered 401 does not start a login of its own', async () => {
			handler = (_req, url) =>
				url.pathname === '/api/v1/auth/status' ? json({ error: 'no' }, 401) : session('t');

			await client('pw').login();

			expect(sent()).toEqual(relogin);
		});

		test('a second 401 in a row is an error', async () => {
			secured(expired(Number.POSITIVE_INFINITY, []));

			await expect(client('pw').accounts()).rejects.toThrow('HTTP 401 for GET /accounts');

			expect(sent()).toEqual(['GET /accounts', ...relogin, 'GET /accounts']);
		});

		test('without a password a 401 is an error', async () => {
			answer({ error: 'unauthorized' }, 401);

			await expect(client().accounts()).rejects.toThrow('HTTP 401 for GET /accounts');

			expect(sent()).toEqual(['GET /accounts']);
		});
	});

	describe('writes that must not be repeated', () => {
		test.each(['addEntries', 'createAccount', 'createAsset'] as const)(
			'%s is sent once when the server fails',
			async (write) => {
				handler = unavailable;

				const error = await caught(writes[write](client()));

				expect(error).toBeInstanceOf(HttpError);
				expect(error.message).toContain('HTTP 503');
				expect(sent()).toHaveLength(1);
				expect(world.waits).toEqual([]);
			},
		);

		test('a read is tried three times before it fails', async () => {
			handler = unavailable;

			await expect(client().accounts()).rejects.toThrow('HTTP 503 for GET /accounts');

			expect(sent()).toHaveLength(3);
			expect(world.waits).toEqual([3000, 3000]);
		});

		test('a login is sent once when the server fails', async () => {
			handler = (_req, url) =>
				url.pathname === '/api/v1/auth/status' ? json({ requiresPassword: true }) : unavailable();

			await expect(client('pw').login()).rejects.toThrow('HTTP 503 for /auth/login');

			expect(sent()).toEqual(['GET /auth/status', 'POST /auth/login']);
			expect(world.waits).toEqual([]);
		});

		test('a snapshot is sent again', async () => {
			let failures = 1;
			handler = () => (failures-- > 0 ? unavailable() : new Response(null, { status: 200 }));

			await client().saveSnapshot('acc1', [], { USD: '5' });

			expect(sent()).toEqual(['POST /snapshots', 'POST /snapshots']);
		});
	});

	test('a request to Wealthfolio gets two minutes, the login half a minute', async () => {
		const given: [string, number][] = [];
		const fetch = world.fetch.bind(world);
		world.fetch = (url, init) => {
			given.push([new URL(url).pathname.slice(7), init.timeoutMs]);
			return fetch(url, init);
		};
		handler = (_req, url) => (url.pathname === '/api/v1/auth/login' ? session('t') : json([], 200));
		const wf = client('pw');

		await wf.login();
		await wf.accounts();

		expect(given).toEqual([
			['/auth/status', 120_000],
			['/auth/login', 30_000],
			['/accounts', 120_000],
		]);
	});

	test('a quote is stamped with the clock of the world', async () => {
		handler = () => new Response(null, { status: 204 });
		world.time = new Date('2029-03-04T05:06:07Z');

		await client().putQuote('a', 2, new Date('2028-12-31T23:00:00Z'));

		expect(bodies()).toMatchObject([
			{ timestamp: '2028-12-31T23:00:00.000Z', createdAt: '2029-03-04T05:06:07.000Z' },
		]);
	});

	describe('addEntries', () => {
		const write = () => caught(client().addEntries('acc1', account, entries));

		test.each([
			[
				'the whole request',
				400,
				{
					code: 400,
					message: 'Duplicate activity detected. A matching activity already exists.',
				},
				'Duplicate activity detected. A matching activity already exists.',
			],
			[
				'a row',
				200,
				{ created: [], errors: [{ action: 'create', message: 'Duplicate activity detected' }] },
				'Duplicate activity detected',
			],
			[
				'the database',
				400,
				{ code: 400, message: 'UNIQUE constraint failed: activities.idempotency_key' },
				'UNIQUE constraint failed: activities.idempotency_key',
			],
		])(
			'a duplicate refused by %s is AlreadyRecorded, with the text of the server',
			async (_who, status, data, text) => {
				answer(data, status);

				const error = await write();

				expect(error).toBeInstanceOf(AlreadyRecorded);
				expect(error.message).toContain(text);
				expect(error.message).toBe((error.cause as Error).message);
			},
		);

		test('the text of the refused rows is cut to 500 characters', async () => {
			const errors = [{ message: 'x'.repeat(600) }];
			answer({ created: [], errors });

			const error = await write();

			expect(error.message).toBe(
				`Wealthfolio rejected activities: ${JSON.stringify(errors).slice(0, 500)}`,
			);
		});

		test('another refusal of a row is an ordinary error', async () => {
			answer({ created: [], errors: [{ action: 'create', message: 'Unknown account' }] });

			const error = await write();

			expect(error).not.toBeInstanceOf(AlreadyRecorded);
			expect(error.message).toStartWith('Wealthfolio rejected activities: ');
			expect(error.message).toContain('Unknown account');
		});
	});

	describe('what is read', () => {
		const stored = (id: string, name: string, extra: Record<string, unknown>) => ({
			id,
			name,
			accountType: 'CASH',
			currency: 'UAH',
			...extra,
		});

		test('charges: reads every page', async () => {
			const rows = Array.from({ length: 450 }, (_, i) => ({ amount: String(i) }));
			handler = async (req) => {
				const { offset, limit } = (await req.json()) as { offset: number; limit: number };
				return json({ items: rows.slice(offset, offset + limit) });
			};

			const charges = await client().charges(['a', 'b'], new Date('2025-04-01T00:00:00Z'));

			expect(charges).toHaveLength(450);
			expect(charges.map((c) => c.charged.amount)).toEqual(rows.map((r) => r.amount));
			expect(sent()).toEqual(Array(3).fill('POST /spending/cash-activities/search'));
			expect(bodies()).toEqual(
				[0, 200, 400].map((offset) => ({
					categoryIds: ['a', 'b'],
					activityTypes: ['WITHDRAWAL'],
					startDate: '2025-04-01T00:00:00.000Z',
					offset,
					limit: 200,
				})),
			);
		});

		test('categories: a top one has no parent', async () => {
			answer({
				categories: [
					{ id: 'a', name: 'Null', parentId: null, color: 'red' },
					{ id: 'b', name: 'Child', parentId: 'a' },
					{ id: 'c', name: 'Empty', parentId: '' },
				],
			});

			expect(await client().categories()).toEqual([
				{ id: 'a', name: 'Null' },
				{ id: 'b', name: 'Child', parentId: 'a' },
				{ id: 'c', name: 'Empty' },
			]);
			expect(sent()).toEqual(['GET /taxonomies/spending_categories']);
		});

		test('accounts: the key of its own ones only, a mode only when chosen', async () => {
			const own = (providerAccountId: string) => ({ provider: 'WF_SYNC', providerAccountId });
			answer([
				stored('1', 'Own', { ...own('bank:card'), trackingMode: 'TRANSACTIONS' }),
				stored('2', 'By hand', {
					provider: null,
					providerAccountId: 'x',
					trackingMode: 'HOLDINGS',
				}),
				stored('3', 'New', { ...own('k'), trackingMode: 'NOT_SET' }),
				stored('4', 'Old', own('o')),
			]);

			expect(await client().accounts()).toEqual([
				{ id: '1', name: 'Own', key: 'bank:card', mode: 'TRANSACTIONS' },
				{ id: '2', name: 'By hand', mode: 'HOLDINGS' },
				{ id: '3', name: 'New', key: 'k' },
				{ id: '4', name: 'Old', key: 'o' },
			]);
		});

		test('an own account without its key has none', async () => {
			answer([stored('1', 'Bare', { provider: 'WF_SYNC', providerAccountId: null })]);

			expect((await client().accounts()).map((a) => a.key)).toStrictEqual([undefined]);
		});

		test('a mode wf-sync does not know goes through, for the engine to refuse', async () => {
			answer([stored('1', 'Later', { trackingMode: 'SOMETHING_NEW' })]);

			expect((await client().accounts()).map((a) => String(a.mode))).toEqual(['SOMETHING_NEW']);
		});

		test('an asset created without a name is called by its symbol', async () => {
			answer({ id: '1', instrumentType: 'CRYPTO', quoteCcy: 'USD', quoteMode: 'MANUAL' });

			await client().createAsset('JTO', undefined, 'MANUAL');

			expect(bodies()[0]).toMatchObject({ name: 'JTO', quoteMode: 'MANUAL' });
		});

		test('assets: a symbol for a coin in USD only', async () => {
			const asset = (id: string, instrumentType: string, extra: Record<string, unknown>) => ({
				id,
				kind: 'INVESTMENT',
				instrumentType,
				quoteCcy: 'USD',
				quoteMode: 'MARKET',
				...extra,
			});
			answer([
				asset('1', 'CRYPTO', { instrumentSymbol: 'btc', displayCode: 'Bitcoin' }),
				asset('2', 'CRYPTO', { instrumentSymbol: null, displayCode: 'JTO', quoteMode: 'MANUAL' }),
				asset('3', 'EQUITY', { instrumentSymbol: 'ACME' }),
				asset('4', 'CRYPTO', { instrumentSymbol: 'ETH', quoteCcy: 'EUR' }),
			]);

			expect(await client().assets()).toEqual([
				{ id: '1', symbol: 'BTC', mode: 'MARKET' },
				{ id: '2', symbol: 'JTO', mode: 'MANUAL' },
				{ id: '3', mode: 'MARKET' },
				{ id: '4', mode: 'MARKET' },
			]);
		});

		test('last quotes: an asset that never had one is missing', async () => {
			answer({
				a: { quote: { timestamp: '2026-10-01T00:00:00Z' } },
				b: { quote: null },
				d: { quote: { timestamp: 'soon' } },
			});

			const quotes = await client().lastQuotes(['a', 'b', 'c', 'd']);

			expect([...quotes.keys()]).toEqual(['a', 'd']);
			expect(quotes.get('a')).toEqual(new Date('2026-10-01T00:00:00Z'));
			expect(quotes.get('d')?.getTime()).toBeNaN();
			expect(bodies()).toEqual([{ assetIds: ['a', 'b', 'c', 'd'] }]);
		});

		test.each([undefined, ''])('a base currency of %p is set', async (baseCurrency) => {
			answer({ baseCurrency });

			expect(await client().ensureBaseCurrency('EUR')).toBe(true);

			expect(sent()).toEqual(['GET /settings', 'PUT /settings']);
			expect(bodies()[1]).toEqual({ baseCurrency: 'EUR' });
		});

		test('a chosen base currency stays', async () => {
			answer({ baseCurrency: 'USD' });

			expect(await client().ensureBaseCurrency('EUR')).toBe(false);

			expect(sent()).toEqual(['GET /settings']);
		});

		test('joining the reports keeps the other accounts and repeats none', async () => {
			answer({ accountIds: ['a', 'b'] });

			await client().joinSpendingReports('b');

			expect(sent()).toEqual(['GET /spending/settings', 'PUT /spending/settings']);
			expect(bodies()[1]).toEqual({ accountIds: ['a', 'b'] });
		});
	});
});
