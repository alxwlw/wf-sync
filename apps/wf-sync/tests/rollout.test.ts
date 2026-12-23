/** deploy/dokploy-rollout.sh run by bash against faked programs: what reaches Dokploy and what stops it. */

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { parse } from 'yaml';

import { type Deploy, FIELDS, type RolloutRun, rollout, STORED_ENV } from './rollout-fakes.ts';

// A run starts a process per faked call, and the cases share the CPU: on two cores one of them takes about as
// long as the whole file. A case makes up to four runs.
setDefaultTimeout(120_000);

const BASE = `wealthfolio:
  url: http://wealthfolio:8088
  password: \${WF_PASSWORD}
`;

/** An exchange that the repository names nowhere. */
const NEWEX = `${BASE}connectors:
  - id: newex
    type: ccxt
    exchange: newex
    api_key: \${NEWEX_API_KEY}
    secret: \${NEWEX_SECRET}
`;

const KEYS = { NEWEX_API_KEY: 'test-newex-key', NEWEX_SECRET: 'test-newex-secret' };

const UNTOUCHED = { composeFile: '', env: STORED_ENV };

/** The environment that the deployed compose gives the sync. */
function syncEnvironment(run: RolloutRun): Record<string, string> {
	return parse(run.stored.composeFile).services['wf-sync'].environment;
}

/** The lines of the stored env that set `name`. */
function envLines(run: RolloutRun, name: string): string[] {
	return run.stored.env.split('\n').filter((line) => line.startsWith(`${name}=`));
}

function called(run: RolloutRun, program: string): boolean {
	return run.calls.some((call) => call.startsWith(`${program} `));
}

/** The calls that start with `start`. */
function callsOf(run: RolloutRun, start: string): string[] {
	return run.calls.filter((call) => call.startsWith(start));
}

function pass(deploy: Deploy): Promise<RolloutRun> {
	return rollout('--apply', { config: BASE, deploy });
}

/** The wait loop as the calls show it: its sleeps and what it asks the container after each. */
function polls(run: RolloutRun): string[] {
	return run.calls
		.map((call) => {
			if (call === 'sleep 5') return 'sleep';
			if (call.startsWith('docker inspect -f {{.RestartCount}}')) return 'count';
			return call.startsWith('docker exec ') ? 'status' : '';
		})
		.filter(Boolean);
}

