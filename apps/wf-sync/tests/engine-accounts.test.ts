import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import { Connector } from '../src/connectors/base.ts';
import { SyncEngine } from '../src/engine.ts';
import { type AccountData, type CashTransaction, HoldingsSnapshot } from '../src/models.ts';
import type { HoldingsAccount } from '../src/sdk.ts';
import { State } from '../src/state.ts';
import { enginePrices, makeConfig, StaticConnector } from './engine-fakes.ts';
import { FakeWorld, NOW } from './fake-world.ts';
import { ctx, quietLog } from './helpers.ts';
import { MemoryWealthfolio } from './memory-wealthfolio.ts';

describe('an account is a snapshot or operations', () => {
	const wf = new MemoryWealthfolio();
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-'));
	const config = makeConfig(dir);
	const log = quietLog;
	const world = new FakeWorld();

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const snapshot = (key: string, name: string): HoldingsAccount => ({
		key,
		name,
		currency: 'USD',
		accountType: 'CASH',
		holdings: Object.assign(new HoldingsSnapshot(), { cash: { USD: '1' } }),
	});
	/** The types reject such an account; a plugin is loaded without them and can return one. */
	const both = (key: string, transactions: CashTransaction[]) =>
		({ ...snapshot(key, 'Both'), transactions }) as unknown as AccountData;
	const connector = (id: string, ...accounts: AccountData[]) => {
		const c = new StaticConnector(id, 'x', undefined, {}, ctx());
		c.accounts = accounts;
		return c;
	};
	const run = (connectors: Connector[], opts?: { dryRun?: (line: string) => void }) =>
		new SyncEngine(config, new State(config.stateFile), wf, enginePrices(), world, log).run(
			connectors,
			opts,
		);
	const written = (prefix: string) => wf.stored.filter((a) => a.key?.startsWith(prefix));
	const failed = (id: string) => [
		{ id, error: 'Account "Both" has both holdings and transactions: return one of them' },
	];
	const operation: CashTransaction = {
		id: 'm1',
		time: NOW,
		amount: '-1',
		currency: 'USD',
	};

	test('an account with both a snapshot and operations fails its connector, nothing of it is written', async () => {
		const s = await run([
			connector('mixed', snapshot('mixed:good', 'Good'), both('mixed:both', [operation])),
			connector('ok2', snapshot('ok2', 'OK2')),
		]);
		expect(s.failed).toEqual(failed('mixed'));
		expect(s.ok).toEqual(['ok2']);
		expect(written('mixed:')).toEqual([]);
		expect(written('ok2').map((a) => a.key)).toEqual(['ok2']);
	});

	test('an empty list of operations beside a snapshot is both too', async () => {
		const s = await run([connector('hollow', both('hollow:both', []))]);
		expect(s.failed).toEqual(failed('hollow'));
		expect(written('hollow:')).toEqual([]);
	});

	test('a dry run reports it as well', async () => {
		wf.calls.length = 0;
		const s = await run([connector('dryboth', both('dryboth', [operation]))], {
			dryRun: () => {},
		});
		expect(s.failed).toEqual(failed('dryboth'));
		expect(wf.calls).toEqual([]);
	});

	test('a field set to undefined is not set', async () => {
		const s = await run([
			connector('unset', { ...snapshot('unset', 'Unset'), transactions: undefined }),
		]);
		expect(s.failed).toEqual([]);
		expect(s.ok).toEqual(['unset']);
		const [account] = written('unset');
		expect(account!.mode).toBe('HOLDINGS');
		expect(wf.snapshots.filter((x) => x.accountId === account!.id)).toMatchObject([
			{ cash: { USD: '1' } },
		]);
	});

	/** Returns the account as it is: StaticConnector would turn a null list into undefined. */
	const plugin = (id: string, account: object) => {
		class Plugin extends Connector {
			async fetch(): Promise<AccountData[]> {
				return [account as AccountData];
			}
		}
		return new Plugin(id, 'x', undefined, {}, ctx());
	};

	test('a null snapshot beside operations is not set: the operations are imported', async () => {
		const s = await run([
			plugin('nosnap', {
				...snapshot('nosnap', 'No snapshot'),
				holdings: null,
				transactions: [{ ...operation, id: 'n1' }],
			}),
		]);
		expect(s.failed).toEqual([]);
		expect(s.ok).toEqual(['nosnap']);
		const [account] = written('nosnap');
		expect(account!.mode).toBe('TRANSACTIONS');
		expect(
			wf.entries.filter((x) => x.accountId === account!.id).map((x) => [x.id, x.amount]),
		).toEqual([['n1', '-1']]);
	});

	test('a null list of operations beside a snapshot is not set: the snapshot is written', async () => {
		const s = await run([
			plugin('noops', { ...snapshot('noops', 'No operations'), transactions: null }),
		]);
		expect(s.failed).toEqual([]);
		expect(s.ok).toEqual(['noops']);
		const [account] = written('noops');
		expect(account!.mode).toBe('HOLDINGS');
		expect(wf.snapshots.filter((x) => x.accountId === account!.id)).toMatchObject([
			{ cash: { USD: '1' } },
		]);
	});
});
