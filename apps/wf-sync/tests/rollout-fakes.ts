/**
 * Runs deploy/dokploy-rollout.sh in a sandbox of `@alxwlw/stand`: `op`, `docker`, `curl`, `tailscale` and
 * `sleep` are fakes first on PATH. A fake answers the calls the rollout is expected to make; any other call is
 * refused and fails the test, and never starts the real program. The script and the compose are copies, laid out
 * as in the checkout: `checkout/apps/wf-sync/{deploy,node_modules,package.json}`.
 * `jq` and `date` are not faked: the stand logs their arguments and runs the real ones, so that a secret passed
 * to `jq` shows, and so does the moment the rollout reads the clock.
 * The fake `sleep` takes any call and only logs it, so no case waits.
 */

import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import {
	type CurlFake,
	type CurlRoute,
	type DokployFake,
	fakeCurl,
	fakeDocker,
	fakeDokploy,
	fakeOp,
	fakeTailscale,
	sq,
	type Stand,
	type TailscalePeer,
	UNEXPECTED_ROUTE,
} from '@alxwlw/stand';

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
	/** The requests of the run and their bodies. */
	curl: CurlFake;
}

export const FIELDS = {
	WF_PASSWORD: 'test-wf-password',
	WF_SECRET_KEY: 'test-wf-secret-key',
	DOKPLOY_API_KEY: 'test-dokploy-key',
};

export const STORED_ENV = "TS_AUTHKEY='tskey-auth-stored'\n";

const APP = join(import.meta.dir, '..');
const OP_ITEM = 'op://test/wf-sync';
const DOKPLOY_URL = 'http://dokploy.invalid';
const SYNC_CONTAINER = 'sync1';
/** The node of the sidecar, under the MagicDNS suffix that the stand's `tailscale` answers with. */
const NODE: TailscalePeer = {
	ID: 'n1',
	DNSName: 'wealthfolio.tailnet.example.',
	Tags: ['tag:apps'],
	Online: true,
};
const AUTH_STATUS = 'https://wealthfolio.tailnet.example/api/v1/auth/status';
/**
 * What the image from before the `env` command answers to it: it loads the config before it looks at the
 * command, so a config with `${WF_PASSWORD}` fails there.
 */
const OLD_IMAGE_ANSWER = 'Environment variable WF_PASSWORD is not set';

/** The stand's `op` leaves its stdin alone; the real one may read it. */
function fakeOpReadingStdin(s: Stand, fields: Record<string, string>): void {
	const refs = Object.entries(fields).map(([name, value]) => [`${OP_ITEM}/${name}`, value]);
	fakeOp(s, { refs: Object.fromEntries(refs) });
	// A loop that feeds itself through stdin loses its lines here.
	renameSync(join(s.bin, 'op'), join(s.bin, 'op.stand'));
	s.stub('op', 'cat >/dev/null; exec "$D/bin/op.stand" "$@"', { quiet: true });
}

/** `mounts.create` and `mounts.update`: the stand's Dokploy knows no mounts. */
function mountRoutes(s: Stand, deploy: Deploy | undefined): CurlRoute[] {
	const jq = sq(s.real('jq'));
	const date = sq(s.real('date'));
	const rewrite = (filter: string): string =>
		`n=$(${jq} --argjson b "$req" ${sq(filter)} "$D/dokploy/compose.json") && printf '%s\\n' "$n" >"$D/dokploy/compose.json"`;
	// The container that the deploy keeps or recreates, by when config.yaml was written.
	let start = '';
	if (deploy) {
		let [offset, millis] = [3600, '000'];
		if (deploy.sameSecond) [offset, millis] = [0, '999'];
		else if (deploy.kept) offset = -3600;
		start = `at=$(${date} -u -d "@$(($(${date} +%s) + ${offset}))" +%Y-%m-%dT%H:%M:%S)
printf '%s' "$at.${millis}123456Z" >"$D/container/startedAt"`;
	}
	return [
		{
			match: `POST ${DOKPLOY_URL}/api/mounts.create`,
			run: `${rewrite('.mounts += [{mountId: "m1"} + $b]')}\n${start}`,
		},
		{
			match: `POST ${DOKPLOY_URL}/api/mounts.update`,
			run: `if ${jq} -e --argjson b "$req" 'any(.mounts[]; .mountId == $b.mountId)' "$D/dokploy/compose.json" >/dev/null; then
${rewrite('.mounts |= map(if .mountId == $b.mountId then .content = $b.content else . end)')}
${start}
else
${UNEXPECTED_ROUTE}
fi`,
		},
	];
}

