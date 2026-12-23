/** The HEALTHCHECK of the image: its command, run by a real `sh` over a fake `bun`. */

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

const DOCKERFILE = join(import.meta.dir, '..', 'Dockerfile');

/** Everything after `CMD ` of the HEALTHCHECK instruction, its continued lines joined as Docker does. */
function healthcheckCommand(): string {
	const lines = readFileSync(DOCKERFILE, 'utf8').replace(/\\\n/g, '').split('\n');
	const command = lines.find((line) => line.startsWith('HEALTHCHECK '))?.split('CMD ')[1];
	if (!command) {
		throw new Error('the Dockerfile has no HEALTHCHECK with a CMD');
	}
	return command;
}

/** Runs the command as Docker does in the shell form, with a `bun` that records its arguments and ends with `bunCode`. */
function healthcheck(bunCode: number): { code: number | null; args: string } {
	const dir = mkdtempSync(join(tmpdir(), 'wf-sync-health-'));
	try {
		const args = join(dir, 'args');
		writeFileSync(join(dir, 'bun'), `#!/bin/sh\necho "$*" > '${args}'\nexit ${bunCode}\n`);
		chmodSync(join(dir, 'bun'), 0o755);
		const run = Bun.spawnSync(['sh', '-c', healthcheckCommand()], {
			env: { PATH: `${dir}:${process.env.PATH}` },
		});
		return { code: run.exitCode, args: readFileSync(args, 'utf8').trim() };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('the healthcheck of the image', () => {
	test.each([
		[0, 0],
		[1, 1],
		[2, 0],
		[3, 0],
		[137, 1],
	])('status answering %d ends the healthcheck with %d', (bunCode, expected) => {
		expect(healthcheck(bunCode)).toEqual({ code: expected, args: 'src/cli.ts status' });
	});
});
