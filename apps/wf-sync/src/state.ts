/**
 * JSON state: Wealthfolio account/asset ids, the engine's books and report enrolment, and each
 * connector's own object. Written atomically.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { Book } from './book.ts';
import type { Dec } from './decimal.ts';

export interface AssetState {
	id: string;
	mode: 'MARKET' | 'MANUAL';
	/**
	 * When wf-sync created or first saw the asset, or found it put back on MARKET in Wealthfolio;
	 * MARKET assets get a grace period from then before the quote audit.
	 */
	createdAt?: number;
}

const VERSION = 2;

interface StateData {
	version: typeof VERSION;
	accounts: Record<string, string>;
	assets: Record<string, AssetState>;
	/** By `AccountData.key`. */
	books: Record<string, Book>;
	spending: {
		/** Wealthfolio account id → joined to the spending reports. */
		accounts: Record<string, boolean>;
		/** Connector id → version of the rules seeded for it. */
		rules: Record<string, string>;
	};
	/** A connector's object holds its own keys only. */
	connectors: Record<string, Record<string, unknown>>;
}

/** Version 1 (no `version` field) kept the engine's data among the connector's own keys. */
interface V1Connector extends Record<string, unknown> {
	books?: Record<string, { ids: Record<string, number>; balance?: Dec }>;
	spendingAccounts?: Record<string, boolean>;
	spendingRules?: string;
}

export class State {
	data: StateData = {
		version: VERSION,
		accounts: {},
		assets: {},
		books: {},
		spending: { accounts: {}, rules: {} },
		connectors: {},
	};
	/** The bytes of a version 1 file, until a copy of them is kept. */
	private v1?: Buffer;

	constructor(readonly path: string) {
		if (!existsSync(path)) return;
		const raw = readFileSync(path);
		const loaded = JSON.parse(raw.toString('utf8') || '{}') as Partial<
			Omit<StateData, 'version'> & { version: number }
		>;
		const version = loaded.version === undefined ? 1 : loaded.version;
		if (version !== 1 && version !== VERSION)
			throw new Error(
				`State file ${path} has version ${version}, this wf-sync reads up to ${VERSION}`,
			);
		Object.assign(this.data.accounts, loaded.accounts);
		Object.assign(this.data.assets, loaded.assets);
		Object.assign(this.data.books, loaded.books);
		Object.assign(this.data.spending.accounts, loaded.spending?.accounts);
		Object.assign(this.data.spending.rules, loaded.spending?.rules);
		Object.assign(this.data.connectors, loaded.connectors);
		if (version === 1) {
			this.v1 = raw;
			this.moveEngineKeys();
		}
	}

	get accounts() {
		return this.data.accounts;
	}

	get assets() {
		return this.data.assets;
	}

	get books() {
		return this.data.books;
	}

	get spending() {
		return this.data.spending;
	}

	connector(id: string): Record<string, unknown> {
		return (this.data.connectors[id] ??= {});
	}

	save(): void {
		if (this.v1) this.keepV1(this.v1);
		writeAtomically(this.path, JSON.stringify(this.data, null, 2));
	}

	private moveEngineKeys(): void {
		for (const [id, stored] of Object.entries(this.data.connectors)) {
			const { books, spendingAccounts, spendingRules, ...own } = stored as V1Connector;
			for (const [key, { ids, balance }] of Object.entries(books ?? {})) {
				// A first import that never got written left a book without a balance.
				if (balance !== undefined) this.data.books[key] = { ids, balance, nextAdjustment: 1 };
			}
			Object.assign(this.data.spending.accounts, spendingAccounts);
			if (spendingRules !== undefined) this.data.spending.rules[id] = spendingRules;
			this.data.connectors[id] = own;
		}
	}

	/** Kept once, for a return to a wf-sync that reads version 1 only. */
	private keepV1(original: Buffer): void {
		const copy = `${this.path}.v1`;
		if (!existsSync(copy)) writeAtomically(copy, original);
		this.v1 = undefined;
	}
}

/** Creates the directory of the file; the file is readable by its owner only. */
export function writeAtomically(path: string, content: string | Buffer): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, content, { mode: 0o600 });
	renameSync(tmp, path);
}