/** Dokploy with the app of the rollout, and Wealthfolio behind its node. */
function fakeApis(s: Stand, options: RolloutOptions): { dokploy: DokployFake; curl: CurlFake } {
	const app = { name: 'wealthfolio', composeId: 'c1' };
	const dokploy = fakeDokploy(s, {
		projects: [
			{ name: 'wf-sync', projectId: 'p1', environments: [{ environmentId: 'e1', compose: [app] }] },
		],
		compose: {
			...app,
			appName: 'wf-sync-test',
			composeFile: '',
			env: STORED_ENV,
			...options.stored,
			mounts: [],
			deployments: [],
		},
	});
	const stopHere: CurlRoute = {
		match: `POST ${DOKPLOY_URL}/api/compose.deploy`,
		run: `code=500; resp='{"message":"stop here"}'`,
	};
	const authStatus: CurlRoute = {
		match: `GET ${AUTH_STATUS}`,
		run: `if [ "$ALL" != "-fsS -m 5 -o /dev/null $url" ]; then
${UNEXPECTED_ROUTE}
fi`,
	};
	// The app exists: a request that creates, deletes, stops or starts one is refused. The others answer
	// on the panel's own address and for this app only.
	const known = dokploy.routes
		.filter((route) => !/\.(create|delete|stop|start)$/.test(route.match))
		.map((route) => ({
			...route,
			match: route.match
				.replace('*/api/', `${DOKPLOY_URL}/api/`)
				.replace('composeId=*', `composeId=${app.composeId}`),
		}));
	const curl = fakeCurl(s, [
		...(options.deploy ? [] : [stopHere]),
		...mountRoutes(s, options.deploy),
		authStatus,
		...known,
	]);
	return { dokploy, curl };
}

/**
 * `docker`: the image of the sync and its container, whose state is files under `container/`. The names of the
 * config and `status` are answered by the real `src/cli.ts`.
 */
function fakeSyncDocker(
	s: Stand,
	options: RolloutOptions,
	configPath: string,
	fields: Record<string, string>,
): void {
	mkdirSync(join(s.dir, 'container'));
	const { deploy } = options;
	const image = 'ghcr.io/alxwlw/wf-sync:*';
	const bun = sq(process.execPath);
	const date = sq(s.real('date'));
	const project = 'label=com.docker.compose.project=wf-sync-test';
	const words = (list: (string | number | null)[]): string =>
		list.map((item) => sq(String(item))).join(' ');
	// The number of words of a call, where the pattern alone would let a `*` take several.
	const arity = (count: number): string => `[ $# = ${count} ] || exit 99`;
	const running = `[ -f "$D/container/startedAt" ] || { printf 'docker fake: no container before a deploy\\n' >&2; exit 99; }`;
	// Sets `n`, how often the call was made before, and `i`, the entry of `list` that answers it.
	const next = (counter: string): string => `n=0
[ ! -f "$D/container/${counter}" ] || n=$(<"$D/container/${counter}")
i=$((n < \${#list[@]} ? n : \${#list[@]} - 1))`;
	const passes = words(deploy?.passes ?? []);
	const afterRestart = deploy?.afterRestart
		? `[ ! -f "$D/container/restartedAt" ] || list=(${words(deploy.afterRestart)})`
		: '';
	const environment = Object.entries(fields)
		.map(([name, value]) => `export ${name}=${sq(value)}`)
		.join('\n');
	fakeDocker(s, {
		[`run --rm -i --network none ${image} env -c /dev/stdin`]: options.oldImage
			? `printf '%s\\n' ${sq(OLD_IMAGE_ANSWER)} >&2; exit 1`
			: `${arity(9)}
exec ${bun} ${sq(join(APP, 'src', 'cli.ts'))} env -c /dev/stdin`,
		[`run --rm -i --entrypoint bun ${image} -e *Bun.password.hash*`]: `${arity(8)}
cat >/dev/null
printf '%s\\n' '$argon2id$fake'`,
		[`image inspect -f {{if .Config.Healthcheck}}yes{{end}} ${image}`]: `printf '%s\\n' ${options.noHealthcheck ? "''" : 'yes'}`,
		[`ps -qf ${project} -f label=com.docker.compose.service=wf-sync`]: deploy?.missing
			? ':'
			: `printf '%s\\n' ${SYNC_CONTAINER}`,
		[`inspect -f {{.State.StartedAt}} ${SYNC_CONTAINER}`]: `${running}
printf '%s\\n' "$(<"$D/container/startedAt")"`,
		[`inspect -f {{.RestartCount}} ${SYNC_CONTAINER}`]: `${running}
list=(${words(deploy?.restarts ?? [0])})
${next('countCalls')}
[ "\${list[$i]}" != null ] || { printf 'error: no such object: ${SYNC_CONTAINER}\\n' >&2; exit 1; }
printf '%s\\n' "\${list[$i]}"
printf '%s' $((n + 1)) >"$D/container/countCalls"`,
		[`restart ${SYNC_CONTAINER}`]: `${running}
at=$(${date} -u -d '+2 hours' +%Y-%m-%dT%H:%M:%S.%NZ)
printf '%s' "$at" >"$D/container/startedAt"
printf '%s' "$at" >"$D/container/restartedAt"
printf 0 >"$D/container/statusCalls"
printf '%s\\n' ${SYNC_CONTAINER}`,
		[`logs --tail 20 ${SYNC_CONTAINER}`]: `echo 'a line of the sync log'`,
		[`exec ${SYNC_CONTAINER} bun src/cli.ts status --since *`]: `${arity(7)}
${running}
list=(${passes})
${afterRestart}
${next('statusCalls')}
[ "$i" -ge 0 ] || { echo 'the case gives \`status\` nothing to find' >&2; exit 99; }
printf '%s' $((n + 1)) >"$D/container/statusCalls"
${environment}
exec ${bun} ${sq(join(APP, 'tests', 'rollout-status.ts'))} ${sq(configPath)} "$(<"$D/container/startedAt")" "\${list[$i]}" "\${@: -1}"`,
	});
}

