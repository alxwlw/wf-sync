/**
 * Runs deploy/dokploy-rollout.sh with `op`, `docker`, `curl` and `tailscale` faked on PATH. A fake answers
 * the calls the rollout is expected to make, fails on any other and never starts the real program. This file
 * is also the fakes themselves: each wrapper on PATH runs it with the directory of the case and its name.
 * `jq` is not faked: its wrapper logs the arguments and runs the real one, so that a secret passed to it shows.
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

export interface Dokploy {
	composeFile: string;
	env: string;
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
}

export interface RolloutRun {
	code: number;
	/** stdout and stderr together. */
	output: string;
	/** Every call of a fake and of `jq`: the program and its arguments, a line per call. */
	calls: string[];
	/** What Dokploy holds after the run. */
	stored: Dokploy;
}

/** What the fakes of one run share, in state.json. */
interface World {
	fields: Record<string, string>;
	stored: Dokploy;
	mounts: unknown[];
	oldImage: boolean;
}

export const FIELDS = {
	WF_PASSWORD: 'test-wf-password',
	WF_SECRET_KEY: 'test-wf-secret-key',
	DOKPLOY_API_KEY: 'test-dokploy-key',
};

export const STORED_ENV = "TS_AUTHKEY='tskey-auth-stored'\n";

const PROGRAMS = ['op', 'docker', 'curl', 'tailscale'];
const APP = join(import.meta.dir, '..');
const OP_ITEM = 'op://test/wf-sync';
const DOKPLOY_URL = 'http://dokploy.invalid';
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
		const jq = Bun.which('jq');
		if (!jq) throw new Error('jq is not on PATH');
		writeFileSync(
			join(bin, 'jq'),
			`#!/usr/bin/env bash\nargs="$*"\nprintf 'jq %s\\n' "\${args//$'\\n'/ }" >>"${dir}/calls.log"\nexec "${jq}" "$@"\n`,
			{ mode: 0o755 },
		);
		writeFileSync(join(dir, 'config.yaml'), options.config);
		const world: World = {
			fields: { ...FIELDS, ...options.fields },
			stored: { composeFile: '', env: STORED_ENV, ...options.stored },
			mounts: [],
			oldImage: options.oldImage ?? false,
		};
		writeFileSync(join(dir, 'state.json'), JSON.stringify(world));
		writeFileSync(join(dir, 'calls.log'), '');

		// Nothing is inherited but PATH: the rollout reads its settings from the environment.
		const env = {
			PATH: `${bin}:${process.env.PATH}`,
			HOME: dir,
			TMPDIR: dir,
			WF_SYNC_CONFIG_FILE: join(dir, 'config.yaml'),
			WF_OP_ITEM: OP_ITEM,
			DOKPLOY_URL,
		};
		const wrapped = [...PROGRAMS, 'jq'];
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
			timeout: 20_000,
		});
		const output = await new Response(run.stdout).text();
		const code = await run.exited;
		return {
			code,
			output,
			calls: readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean),
			stored: (JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as World).stored,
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

async function docker(args: string[], world: World): Promise<void> {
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

/** The calls the rollout makes to Dokploy, until the deploy, which is refused to end the run. */
async function curl(args: string[], dir: string, world: World): Promise<void> {
	const url = args.at(-1) ?? '';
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
		answer = { appName: 'wf-sync-test', ...world.stored, mounts: world.mounts, deployments: [] };
	} else if (call === 'POST compose.update') {
		world.stored.composeFile = body.composeFile;
	} else if (call === 'POST compose.saveEnvironment') {
		world.stored.env = body.env;
	} else if (call === 'POST mounts.create') {
		world.mounts.push({ mountId: 'm1', ...body });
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
	else if (program === 'docker') await docker(args, world);
	else if (program === 'tailscale') tailscale(args);
	else if (program === 'curl') await curl(args, dir, world);
	else refuse(`unexpected call: ${program}`);
}
