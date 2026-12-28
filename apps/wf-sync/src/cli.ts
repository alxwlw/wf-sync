#!/usr/bin/env bun
/**
 * wf-sync — sync exchanges, wallets and banks into Wealthfolio.
 *
 *   wf-sync run      [--config config.yaml]   one sync, then exit
 *   wf-sync daemon   [--config config.yaml]   sync every interval_minutes
 *   wf-sync dry-run  [--config config.yaml]   what the sources report; nothing goes to Wealthfolio
 *   wf-sync check    [--config config.yaml]   test each connector and the Wealthfolio login
 *   wf-sync env      [--config config.yaml]   the variables the config refers to, one per line; exit code
 *                                             1 and no names for a config that the daemon would not start
 *                                             with, as far as it shows with the references as written
 *   wf-sync status   [--config config.yaml]   how the daemon's last pass went: exit code 0 if it was
 *                    [--since time]           fine, 2 if a connector failed, 3 if no pass has finished
 *                                             yet, 1 for anything else; with --since only a pass that
 *                                             began at that time or later counts
 *   wf-sync report <category>                 what a top-level category cost, per subcategory and month
 */

import { parseArgs } from 'node:util';

import { checkConfig, loadConfig, readConfig } from './config.ts';
import { buildConnectors, type RunSummary, SyncEngine } from './engine.ts';
import { errorMessage } from './json.ts';
import {
	type DaemonRecord,
	lastPassAnswer,
	lastPassPath,
	type PassRecord,
	readRecord,
	writeRecord,
} from './last-pass.ts';
import { createLogger, type Logger, parseLevel } from './log.ts';
import { MarketPrices } from './pricing-http.ts';
import { spendingReport } from './report.ts';
import { State } from './state.ts';
import { WealthfolioClient } from './wealthfolio-http.ts';
import type { World } from './world.ts';
import { realWorld } from './world-real.ts';

const USAGE = `Usage: wf-sync <run|daemon|dry-run|check|env|status|report <category>> [--config path] [--since time] [--verbose]`;

/** The process around main: what it reads besides its arguments, and where it writes. */
export interface Host {
	env: Record<string, string | undefined>;
	out(...data: unknown[]): void;
	err(...data: unknown[]): void;
	/** Calls back when the process is asked to stop. */
	onStop(handler: () => void): void;
}

/** Runs one command. Never throws: what went wrong is written to `err`, and the exit code says so. */
export async function main(args: string[], world: World, host: Host): Promise<number> {
	try {
		return await runCommand(args, world, host);
	} catch (e) {
		host.err(e instanceof Error ? e.message : e);
		return 1;
	}
}