/** `rollout` over the sandboxes of `stand`, one for each run. */
export function rolloutOn(
	stand: () => Stand,
): (mode: '--check' | '--apply', options: RolloutOptions) => RolloutRun {
	return (mode, options) => {
		const s = stand();
		const app = join(s.dir, 'checkout', 'apps', 'wf-sync');
		const deploy = join(app, 'deploy');
		cpSync(join(APP, 'deploy'), deploy, { recursive: true });
		symlinkSync(join(APP, 'node_modules'), join(app, 'node_modules'));
		cpSync(join(APP, 'package.json'), join(app, 'package.json'));
		const composePath = join(deploy, 'docker-compose.dokploy.yml');
		if (options.compose) {
			writeFileSync(composePath, options.compose(readFileSync(composePath, 'utf8')));
		}
		const configPath = join(s.dir, 'config.yaml');
		writeFileSync(configPath, options.config);

		const fields = { ...FIELDS, ...options.fields };
		fakeOpReadingStdin(s, fields);
		fakeTailscale(s, { peers: [NODE] });
		const { dokploy, curl } = fakeApis(s, options);
		fakeSyncDocker(s, options, configPath, fields);
		s.passThrough('jq', 'date');
		s.stub('sleep', 'exit 0');

		// Nothing is inherited but PATH: the rollout reads its settings from the environment.
		const env: Record<string, string> = {
			TMPDIR: s.dir,
			WF_SYNC_CONFIG_FILE: configPath,
			WF_OP_ITEM: OP_ITEM,
			DOKPLOY_URL,
		};
		const waitSetting = options.waitSetting ?? options.deploy?.waitMinutes?.toString();
		if (waitSetting !== undefined) env.WF_PASS_WAIT_MINUTES = waitSetting;
		const wrapped = ['op', 'docker', 'curl', 'tailscale', 'jq', 'date', 'sleep'];
		const found = s.runText(`command -v ${wrapped.join(' ')}`, { env });
		const expected = wrapped.map((program) => join(s.bin, program)).join('\n');
		if (found.stdout.trim() !== expected) {
			throw new Error(`the fakes are not first on PATH: ${found.stdout}`);
		}

		const run = s.runText(`exec bash dokploy-rollout.sh ${mode} 2>&1`, { cwd: deploy, env });
		const { composeFile, env: storedEnv } = dokploy.compose() ?? {};
		if (typeof composeFile !== 'string' || typeof storedEnv !== 'string') {
			throw new Error('the compose of the stand lost its composeFile or env');
		}
		const restartedAt = join(s.dir, 'container', 'restartedAt');
		return {
			code: run.code,
			output: run.stdout,
			calls: s.calls(),
			stored: { composeFile, env: storedEnv },
			restartedAt: existsSync(restartedAt) ? readFileSync(restartedAt, 'utf8') : undefined,
			curl,
		};
	};
}
