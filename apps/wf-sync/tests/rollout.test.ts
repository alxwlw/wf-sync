/** deploy/dokploy-rollout.sh run by bash against faked programs: what reaches Dokploy and what stops it. */

import { describe, expect, setDefaultTimeout, test } from 'bun:test';

import { rollout } from './rollout-fakes.ts';

// A run starts a process per faked call.
setDefaultTimeout(30_000);

const BASE = `wealthfolio:
  url: http://wealthfolio:8088
  password: \${WF_PASSWORD}
`;

describe('dokploy-rollout.sh', () => {
	test('--check reports the compose, the env and config.yaml, and writes nothing', async () => {
		const run = await rollout('--check', { config: BASE });
		expect(run.code).toBe(0);
		expect(run.output).toContain('env WF_PASSWORD (new)');
		expect(run.output).toContain('Check done, nothing written');
		expect(run.stored).toEqual({ composeFile: '', env: "TS_AUTHKEY='tskey-auth-stored'\n" });
	});
});