async function runCommand(args: string[], world: World, host: Host): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			config: { type: 'string', short: 'c', default: host.env.WF_SYNC_CONFIG ?? 'config.yaml' },
			since: { type: 'string' },
			verbose: { type: 'boolean', short: 'v', default: false },
			help: { type: 'boolean', short: 'h', default: false },
		},
		allowPositionals: true,
	});
	const command = positionals[0];
	if (values.help || !command) {
		host.out(USAGE);
		return values.help ? 0 : 1;
	}
	// Before loadConfig: it refuses a config whose variables are not set.
	if (command === 'env') {
		for (const { name, required } of checkConfig(await readConfig(values.config))) {
			host.out(`${name} ${required ? 'required' : 'optional'}`);
		}
		return 0;
	}

	const log = createLogger(
		{
			now: () => world.now(),
			out: (...data) => host.out(...data),
			err: (...data) => host.err(...data),
		},
		values.verbose ? 'debug' : parseLevel(host.env.LOG_LEVEL),
	);
	const config = await loadConfig(values.config, host.env);
	// Before new State: status reads the daemon's record and nothing else.
	if (command === 'status') return status();
	// Before new State too: a daemon that dies on its state file must not leave an earlier daemon's pass
	// standing. A record without a pass says nothing about that one.
	const record: DaemonRecord = { version: 1, startedAt: world.now().toISOString() };
	if (command === 'daemon') keep(record);
	const state = new State(config.stateFile);
	const wf = new WealthfolioClient(
		config.wealthfolioUrl,
		config.wealthfolioPassword,
		world,
		log.child('wealthfolio'),
	);
	const prices = new MarketPrices(world, log.child('prices'));

	switch (command) {
		case 'check':
			return check();
		case 'report': {
			const category = positionals[1];
			if (!category) {
				host.err(USAGE);
				return 1;
			}
			await wf.login();
			host.out(await spendingReport(wf, category, world.now()));
			return 0;
		}
		case 'dry-run': {
			const engine = new SyncEngine(config, state, wf, prices, world, log);
			const built = await buildConnectors(config, state, world, log);
			const summary = await engine.run(built.connectors, {
				dryRun: (line) => host.out(line),
			});
			summary.failed.unshift(...built.failed);
			report(summary, log);
			return summary.failed.length ? 2 : 0;
		}
		case 'run': {
			const summary = await runOnce();
			return summary.failed.length ? 2 : 0;
		}
		case 'daemon': {
			// Read through a function: the flag is flipped from a stop handler, which
			// control-flow narrowing can't see.
			let stop = false;
			const stopped = () => stop;
			host.onStop(() => {
				log.info('Stopping after the current run…');
				stop = true;
			});
			log.info(`Daemon started, interval ${config.intervalMinutes} min`);
			while (!stopped()) {
				const started = world.now();
				let outcome: Pick<PassRecord, 'ok' | 'failed' | 'error'>;
				try {
					const { ok, failed } = await runOnce();
					outcome = { ok, failed };
				} catch (e) {
					const error = errorMessage(e);
					log.error(`Run failed: ${error}`);
					outcome = { ok: [], failed: [], error };
				}
				const finished = world.now();
				const times = { startedAt: started.toISOString(), finishedAt: finished.toISOString() };
				keep({ ...record, pass: { ...times, ...outcome } });
				const took = finished.getTime() - started.getTime();
				const waitMs = Math.max(10_000, config.intervalMinutes * 60_000 - took);
				for (let t = 0; t < waitMs && !stopped(); t += 1000) await world.sleep(1000);
			}
			return 0;
		}
		default:
			host.err(USAGE);
			return 1;
	}

	function status(): number {
		const since = values.since === undefined ? undefined : new Date(values.since);
		if (since && Number.isNaN(since.getTime())) {
			host.err(`--since is not a time: ${values.since}`);
			return 1;
		}
		const answer = lastPassAnswer(readRecord(lastPassPath(config.stateFile)), {
			now: world.now(),
			since,
			intervalMinutes: config.intervalMinutes,
		});
		for (const line of answer.lines) host.out(line);
		return answer.code;
	}

	/** The daemon goes on without its record: `status` then reports the pass as overdue. */
	function keep(record: DaemonRecord): void {
		const path = lastPassPath(config.stateFile);
		try {
			writeRecord(path, record);
		} catch (e) {
			log.warn(`Cannot write ${path}: ${errorMessage(e)}`);
		}
	}

	async function runOnce(): Promise<RunSummary> {
		const engine = new SyncEngine(config, state, wf, prices, world, log);
		const built = await buildConnectors(config, state, world, log);
		const summary = await engine.run(built.connectors);
		summary.failed.unshift(...built.failed);
		report(summary, log);
		return summary;
	}

	async function check(): Promise<number> {
		let failed = 0;
		try {
			await wf.login();
			const accounts = await wf.accounts();
			log.info(`Wealthfolio OK (${config.wealthfolioUrl}), ${accounts.length} account(s)`);
		} catch (e) {
			failed++;
			log.error(`Wealthfolio: ${errorMessage(e)}`);
		}
		const built = await buildConnectors(config, state, world, log);
		failed += built.failed.length;
		for (const c of built.connectors) {
			try {
				log.info(`[${c.id}] OK — ${await c.check()}`);
			} catch (e) {
				failed++;
				log.error(`[${c.id}] ${errorMessage(e)}`);
			}
		}
		return failed ? 2 : 0;
	}
}

function report(s: RunSummary, log: Logger): void {
	const failed = s.failed.length ? `; failed: ${s.failed.map((f) => f.id).join(', ')}` : '';
	log.info(
		`Done: ${s.ok.length} connector(s) ok, ${s.accounts} account(s) written, ${s.activities} activit(ies) imported, ` +
			`crypto+USD ≈ $${s.totalUsd.toLocaleString('en-US', { maximumFractionDigits: 0 })}${failed}`,
	);
}

const realHost: Host = {
	env: process.env,
	out: (...data) => console.log(...data),
	err: (...data) => console.error(...data),
	onStop(handler) {
		process.on('SIGTERM', handler);
		process.on('SIGINT', handler);
	},
};

if (import.meta.main) process.exit(await main(Bun.argv.slice(2), realWorld, realHost));