// Each case has a directory of its own.
describe.concurrent('dokploy-rollout.sh', () => {
	test('--check reports the compose, the env and config.yaml, and writes nothing', async () => {
		const run = await rollout('--check', { config: BASE });
		expect(run.code).toBe(0);
		expect(run.output).toContain('env WF_PASSWORD (new)');
		expect(run.output).toContain('Check done, nothing written');
		expect(run.stored).toEqual(UNTOUCHED);
	});

	test('a new exchange takes a config entry and two fields', async () => {
		const run = await rollout('--apply', { config: NEWEX, fields: KEYS });
		expect(Object.entries(syncEnvironment(run))).toEqual([
			['TZ', '${TZ:-UTC}'],
			['WF_PASSWORD', '${WF_PASSWORD:?}'],
			['NEWEX_API_KEY', '${NEWEX_API_KEY:?}'],
			['NEWEX_SECRET', '${NEWEX_SECRET:?}'],
		]);
		expect(envLines(run, 'NEWEX_API_KEY')).toEqual(["NEWEX_API_KEY='test-newex-key'"]);
		expect(envLines(run, 'NEWEX_SECRET')).toEqual(["NEWEX_SECRET='test-newex-secret'"]);
		expect(envLines(run, 'WF_PASSWORD')).toHaveLength(1);
		// Read once, as a required field: the step over the names takes that value.
		expect(
			run.calls.filter((call) => call === 'op read op://test/wf-sync/WF_PASSWORD'),
		).toHaveLength(1);
		expect(run.output.trimEnd()).toEndWith('rollout: Dokploy compose.deploy: HTTP 500 stop here');
	});

	test('--check shows the compose that --apply stores', async () => {
		const applied = await rollout('--apply', { config: NEWEX, fields: KEYS });
		const run = await rollout('--check', {
			config: NEWEX,
			fields: KEYS,
			stored: applied.stored,
		});
		expect(run.code).toBe(0);
		expect(run.output).toContain('vs the copy to upload (+)\n\nconfig.yaml: stored in Dokploy');
	});

	test('a config without references gives the sync no variables', async () => {
		const run = await rollout('--apply', {
			config: 'wealthfolio:\n  url: http://wealthfolio:8088\n',
		});
		expect(syncEnvironment(run)).toEqual({ TZ: '${TZ:-UTC}' });
		expect(run.calls.filter((call) => call.startsWith('op '))).toEqual(
			Object.keys(FIELDS).map((name) => `op read op://test/wf-sync/${name}`),
		);
		expect(run.output).not.toContain('no value');
	});

	test.each(['--check', '--apply'] as const)(
		'%s stops on references without a value before Tailscale and Dokploy',
		async (mode) => {
			const run = await rollout(mode, { config: NEWEX, fields: { NEWEX_SECRET: '' } });
			expect(run.code).toBe(1);
			expect(run.output).toContain(
				'rollout: config.yaml refers to variables without a value in op://test/wf-sync: NEWEX_API_KEY (not readable), NEWEX_SECRET (empty)\n',
			);
			expect(called(run, 'curl')).toBe(false);
			expect(called(run, 'tailscale')).toBe(false);
		},
	);

	test('an optional name without a value is left to the config', async () => {
		const config = `${BASE}note: \${NEWEX_PROXY:-}\n`;
		for (const fields of [{}, { NEWEX_PROXY: '' }] as Record<string, string>[]) {
			const run = await rollout('--apply', { config, fields });
			expect(run.output).toContain('  NEWEX_PROXY: no value, the default of config.yaml applies\n');
			expect(Object.keys(syncEnvironment(run))).toEqual(['TZ', 'WF_PASSWORD']);
			expect(envLines(run, 'NEWEX_PROXY')).toEqual([]);
		}
		const run = await rollout('--apply', {
			config,
			fields: { NEWEX_PROXY: 'http://proxy.invalid' },
		});
		expect(syncEnvironment(run).NEWEX_PROXY).toBe('${NEWEX_PROXY:?}');
		expect(envLines(run, 'NEWEX_PROXY')).toEqual(["NEWEX_PROXY='http://proxy.invalid'"]);
	});

	test('a name used by several connectors gets one line', async () => {
		const config = `${NEWEX}  - id: newex-2
    type: ccxt
    api_key: \${NEWEX_API_KEY}
    secret: \${NEWEX_SECRET}
`;
		const run = await rollout('--apply', { config, fields: KEYS });
		expect(run.stored.composeFile.match(/^ +NEWEX_API_KEY:/gm)).toHaveLength(1);
		expect(envLines(run, 'NEWEX_API_KEY')).toHaveLength(1);
	});

	test("TZ is the compose's own", async () => {
		const run = await rollout('--apply', { config: `${BASE}note: \${TZ}\n` });
		expect(run.calls).not.toContain('op read op://test/wf-sync/TZ');
		expect(syncEnvironment(run)).toEqual({ TZ: '${TZ:-UTC}', WF_PASSWORD: '${WF_PASSWORD:?}' });
		expect(envLines(run, 'TZ')).toEqual(["TZ='Europe/Kyiv'"]);
	});

	test.each([
		'WF_SECRET_KEY',
		'WF_AUTH_PASSWORD_HASH',
		'WF_CORS_ALLOW_ORIGINS',
		'TS_AUTHKEY',
		'DOKPLOY_API_KEY',
	])('%s belongs to the rollout and is refused in config.yaml', async (name) => {
		const run = await rollout('--apply', { config: `${BASE}note: \${${name}:-}\n` });
		expect(run.code).toBe(1);
		expect(run.output).toContain(`rollout: config.yaml refers to ${name}, `);
		expect(called(run, 'curl')).toBe(false);
	});

	test('a value reaches Dokploy as it is', async () => {
		const value = 'p$a ss # `w` $(x) "q" \\n';
		const run = await rollout('--apply', {
			config: NEWEX,
			fields: { ...KEYS, NEWEX_SECRET: value },
		});
		expect(envLines(run, 'NEWEX_SECRET')).toEqual([`NEWEX_SECRET='${value}'`]);
	});

	test('a value with a single quote is refused without being shown', async () => {
		const run = await rollout('--apply', {
			config: NEWEX,
			fields: { ...KEYS, NEWEX_SECRET: "left'right" },
		});
		expect(run.code).toBe(1);
		expect(run.output).toContain('NEWEX_SECRET contains a single quote');
		expect(run.output).not.toContain("left'right");
		expect(run.output).not.toContain('right');
		expect(run.stored).toEqual(UNTOUCHED);
	});

	test('no secret is shown or passed as an argument', async () => {
		const fields = { ...KEYS };
		const finished = await rollout('--apply', {
			config: NEWEX,
			fields,
			deploy: { passes: ['none', 'ok'] },
		});
		expect(finished.code).toBe(0);
		const applied = await rollout('--apply', { config: NEWEX, fields });
		const checked = await rollout('--check', { config: NEWEX, fields });
		// The values of this run differ from what Dokploy holds: neither side may be shown.
		const changed = await rollout('--check', {
			config: NEWEX,
			fields: { NEWEX_API_KEY: 'next-newex-key', NEWEX_SECRET: 'next-newex-secret' },
			stored: applied.stored,
		});
		expect(changed.output).toContain('env NEWEX_SECRET (changed)');
		const secrets = [
			...Object.values(FIELDS),
			...Object.values(KEYS),
			'next-newex-key',
			'next-newex-secret',
			'tskey-auth-stored',
		];
		for (const run of [finished, applied, checked, changed]) {
			const seen = `${run.output}\n${run.calls.join('\n')}`;
			for (const secret of secrets) expect(seen).not.toContain(secret);
		}
	});

	test.each([
		[
			'an image without the env command',
			'--apply',
			{ config: NEWEX, oldImage: true },
			'Environment variable WF_PASSWORD is not set',
		],
		['a config that is not YAML', '--apply', { config: 'connectors: [' }, 'flow sequence'],
		[
			'a config without a url',
			'--apply',
			{ config: 'connectors: []\n' },
			'wealthfolio.url is required',
		],
		[
			'a config without a url, on --check,',
			'--check',
			{ config: 'connectors: []\n' },
			'wealthfolio.url is required',
		],
	] as const)('%s is named', async (_case, mode, options, stderr) => {
		const run = await rollout(mode, options);
		expect(run.code).toBe(1);
		expect(run.output).toContain(
			'the config is refused (see above), or the image is older than the env command',
		);
		expect(run.output.toLowerCase()).toContain(stderr.toLowerCase());
		expect(called(run, 'curl')).toBe(false);
	});

	test.each(['--check', '--apply'] as const)(
		'%s: an image without the status command is refused before Tailscale and Dokploy',
		async (mode) => {
			const run = await rollout(mode, { config: BASE, noHealthcheck: true });
			expect(run.code).toBe(1);
			expect(run.output).toContain('has no healthcheck: it is older than the status command');
			expect(called(run, 'curl')).toBe(false);
			expect(called(run, 'tailscale')).toBe(false);
		},
	);

	test.each(['0', '08', 'half an hour'])(
		'WF_PASS_WAIT_MINUTES=%s is refused before anything is read',
		async (waitSetting) => {
			const run = await rollout('--apply', { config: BASE, waitSetting });
			expect(run.code).toBe(1);
			expect(run.output).toContain('WF_PASS_WAIT_MINUTES must be a whole number of minutes');
			expect(run.calls).toEqual([]);
		},
	);

	test('a stored name the config no longer uses is reported as removed', async () => {
		const run = await rollout('--check', {
			config: BASE,
			stored: { env: `${STORED_ENV}OLDEX_API_KEY='test-oldex-key'\n` },
		});
		expect(run.output).toContain('env OLDEX_API_KEY (removed)');
	});

	test.each([
		['without the marker', (text: string) => text.replace('# @config-env', '')],
		[
			'with two markers',
			(text: string) => text.replace(/^( +)# @config-env$/m, '$1# @config-env\n$1# @config-env'),
		],
	])('a compose %s is refused', async (_case, compose) => {
		const run = await rollout('--apply', { config: NEWEX, fields: KEYS, compose });
		expect(run.code).toBe(1);
		expect(run.output).toContain("needs exactly one '# @config-env' line");
		expect(run.stored).toEqual(UNTOUCHED);
	});
});

describe.concurrent('the first pass', () => {
	test('a recreated container is not restarted', async () => {
		const run = await pass({ passes: ['ok'] });
		expect(run.code).toBe(0);
		expect(run.output).toContain('1 connector(s) ok\n');
		expect(callsOf(run, 'docker restart')).toEqual([]);
		expect(polls(run)).toEqual(['count', 'status']);
		expect(run.output).toContain('wf-sync: waiting for the first pass, up to 30 minute(s)\n');
		// The clock that says which config.yaml a container read is taken between the write and the deploy.
		const at = (end: string) => run.calls.findIndex((call) => call.endsWith(end));
		const written = run.calls.indexOf('date +%s');
		expect(written).toBeGreaterThan(at('/api/mounts.create'));
		expect(written).toBeLessThan(at('/api/compose.deploy'));
	});

	test.each([
		['a kept container', { kept: true }],
		['a container started in the second config.yaml was written', { sameSecond: true }],
	])('%s is restarted to read the new config', async (_case, started) => {
		const run = await pass({ ...started, passes: ['ok'] });
		expect(run.code).toBe(0);
		expect(callsOf(run, 'docker restart')).toEqual(['docker restart sync1']);
		expect(callsOf(run, 'docker exec')).toEqual([
			`docker exec sync1 bun src/cli.ts status --since ${run.restartedAt}`,
		]);
	});

	test('a pass that broke off before Wealthfolio was up gets one restart', async () => {
		const run = await pass({ passes: ['broke off'], afterRestart: ['none', 'ok'] });
		expect(run.code).toBe(0);
		expect(callsOf(run, 'docker restart')).toHaveLength(1);
		expect(callsOf(run, 'docker exec').at(-1)).toEndWith(` --since ${run.restartedAt}`);
		expect(run.output).toContain('1 connector(s) ok\n');
	});

	test('a pass that breaks off again is a failure', async () => {
		const run = await pass({ passes: ['broke off'] });
		expect(run.code).toBe(1);
		expect(callsOf(run, 'docker restart')).toHaveLength(1);
		expect(run.output).toContain('broke off: Wealthfolio is not up');
		expect(run.output).toContain('a line of the sync log');
		expect(run.output).toContain('(status exit code 1)');
		expect(callsOf(run, 'docker logs')).toEqual(['docker logs --tail 20 sync1']);
	});

	// The restarts from before this rollout stay in the count of a container that was not restarted.
	test('the pass is waited for, whatever Docker restarted earlier', async () => {
		const run = await pass({ passes: ['none', 'none', 'ok'], restarts: [7] });
		expect(run.code).toBe(0);
		expect(polls(run)).toEqual([
			'count',
			'status',
			...['sleep', 'count', 'status'],
			...['sleep', 'count', 'status'],
		]);
		expect(run.output).toContain('1 connector(s) ok\n');
	});

	test('a failed connector fails the rollout', async () => {
		const run = await pass({ passes: ['failed'] });
		expect(run.code).toBe(1);
		expect(run.output).toContain('  kraken: HTTP 429\n');
		expect(run.output).toContain('rollout: a connector failed (see above); the app is deployed');
		expect(callsOf(run, 'docker restart')).toEqual([]);
		expect(callsOf(run, 'docker logs')).toEqual([]);
	});

	test.each<[string, Deploy, string[]]>([
		['from none', { passes: ['none'], restarts: [0, 1] }, ['count', 'status', 'sleep', 'count']],
		['from seven', { passes: ['none'], restarts: [7, 8] }, ['count', 'status', 'sleep', 'count']],
		// `docker restart` clears the count, so what was read before it says nothing afterwards.
		[
			'after the restart of the rollout',
			{ kept: true, passes: ['none'], restarts: [7, 0, 1] },
			['count', 'count', 'sleep', 'count'],
		],
	])(
		'a daemon that does not stay up stops the rollout at once, counted %s',
		async (_case, deploy, expected) => {
			const run = await pass(deploy);
			expect(run.code).toBe(1);
			expect(polls(run)).toEqual(expected);
			expect(callsOf(run, 'docker logs')).toEqual(['docker logs --tail 20 sync1']);
			expect(run.output).toContain('the wf-sync container restarted 1 time(s)');
		},
	);

	test('a container that goes away during the wait is named', async () => {
		const run = await pass({ passes: ['none'], restarts: [0, 0, null] });
		expect(run.code).toBe(1);
		expect(polls(run)).toEqual(['count', 'status', 'sleep', 'count', 'status', 'sleep', 'count']);
		expect(run.output).toContain('rollout: cannot inspect the wf-sync container (sync1)');
	});

	test('the wait has a limit', async () => {
		const run = await pass({ passes: ['none'], waitMinutes: 1 });
		expect(run.code).toBe(1);
		expect(callsOf(run, 'sleep 5')).toHaveLength(12);
		expect(run.output).toContain('No finished pass yet');
		expect(run.output).toContain('rollout: no finished pass after 1 minute(s)');
		expect(callsOf(run, 'docker logs')).toEqual(['docker logs --tail 20 sync1']);
	});

	test('a missing container is named', async () => {
		const run = await pass({ passes: ['ok'], missing: true });
		expect(run.code).toBe(1);
		expect(run.output).toContain('rollout: the wf-sync container is not running');
		expect(callsOf(run, 'docker exec')).toEqual([]);
	});
});
