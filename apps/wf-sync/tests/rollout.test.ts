/** deploy/dokploy-rollout.sh run by bash against faked programs: what reaches Dokploy and what stops it. */

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { parse } from 'yaml';

import { FIELDS, type RolloutRun, rollout, STORED_ENV } from './rollout-fakes.ts';

// A run starts a process per faked call.
setDefaultTimeout(30_000);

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
		for (const run of [applied, checked, changed]) {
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
