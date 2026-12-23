/**
 * Runs deploy/dokploy-rollout.sh with `op`, `docker`, `curl`, `tailscale` and `sleep` faked on PATH. A fake answers
 * the calls the rollout is expected to make, fails on any other and never starts the real program. This file
 * is also the fakes of all but `sleep`: their wrappers on PATH run it with the directory of the case and a name.
 * `jq` and `date` are not faked: their wrappers log the arguments and run the real ones, so that a secret
 * passed to `jq` shows, and so does the moment the rollout reads the clock.
 * The fake `sleep` is the exception: it takes any call and only logs it, so no case waits.
 */

import {
	appendFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DaemonRecord } from '../src/last-pass.ts';

export interface Dokploy {
	composeFile: string;
	env: string;
}

/** What happens once Dokploy is asked to deploy. */
export interface Deploy {
	/** The sync container was not recreated: it runs since before config.yaml was written. */
	kept?: boolean;
	/** The sync container started in the very second config.yaml was written. */
	sameSecond?: boolean;
	/** What `status` finds, call by call since the last start of the container; the last one repeats. */
	passes: ('none' | 'ok' | 'failed' | 'broke off')[];
	/** The same after `docker restart`; `passes` unless given. */
	afterRestart?: Deploy['passes'];
	/**
	 * RestartCount, inspect by inspect over the whole run: the one the rollout reads beside StartedAt, again
	 * after its `docker restart`, then one for each poll of the wait. The last one repeats, 0 unless given. At
	 * `null` the container is gone and the inspect is refused.
	 */
	restarts?: (number | null)[];
	/** The container is gone. */
	missing?: boolean;
	/** Minutes in WF_PASS_WAIT_MINUTES. */
	waitMinutes?: number;
}

export interface RolloutOptions {
	config: string;
	/** Fields of the 1Password item; WF_PASSWORD, WF_SECRET_KEY and DOKPLOY_API_KEY have test values of their own. */
	fields?: Record<string, string>;
	/** What Dokploy holds before the run. */
	stored?: Partial<Dokploy>;
	/** Changes the compose file the run deploys. */
	compose?: (text: string) => string;
	/** The image knows no `env` command. */
	oldImage?: boolean;
	/** The image knows `env` and has no healthcheck. */
	noHealthcheck?: boolean;
	/** Without it `compose.deploy` is refused, which ends the run. */
	deploy?: Deploy;
	/** WF_PASS_WAIT_MINUTES as written; `deploy.waitMinutes` sets it too. */
	waitSetting?: string;
}

export interface RolloutRun {
	code: number;
	/** stdout and stderr together. */
	output: string;
	/** Every call of a fake, of `jq` and of `date`: the program and its arguments, a line per call. */
	calls: string[];
	/** What Dokploy holds after the run. */
	stored: Dokploy;
	/** When the container that `docker restart` started began, if it was called. */
	restartedAt?: string;
}

/** What the fakes of one run share, in state.json. */
interface World {
	fields: Record<string, string>;
	stored: Dokploy;
	mounts: unknown[];
	oldImage: boolean;
	noHealthcheck: boolean;
	deploy?: Deploy;
	deployments: unknown[];
	/** The sync container: when it started, `status` calls since then, RestartCount reads of the run. */
	startedAt?: string;
	restartedAt?: string;
	statusCalls: number;
	countCalls: number;
}

export const FIELDS = {
	WF_PASSWORD: 'test-wf-password',
	WF_SECRET_KEY: 'test-wf-secret-key',
	DOKPLOY_API_KEY: 'test-dokploy-key',
};

export const STORED_ENV = "TS_AUTHKEY='tskey-auth-stored'\n";

const PROGRAMS = ['op', 'docker', 'curl', 'tailscale'];
const LOGGED = ['jq', 'date'];
const APP = join(import.meta.dir, '..');
const OP_ITEM = 'op://test/wf-sync';
const DOKPLOY_URL = 'http://dokploy.invalid';
const SYNC_CONTAINER = 'sync1';
const HOUR = 3_600_000;
/**
 * What the image from before the `env` command answers to it: it loads the config before it looks at the
 * command, so a config with `${WF_PASSWORD}` fails there.
 */
