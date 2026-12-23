#!/usr/bin/env bun
/**
 * wf-sync — sync exchanges, wallets and banks into Wealthfolio.
 *
 *   wf-sync run      [--config config.yaml]   one sync, then exit
 *   wf-sync daemon   [--config config.yaml]   sync every interval_minutes
 *   wf-sync dry-run  [--config config.yaml]   what would be written, nothing goes to Wealthfolio
 *   wf-sync check    [--config config.yaml]   test each connector and the Wealthfolio login
 *   wf-sync env      [--config config.yaml]   the variables the config refers to, one per line
 *   wf-sync report <category>                 what a top-level category cost, per subcategory and month
 */

import { parseArgs } from 'node:util';

import { envReferences, loadConfig, readConfig } from './config.ts';
import { buildConnectors, type RunSummary, SyncEngine } from './engine.ts';
import { errorMessage } from './json.ts';
import { createLogger, type Logger, parseLevel } from './log.ts';
import { MarketPrices } from './pricing-http.ts';
import { spendingReport } from './report.ts';
import { State } from './state.ts';
import { WealthfolioClient } from './wealthfolio-http.ts';
import type { World } from './world.ts';
import { realWorld } from './world-real.ts';

const USAGE = `Usage: wf-sync <run|daemon|dry-run|check|env|report <category>> [--config path] [--verbose]`;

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
		for (const { name, required } of envReferences(await readConfig(values.config))) {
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
				const started = world.now().getTime();
				try {
					await runOnce();
				} catch (e) {
					log.error(`Run failed: ${errorMessage(e)}`);
				}
				const took = world.now().getTime() - started;
				const waitMs = Math.max(10_000, config.intervalMinutes * 60_000 - took);
				for (let t = 0; t < waitMs && !stopped(); t += 1000) await world.sleep(1000);
			}
			return 0;
		}
		default:
			host.err(USAGE);
			return 1;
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
