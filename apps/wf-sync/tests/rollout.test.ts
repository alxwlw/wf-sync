/** deploy/dokploy-rollout.sh run by bash against faked programs: what reaches Dokploy and what stops it. */

import { useStand } from '@alxwlw/stand';
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

import {
	type Deploy,
	DOKPLOY_URL,
	FIELDS,
	type RolloutRun,
	rolloutOn,
	STORED_ENV,
	TAILSCALE,
} from './rollout-fakes.ts';

const rollout = rolloutOn(useStand('wfsync-rollout'));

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

const INSTALL = 'run pnpm install --frozen-lockfile in the root of the checkout';

/** The version of the library that the package names. */
const NAMED_VERSION: string = JSON.parse(
	readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8'),
).devDependencies['@alxwlw/dokploy'];

/** The requests to Dokploy, `METHOD endpoint`, in order. */
function dokployRequests(run: RolloutRun): string[] {
	return run.curl
		.requests()
		.filter((request) => request.includes(`${DOKPLOY_URL}/api/`))
		.map((request) => request.replace(`${DOKPLOY_URL}/api/`, '').replace(/\?.*$/, ''));
}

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

function pass(deploy: Deploy): RolloutRun {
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

describe('dokploy-rollout.sh', () => {
	test('--check reports the compose, the env and config.yaml, and writes nothing', () => {
		const run = rollout('--check', { config: BASE });
		expect(run.code).toBe(0);
		expect(run.output).toContain('env WF_PASSWORD (new)');
		expect(run.output).toContain('Check done, nothing written');
		expect(run.stored).toEqual(UNTOUCHED);
	});

	test('a new exchange takes a config entry and two fields', () => {
		const run = rollout('--apply', { config: NEWEX, fields: KEYS });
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

	test('--check shows the compose that --apply stores', () => {
		const applied = rollout('--apply', { config: NEWEX, fields: KEYS });
		const run = rollout('--check', {
			config: NEWEX,
			fields: KEYS,
			stored: applied.stored,
		});
		expect(run.code).toBe(0);
		expect(run.output).toContain(
			'vs the rendered apps/wf-sync/deploy/docker-compose.dokploy.yml (+)\n\nCheck done, nothing written',
		);
	});

	test('--check over what --apply stored finds nothing to change but the password hash', () => {
		const applied = rollout('--apply', { config: NEWEX, fields: KEYS });
		// The real hash has a new salt on every run; the fake one is constant, so the stored one is made another.
		const env = applied.stored.env.replace("$argon2id$fake'", "$argon2id$earlier'");
		expect(env).not.toBe(applied.stored.env);
		const run = rollout('--check', {
			config: NEWEX,
			fields: KEYS,
			stored: { ...applied.stored, env },
		});
		expect(run.output.split('\n').filter((line) => line.startsWith('  env '))).toEqual([
			'  env WF_PASSWORD (same)',
			'  env WF_SECRET_KEY (same)',
			'  env WF_AUTH_PASSWORD_HASH (changed)',
			'  env WF_CORS_ALLOW_ORIGINS (same)',
			'  env TZ (same)',
			'  env NEWEX_API_KEY (same)',
			'  env NEWEX_SECRET (same)',
			'  env TS_AUTHKEY (same)',
		]);
		expect(run.output).toContain(
			'vs the rendered apps/wf-sync/deploy/docker-compose.dokploy.yml (+)\n\nCheck done, nothing written',
		);
	});

	test('--check compares config.yaml with the stored one', () => {
		const same = rollout('--check', { config: BASE, mount: BASE });
		expect(same.output).toContain('vs the config file (+)\n\nCompose: stored in Dokploy (-)');
		const other = rollout('--check', { config: BASE, mount: 'old: config\n' });
		expect(other.output).toContain('\n-old: config\n+wealthfolio:\n');
	});

	test('a config without references gives the sync no variables', () => {
		const run = rollout('--apply', {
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
		(mode) => {
			const run = rollout(mode, { config: NEWEX, fields: { NEWEX_SECRET: '' } });
			expect(run.code).toBe(1);
			expect(run.output).toContain(
				'rollout: config.yaml refers to variables without a value in op://test/wf-sync: NEWEX_API_KEY (not readable), NEWEX_SECRET (empty)\n',
			);
			expect(called(run, 'curl')).toBe(false);
			expect(called(run, 'tailscale')).toBe(false);
		},
	);

	test('an optional name without a value is left to the config', () => {
		const config = `${BASE}note: \${NEWEX_PROXY:-}\n`;
		for (const fields of [{}, { NEWEX_PROXY: '' }] as Record<string, string>[]) {
			const run = rollout('--apply', { config, fields });
			expect(run.output).toContain('  NEWEX_PROXY: no value, the default of config.yaml applies\n');
			expect(Object.keys(syncEnvironment(run))).toEqual(['TZ', 'WF_PASSWORD']);
			expect(envLines(run, 'NEWEX_PROXY')).toEqual([]);
		}
		const run = rollout('--apply', {
			config,
			fields: { NEWEX_PROXY: 'http://proxy.invalid' },
		});
		expect(syncEnvironment(run).NEWEX_PROXY).toBe('${NEWEX_PROXY:?}');
		expect(envLines(run, 'NEWEX_PROXY')).toEqual(["NEWEX_PROXY='http://proxy.invalid'"]);
	});

	test('a name used by several connectors gets one line', () => {
		const config = `${NEWEX}  - id: newex-2
    type: ccxt
    api_key: \${NEWEX_API_KEY}
    secret: \${NEWEX_SECRET}
`;
		const run = rollout('--apply', { config, fields: KEYS });
		expect(run.stored.composeFile.match(/^ +NEWEX_API_KEY:/gm)).toHaveLength(1);
		expect(envLines(run, 'NEWEX_API_KEY')).toHaveLength(1);
	});

	test("TZ is the compose's own", () => {
		const run = rollout('--apply', { config: `${BASE}note: \${TZ}\n` });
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
	])('%s belongs to the rollout and is refused in config.yaml', (name) => {
		const run = rollout('--apply', { config: `${BASE}note: \${${name}:-}\n` });
		expect(run.code).toBe(1);
		expect(run.output).toContain(`rollout: config.yaml refers to ${name}, `);
		expect(called(run, 'curl')).toBe(false);
	});

	test('a value reaches Dokploy as it is', () => {
		const value = 'p$a ss # `w` $(x) "q" \\n';
		const run = rollout('--apply', {
			config: NEWEX,
			fields: { ...KEYS, NEWEX_SECRET: value },
		});
		expect(envLines(run, 'NEWEX_SECRET')).toEqual([`NEWEX_SECRET='${value}'`]);
	});

	test('a value with a single quote is refused without being shown', () => {
		const run = rollout('--apply', {
			config: NEWEX,
			fields: { ...KEYS, NEWEX_SECRET: "left'right" },
		});
		expect(run.code).toBe(1);
		expect(run.output).toContain('NEWEX_SECRET contains a single quote');
		expect(run.output).not.toContain("left'right");
		expect(run.output).not.toContain('right');
		expect(run.stored).toEqual(UNTOUCHED);
	});

	test('no secret is shown or passed as an argument', () => {
		const fields = { ...KEYS };
		const finished = rollout('--apply', {
			config: NEWEX,
			fields,
			deploy: { passes: ['none', 'ok'] },
		});
		expect(finished.code).toBe(0);
		const applied = rollout('--apply', { config: NEWEX, fields });
		const checked = rollout('--check', { config: NEWEX, fields });
		// The values of this run differ from what Dokploy holds: neither side may be shown.
		const changed = rollout('--check', {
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
	] as const)('%s is named', (_case, mode, options, stderr) => {
		const run = rollout(mode, options);
		expect(run.code).toBe(1);
		expect(run.output).toContain(
			'the config is refused (see above), or the image is older than the env command',
		);
		expect(run.output.toLowerCase()).toContain(stderr.toLowerCase());
		expect(called(run, 'curl')).toBe(false);
	});

	test.each(['--check', '--apply'] as const)(
		'%s: an image without the status command is refused before Tailscale and Dokploy',
		(mode) => {
			const run = rollout(mode, { config: BASE, noHealthcheck: true });
			expect(run.code).toBe(1);
			expect(run.output).toContain('has no healthcheck: it is older than the status command');
			expect(called(run, 'curl')).toBe(false);
			expect(called(run, 'tailscale')).toBe(false);
		},
	);

	test.each(['0', '08', 'half an hour'])(
		'WF_PASS_WAIT_MINUTES=%s is refused before anything is read',
		(waitSetting) => {
			const run = rollout('--apply', { config: BASE, waitSetting });
			expect(run.code).toBe(1);
			expect(run.output).toContain('WF_PASS_WAIT_MINUTES must be a whole number of minutes');
			expect(run.calls).toEqual([]);
		},
	);

	test('a stored name the config no longer uses is reported as removed', () => {
		const run = rollout('--check', {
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
	])('a compose %s is refused', (_case, compose) => {
		const run = rollout('--apply', { config: NEWEX, fields: KEYS, compose });
		expect(run.code).toBe(1);
		expect(run.output).toContain("needs exactly one '# @config-env' line");
		expect(run.stored).toEqual(UNTOUCHED);
	});
});

describe('the first pass', () => {
	test('a recreated container is not restarted', () => {
		const run = pass({ passes: ['ok'] });
		expect(run.code).toBe(0);
		expect(run.output).toContain('1 connector(s) ok\n');
		expect(callsOf(run, 'docker restart')).toEqual([]);
		expect(polls(run)).toEqual(['count', 'status']);
		expect(run.output).toContain('wf-sync: waiting for the first pass, up to 30 minute(s)\n');
		expect(run.output).toContain('\nNode: wealthfolio.tailnet.example (n1 tags=tag:apps)\n');
		// The library looks the node up before the first write and again after the deploy.
		expect(run.output.split('Tailnet: looking up the node wealthfolio\n')).toHaveLength(3);
		// The clock that says which config.yaml a container read is taken between the write and the deploy.
		const at = (end: string) => run.calls.findIndex((call) => call.endsWith(end));
		const written = run.calls.indexOf('date +%s');
		expect(written).toBeGreaterThan(at('/api/mounts.create'));
		expect(written).toBeLessThan(at('/api/compose.deploy'));
	});

	test.each([
		['a kept container', { kept: true }],
		['a container started in the second config.yaml was written', { sameSecond: true }],
	])('%s is restarted to read the new config', (_case, started) => {
		const run = pass({ ...started, passes: ['ok'] });
		expect(run.code).toBe(0);
		expect(callsOf(run, 'docker restart')).toEqual(['docker restart sync1']);
		expect(callsOf(run, 'docker exec')).toEqual([
			`docker exec sync1 bun src/cli.ts status --since ${run.restartedAt}`,
		]);
	});

	test('a pass that broke off before Wealthfolio was up gets one restart', () => {
		const run = pass({ passes: ['broke off'], afterRestart: ['none', 'ok'] });
		expect(run.code).toBe(0);
		expect(callsOf(run, 'docker restart')).toHaveLength(1);
		expect(callsOf(run, 'docker exec').at(-1)).toEndWith(` --since ${run.restartedAt}`);
		expect(run.output).toContain('1 connector(s) ok\n');
	});

	test('a pass that breaks off again is a failure', () => {
		const run = pass({ passes: ['broke off'] });
		expect(run.code).toBe(1);
		expect(callsOf(run, 'docker restart')).toHaveLength(1);
		expect(run.output).toContain('broke off: Wealthfolio is not up');
		expect(run.output).toContain('a line of the sync log');
		expect(run.output).toContain('(status exit code 1)');
		expect(callsOf(run, 'docker logs')).toEqual(['docker logs --tail 20 sync1']);
	});

	// The restarts from before this rollout stay in the count of a container that was not restarted.
	test('the pass is waited for, whatever Docker restarted earlier', () => {
		const run = pass({ passes: ['none', 'none', 'ok'], restarts: [7] });
		expect(run.code).toBe(0);
		expect(polls(run)).toEqual([
			'count',
			'status',
			...['sleep', 'count', 'status'],
			...['sleep', 'count', 'status'],
		]);
		expect(run.output).toContain('1 connector(s) ok\n');
	});

	test('a failed connector fails the rollout', () => {
		const run = pass({ passes: ['failed'] });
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
		(_case, deploy, expected) => {
			const run = pass(deploy);
			expect(run.code).toBe(1);
			expect(polls(run)).toEqual(expected);
			expect(callsOf(run, 'docker logs')).toEqual(['docker logs --tail 20 sync1']);
			expect(run.output).toContain('the wf-sync container restarted 1 time(s)');
		},
	);

	test('a container that goes away during the wait is named', () => {
		const run = pass({ passes: ['none'], restarts: [0, 0, null] });
		expect(run.code).toBe(1);
		expect(polls(run)).toEqual(['count', 'status', 'sleep', 'count', 'status', 'sleep', 'count']);
		expect(run.output).toContain('rollout: cannot inspect the wf-sync container (sync1)');
	});

	test('the wait has a limit', () => {
		const run = pass({ passes: ['none'], waitMinutes: 1 });
		expect(run.code).toBe(1);
		expect(callsOf(run, 'sleep 5')).toHaveLength(12);
		expect(run.output).toContain('No finished pass yet');
		expect(run.output).toContain('rollout: no finished pass after 1 minute(s)');
		expect(callsOf(run, 'docker logs')).toEqual(['docker logs --tail 20 sync1']);
	});

	test('a missing container is named', () => {
		const run = pass({ passes: ['ok'], missing: true });
		expect(run.code).toBe(1);
		expect(run.output).toContain('rollout: the wf-sync container is not running');
		expect(callsOf(run, 'docker exec')).toEqual([]);
	});
});

describe('the library of the rollout', () => {
	test.each(['--check', '--apply'] as const)('%s: the library is not installed', (mode) => {
		const run = rollout(mode, { config: BASE, installed: null });
		expect(run.code).toBe(1);
		expect(run.output).toBe(`rollout: @alxwlw/dokploy is not installed: ${INSTALL}\n`);
		expect(run.calls).toEqual([]);
	});

	test.each(['--check', '--apply'] as const)(
		'%s: another version of the library is installed',
		(mode) => {
			const run = rollout(mode, { config: BASE, installed: '0.0.9' });
			expect(run.code).toBe(1);
			expect(run.output).toContain(
				`rollout: @alxwlw/dokploy 0.0.9 is installed, package.json names ${NAMED_VERSION}: ${INSTALL}\n`,
			);
			for (const program of ['op', 'docker', 'curl', 'tailscale']) {
				expect(called(run, program)).toBe(false);
			}
		},
	);

	test('no warning about the name of the compose', () => {
		const run = rollout('--apply', { config: BASE });
		expect(run.output).toContain('wf-sync/wealthfolio exists (wf-sync-test)');
		expect(run.output).not.toContain('warning:');
	});
});

describe('an empty panel', () => {
	const empty = { config: BASE, app: 'missing', node: false } as const;

	test('--check of an empty panel', () => {
		const run = rollout('--check', empty);
		expect(run.code).toBe(0);
		expect(run.output).toContain('  would create project wf-sync\n');
		expect(run.output).toContain(
			'  would create app wf-sync/wealthfolio (appName base wf-sync, Dokploy appends a suffix)\n',
		);
		const config = run.output.indexOf('config.yaml: stored in Dokploy (-)');
		const compose = run.output.indexOf('Compose: stored in Dokploy (-)');
		expect(config).toBeGreaterThan(-1);
		expect(compose).toBeGreaterThan(config);
		expect(run.output.slice(config, compose)).toContain('\n+wealthfolio:\n');
		expect(run.curl.requests().filter((request) => request.includes(DOKPLOY_URL))).toEqual([
			`GET ${DOKPLOY_URL}/api/project.all`,
		]);
	});

	test('--apply on an empty panel', () => {
		const run = rollout('--apply', { ...empty, deploy: { passes: ['ok'] } });
		expect(run.code).toBe(0);
		expect(run.curl.body('project.create')).toEqual({
			name: 'wf-sync',
			description: 'Wealthfolio and wf-sync',
		});
		expect(run.curl.body('compose.create')).toEqual({
			name: 'wealthfolio',
			appName: 'wf-sync',
			description: 'Wealthfolio and wf-sync',
			environmentId: 'e1',
			composeType: 'docker-compose',
		});
		expect(run.stored.env.trimEnd().split('\n').at(-1)).toBe(`TS_AUTHKEY='${TAILSCALE.key}'`);
		const minted = run.calls.indexOf('POST https://api.tailscale.com/api/v2/tailnet/-/keys');
		expect(minted).toBeGreaterThan(-1);
		expect(run.curl.body('v2/tailnet/-/keys')?.capabilities?.devices.create.tags).toEqual([
			'tag:apps',
		]);
		expect(run.calls.indexOf(`POST ${DOKPLOY_URL}/api/project.create`)).toBeGreaterThan(minted);
		const seen = `${run.output}\n${run.calls.join('\n')}`;
		for (const secret of [TAILSCALE.key, TAILSCALE.secret, TAILSCALE.token]) {
			expect(seen).not.toContain(secret);
		}
	});

	test('a node that is not there after the deploy is no error', () => {
		const run = rollout('--apply', { ...empty, unregistered: true, deploy: { passes: ['ok'] } });
		expect(run.code).toBe(0);
		expect(run.output).toContain('\nNode: wealthfolio.tailnet.example \n');
	});

	test.each(['--check', '--apply'] as const)('%s: a new app beside a node of its name', (mode) => {
		const run = rollout(mode, { config: BASE, app: 'missing' });
		expect(run.code).toBe(1);
		expect(run.output).toContain(
			'the tailnet already has a device wealthfolio.tailnet.example and the app is new',
		);
		expect(run.curl.requests().filter((request) => request.startsWith('POST '))).toEqual([]);
	});
});

describe('what reaches Dokploy', () => {
	const finished: Deploy = { passes: ['ok'] };

	test('the order of the writes', () => {
		const run = rollout('--apply', { config: BASE, deploy: finished });
		expect(run.code).toBe(0);
		expect(dokployRequests(run)).toEqual([
			'GET project.all',
			'GET compose.one',
			'POST compose.update',
			'POST compose.saveEnvironment',
			'GET compose.one',
			'POST mounts.create',
			'POST compose.deploy',
			'GET compose.one',
		]);
	});

	test('a stored config.yaml is updated', () => {
		const run = rollout('--apply', { config: BASE, mount: 'old: config\n', deploy: finished });
		expect(run.code).toBe(0);
		expect(run.curl.body('mounts.update')).toEqual({ mountId: 'm1', content: BASE });
		expect(run.curl.count('mounts.create')).toBe(0);
	});

	test.each([
		['created', 'mounts.create', undefined],
		['updated', 'mounts.update', 'old: config\n'],
	])('a long Cyrillic line of config.yaml is %s as it is', (_case, endpoint, mount) => {
		// The space makes the letters start at an odd byte: byte 4096 falls inside one of them.
		const config = `${BASE}# ${'ф'.repeat(5000)}\n`;
		const run = rollout('--apply', { config, mount });
		expect(run.curl.body(endpoint)?.content).toBe(config);
	});

	test.each([undefined, 'old: config\n'])(
		'a refused config.yaml stops the rollout (stored: %p)',
		(mount) => {
			const run = rollout('--apply', {
				config: BASE,
				mount,
				configRefused: true,
				deploy: finished,
			});
			expect(run.code).toBe(1);
			const endpoint = mount === undefined ? 'mounts.create' : 'mounts.update';
			expect(run.output.trimEnd().split('\n').at(-1)).toBe(
				`rollout: Dokploy ${endpoint}: HTTP 500 boom`,
			);
			expect(run.curl.count('compose.deploy')).toBe(0);
		},
	);

	test.each([
		['a successful --apply', '--apply', { config: BASE, deploy: finished }, 0],
		['a refused deploy', '--apply', { config: BASE }, 1],
		['--check', '--check', { config: BASE }, 0],
		['a minted key', '--apply', { config: BASE, node: false, deploy: finished }, 0],
	] as const)('the keys leave the disk after %s', (_case, mode, options, code) => {
		const run = rollout(mode, options);
		expect(run.code).toBe(code);
		expect(readdirSync(run.tmpDir).filter((name) => name.startsWith('tmp.'))).toEqual([]);
		const configs = run.curl.configs();
		expect(configs.length).toBeGreaterThan(0);
		for (const { path, mode: fileMode, dirMode } of configs) {
			expect(existsSync(path)).toBe(false);
			expect([fileMode, dirMode]).toEqual(['600', '700']);
		}
	});
});