const OLD_IMAGE_ANSWER = 'Environment variable WF_PASSWORD is not set';

export async function rollout(
	mode: '--check' | '--apply',
	options: RolloutOptions,
): Promise<RolloutRun> {
	const dir = mkdtempSync(join(tmpdir(), 'wfsync-rollout-'));
	try {
		const deploy = join(dir, 'deploy');
		cpSync(join(APP, 'deploy'), deploy, { recursive: true });
		const composePath = join(deploy, 'docker-compose.dokploy.yml');
		if (options.compose) {
			writeFileSync(composePath, options.compose(readFileSync(composePath, 'utf8')));
		}
		const bin = join(dir, 'bin');
		mkdirSync(bin);
		for (const program of PROGRAMS) {
			writeFileSync(
				join(bin, program),
				`#!/usr/bin/env bash\nexec "${process.execPath}" "${import.meta.path}" "${dir}" ${program} "$@"\n`,
				{ mode: 0o755 },
			);
		}
		for (const program of LOGGED) {
			const real = Bun.which(program);
			if (!real) throw new Error(`${program} is not on PATH`);
			writeFileSync(
				join(bin, program),
				`#!/usr/bin/env bash\nargs="$*"\nprintf '${program} %s\\n' "\${args//$'\\n'/ }" >>"${dir}/calls.log"\nexec "${real}" "$@"\n`,
				{ mode: 0o755 },
			);
		}
		writeFileSync(join(dir, 'config.yaml'), options.config);
		const world: World = {
			fields: { ...FIELDS, ...options.fields },
			stored: { composeFile: '', env: STORED_ENV, ...options.stored },
			mounts: [],
			oldImage: options.oldImage ?? false,
			noHealthcheck: options.noHealthcheck ?? false,
			deploy: options.deploy,
			deployments: [],
			statusCalls: 0,
			countCalls: 0,
		};
		writeFileSync(join(dir, 'state.json'), JSON.stringify(world));
		writeFileSync(join(dir, 'calls.log'), '');

		// Not a bun process like the other fakes: the wait loop calls it over and over.
		writeFileSync(
			join(bin, 'sleep'),
			`#!/usr/bin/env bash\nprintf 'sleep %s\\n' "$*" >>"${dir}/calls.log"\n`,
			{ mode: 0o755 },
		);

		// Nothing is inherited but PATH: the rollout reads its settings from the environment.
		const env = {
			PATH: `${bin}:${process.env.PATH}`,
			HOME: dir,
			TMPDIR: dir,
			WF_SYNC_CONFIG_FILE: join(dir, 'config.yaml'),
			WF_OP_ITEM: OP_ITEM,
			DOKPLOY_URL,
		};
		const waitSetting = options.waitSetting ?? options.deploy?.waitMinutes?.toString();
		if (waitSetting !== undefined) Object.assign(env, { WF_PASS_WAIT_MINUTES: waitSetting });
		const wrapped = [...PROGRAMS, ...LOGGED, 'sleep'];
		const found = Bun.spawnSync(['bash', '-c', `command -v ${wrapped.join(' ')}`], { env });
		const expected = wrapped.map((program) => join(bin, program)).join('\n');
		if (found.stdout.toString().trim() !== expected) {
			throw new Error(`the fakes are not first on PATH: ${found.stdout.toString()}`);
		}

		const run = Bun.spawn(['bash', '-c', 'exec bash dokploy-rollout.sh "$0" 2>&1', mode], {
			cwd: deploy,
			env,
			stdin: 'ignore',
			stdout: 'pipe',
			// What stops a run that hangs. Cases run side by side, so this is far above what one run takes alone.
			timeout: 60_000,
		});
		const output = await new Response(run.stdout).text();
		const code = await run.exited;
		const after = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as World;
		return {
			code,
			output,
			calls: readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean),
			stored: after.stored,
			restartedAt: after.restartedAt,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function refuse(message: string): never {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

async function op(args: string[], world: World): Promise<void> {
	const [command, reference = ''] = args;
	if (command !== 'read' || args.length !== 2 || !reference.startsWith(`${OP_ITEM}/`)) {
		refuse(`unexpected call: op ${args.join(' ')}`);
	}
	// The real `op` may read its stdin: a loop that feeds itself through stdin would lose its lines here.
	await Bun.stdin.text();
	const value = world.fields[reference.slice(OP_ITEM.length + 1)];
	if (value === undefined) refuse(`[ERROR] no field ${reference}`);
	process.stdout.write(`${value}\n`);
}

/** A time as `docker inspect` prints it, with nanoseconds. */
const dockerTime = (ms: number): string => new Date(ms).toISOString().replace('Z', '123456Z');

const save = (dir: string, world: World): void =>
	writeFileSync(join(dir, 'state.json'), JSON.stringify(world));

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

/** `status` in the container: the daemon's record of the case, answered by the real command. */
async function status(dir: string, world: World, since: string): Promise<never> {
	const deploy = world.deploy;
	if (!deploy || !world.startedAt) refuse('unexpected call: docker exec before a deploy');
	const passes = (world.restartedAt && deploy.afterRestart) || deploy.passes;
	const found = passes[Math.min(world.statusCalls, passes.length - 1)];
	if (!found) refuse('the case gives `status` nothing to find');
	world.statusCalls++;
	save(dir, world);
	// Imported here: every fake call loads this file, and only this one needs the config parser.
	const { loadConfig } = await import('../src/config.ts');
	const { lastPassPath, writeRecord } = await import('../src/last-pass.ts');
	const configPath = join(dir, 'config.yaml');
	const env = { ...world.fields, PATH: process.env.PATH };
	const config = await loadConfig(configPath, env);
	writeRecord(lastPassPath(config.stateFile), record(world.startedAt, found));
	const cli = Bun.spawn(
		[process.execPath, join(APP, 'src', 'cli.ts'), 'status', '--since', since, '-c', configPath],
		{ env, stdout: 'inherit', stderr: 'inherit' },
	);
	process.exit(await cli.exited);
}

async function docker(args: string[], dir: string, world: World): Promise<void> {
	const line = args.join(' ');
	const image = String.raw`ghcr\.io/alxwlw/wf-sync:\S+`;
	if (new RegExp(`^run --rm -i --network none ${image} env -c /dev/stdin$`).test(line)) {
		if (world.oldImage) refuse(OLD_IMAGE_ANSWER);
		const cli = Bun.spawn(
			[process.execPath, join(APP, 'src', 'cli.ts'), 'env', '-c', '/dev/stdin'],
			{ stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' },
		);
		process.exit(await cli.exited);
	}
	if (
		new RegExp(`^run --rm -i --entrypoint bun ${image} -e `).test(line) &&
		line.includes('Bun.password.hash')
	) {
		await Bun.stdin.text();
		process.stdout.write('$argon2id$fake\n');
		return;
	}
	if (
		new RegExp(
			String.raw`^image inspect -f \{\{if \.Config\.Healthcheck\}\}yes\{\{end\}\} ${image}$`,
		).test(line)
	) {
		process.stdout.write(world.noHealthcheck ? '\n' : 'yes\n');
		return;
	}
	const project = 'label=com.docker.compose.project=wf-sync-test';
	if (line === `ps -qf ${project} -f label=com.docker.compose.service=wf-sync`) {
		if (!world.deploy?.missing) process.stdout.write(`${SYNC_CONTAINER}\n`);
		return;
	}
	if (line === `inspect -f {{.State.StartedAt}} ${SYNC_CONTAINER}` && world.startedAt) {
		process.stdout.write(`${world.startedAt}\n`);
		return;
	}
	if (line === `inspect -f {{.RestartCount}} ${SYNC_CONTAINER}` && world.startedAt) {
		const counts = world.deploy?.restarts ?? [0];
		const count = counts[Math.min(world.countCalls, counts.length - 1)];
		if (count === null) refuse(`error: no such object: ${SYNC_CONTAINER}`);
		process.stdout.write(`${count}\n`);
		world.countCalls++;
		save(dir, world);
		return;
	}
	if (line === `restart ${SYNC_CONTAINER}` && world.startedAt) {
		world.startedAt = world.restartedAt = dockerTime(Date.now() + 2 * HOUR);
		world.statusCalls = 0;
		save(dir, world);
		process.stdout.write(`${SYNC_CONTAINER}\n`);
		return;
	}
	if (line === `logs --tail 20 ${SYNC_CONTAINER}`) {
		process.stdout.write('a line of the sync log\n');
		return;
	}
	const since = new RegExp(
		String.raw`^exec ${SYNC_CONTAINER} bun src/cli\.ts status --since (\S+)$`,
	).exec(line)?.[1];
	if (since) await status(dir, world, since);
	refuse(`unexpected call: docker ${line}`);
}

function tailscale(args: string[]): void {
	if (args.join(' ') !== 'status --json') refuse(`unexpected call: tailscale ${args.join(' ')}`);
	const node = {
		ID: 'n1',
		DNSName: 'wealthfolio.example.ts.net.',
		Tags: ['tag:apps'],
		Online: true,
	};
	process.stdout.write(JSON.stringify({ MagicDNSSuffix: 'example.ts.net', Peer: { n1: node } }));
}

/**
 * The calls the rollout makes to Dokploy and to Wealthfolio. Without `deploy` in the case the deploy is
 * refused, to end the run there.
 */
async function curl(args: string[], dir: string, world: World): Promise<void> {
	const url = args.at(-1) ?? '';
	const auth = 'https://wealthfolio.example.ts.net/api/v1/auth/status';
	if (args.join(' ') === `-fsS -m 5 -o /dev/null ${auth}`) return;
	const out = args[args.indexOf('-o') + 1];
	const post = args.includes('--data-binary');
	if (!url.startsWith(`${DOKPLOY_URL}/api/`) || !args.includes('-o') || !out) {
		refuse(`unexpected call: curl ${args.join(' ')}`);
	}
	const call = `${post ? 'POST' : 'GET'} ${url.slice(`${DOKPLOY_URL}/api/`.length)}`;
	const body = post ? JSON.parse(await Bun.stdin.text()) : undefined;
	let status = 200;
	let answer: unknown = {};
	if (call === 'GET project.all') {
		const compose = [{ name: 'wealthfolio', composeId: 'c1' }];
		answer = [{ name: 'wf-sync', environments: [{ environmentId: 'e1', compose }] }];
	} else if (call === 'GET compose.one?composeId=c1') {
		const { stored, mounts, deployments } = world;
		answer = { appName: 'wf-sync-test', ...stored, mounts, deployments };
	} else if (call === 'POST compose.update') {
		world.stored.composeFile = body.composeFile;
	} else if (call === 'POST compose.saveEnvironment') {
		world.stored.env = body.env;
	} else if (call === 'POST mounts.create') {
		world.mounts.push({ mountId: 'm1', ...body });
		// The container that the deploy keeps or recreates, by when config.yaml was written.
		const second = Math.floor(Date.now() / 1000) * 1000;
		if (world.deploy?.sameSecond) {
			world.startedAt = dockerTime(second + 999);
		} else if (world.deploy) {
			world.startedAt = dockerTime(second + (world.deploy.kept ? -HOUR : HOUR));
		}
	} else if (call === 'POST compose.deploy' && world.deploy) {
		world.deployments.push({
			deploymentId: 'd1',
			createdAt: dockerTime(Date.now()),
			status: 'done',
		});
	} else if (call === 'POST compose.deploy') {
		status = 500;
		answer = { message: 'stop here' };
	} else {
		refuse(`unexpected call: curl ${call}`);
	}
	writeFileSync(join(dir, 'state.json'), JSON.stringify(world));
	writeFileSync(out, JSON.stringify(answer));
	process.stdout.write(String(status));
}

if (import.meta.main) {
	const [dir = '', program = '', ...args] = process.argv.slice(2);
	appendFileSync(join(dir, 'calls.log'), `${[program, ...args].join(' ')}\n`);
	const world = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as World;
	if (program === 'op') await op(args, world);
	else if (program === 'docker') await docker(args, dir, world);
	else if (program === 'tailscale') tailscale(args);
	else if (program === 'curl') await curl(args, dir, world);
	else refuse(`unexpected call: ${program}`);
}
