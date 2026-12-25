/**
 * What `docker exec … bun src/cli.ts status` answers in the rollout tests: writes the daemon's record of the case
 * and asks the real command about it. Arguments: config.yaml, when the container started, how its last pass went
 * (`none`, `ok`, `failed` or `broke off`), `--since`.
 */

import { join } from 'node:path';

import { loadConfig } from '../src/config.ts';
import { type DaemonRecord, lastPassPath, writeRecord } from '../src/last-pass.ts';
import type { Deploy } from './rollout-fakes.ts';

const OUTCOMES: Deploy['passes'] = ['none', 'ok', 'failed', 'broke off'];

/** The record of a daemon that started at `startedAt` and whose last pass went as `found` says. */
function record(startedAt: string, found: Deploy['passes'][number]): DaemonRecord {
	const started = Date.parse(startedAt);
	if (found === 'none') return { version: 1, startedAt };
	return {
		version: 1,
		startedAt,
		pass: {
			startedAt: new Date(started + 1000).toISOString(),
			finishedAt: new Date(started + 2000).toISOString(),
			ok: found === 'broke off' ? [] : ['bitcoin'],
			failed: found === 'failed' ? [{ id: 'kraken', error: 'HTTP 429' }] : [],
			...(found === 'broke off' ? { error: 'Wealthfolio is not up' } : {}),
		},
	};
}

const [configPath = '', startedAt = '', outcome = '', since = ''] = process.argv.slice(2);
const found = OUTCOMES.find((known) => known === outcome);
if (!found) throw new Error(`no such outcome: ${outcome}`);
const config = await loadConfig(configPath, process.env);
writeRecord(lastPassPath(config.stateFile), record(startedAt, found));
const cli = Bun.spawnSync(
	[
		process.execPath,
		join(import.meta.dir, '..', 'src', 'cli.ts'),
		'status',
		'--since',
		since,
		'-c',
		configPath,
	],
	{ stdout: 'inherit', stderr: 'inherit' },
);
process.exit(cli.exitCode);
