/**
 * Runs deploy/dokploy-rollout.sh in a sandbox of `@alxwlw/stand`: `op`, `docker`, `curl`, `tailscale` and
 * `sleep` are fakes first on PATH. A fake answers the calls the rollout is expected to make, as often as they come,
 * and never starts the real program; a call to anything else, or of another shape, is refused and fails the test.
 * The stand's fakes answer more than that, so each is narrowed here. Of a Dokploy request `curl` looks at the
 * method, the address, `-o`, the place of the URL and the body, not at the other flags and the headers; a request
 * to Tailscale, made only where a key is minted, is matched flag by flag. The script and the compose are copies,
 * laid out as in the checkout: `checkout/apps/wf-sync/{deploy,node_modules,package.json}`; the run starts
 * outside of `deploy`.
 * `jq` and `date` are not faked: the stand logs their arguments and runs the real ones, so that a secret passed
 * to `jq` shows, and so does the moment the rollout reads the clock.
 * The fake `sleep` takes any call and only logs it, so no case waits.
 */

import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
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
	tailscaleRoutes,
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
	/**
	 * The library in `node_modules`: the version of a copy that lies there, or `null` for no package. Without the
	 * option it is the installed package itself.
	 */
	installed?: string | null;
	/** Dokploy holds neither the project nor the app. */
	app?: 'missing';
	/** The tailnet has no node of the sidecar; the deploy adds it. A key is minted then. */
	node?: false;
	/** With `node: false`: the deploy adds no node either. */
	unregistered?: true;
	/** config.yaml is stored already, with this text, as the mount `m1`. */
	mount?: string;
	/** `mounts.create` and `mounts.update` answer HTTP 500. */
	configRefused?: true;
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
	/** The TMPDIR of the run; its mode is 755, so what is private in it was made so. */
	tmpDir: string;
}

export const FIELDS = {
	WF_PASSWORD: 'test-wf-password',
	WF_SECRET_KEY: 'test-wf-secret-key',
	DOKPLOY_API_KEY: 'test-dokploy-key',
};

export const STORED_ENV = "TS_AUTHKEY='tskey-auth-stored'\n";

/** What a run that mints a key reads from 1Password, and what Tailscale answers. */
export const TAILSCALE = {
	ref: 'op://test/tailscale/oauth-client-secret',
	secret: 'tskey-client-testid-testsecret',
	token: 'tsapitoken',
	key: 'tskey-auth-minted123',
};

const APP = join(import.meta.dir, '..');
const OP_ITEM = 'op://test/wf-sync';
export const DOKPLOY_URL = 'http://dokploy.invalid';
const TS_API = 'https://api.tailscale.com';
const SYNC_CONTAINER = 'sync1';
/** The node of the sidecar, under the MagicDNS suffix that the stand's `tailscale` answers with. */
const NODE: TailscalePeer = {
	ID: 'n1',
	DNSName: 'wealthfolio.tailnet.example.',
	Tags: ['tag:apps'],
	Online: true,
};
type DokployCall = [method: 'GET' | 'POST', endpoint: string, query?: string];

/** What a rollout asks Dokploy, whatever it holds: method, endpoint and query. `mounts.*` is a route of this file. */
const DOKPLOY_CALLS: DokployCall[] = [
	['GET', 'project.all'],
	['POST', 'compose.update'],
	['POST', 'compose.saveEnvironment'],
	['POST', 'compose.deploy'],
];
/** What only a rollout over an existing app asks. */
const EXISTING_APP_CALLS: DokployCall[] = [['GET', 'compose.one', '?composeId=c1']];
/** What only a rollout that creates the app asks. */
const MISSING_APP_CALLS: DokployCall[] = [
	['POST', 'project.create'],
	['POST', 'compose.create'],
	['GET', 'compose.one', '?composeId=cid1'],
];
const AUTH_STATUS = 'https://wealthfolio.tailnet.example/api/v1/auth/status';
/**
 * What the image from before the `env` command answers to it: it loads the config before it looks at the
 * command, so a config with `${WF_PASSWORD}` fails there.
 */
const OLD_IMAGE_ANSWER = 'Environment variable WF_PASSWORD is not set';

/** Puts `guard` in front of a fake of the stand: a call that it lets through reaches the fake as it came. */
function narrow(s: Stand, name: string, guard: string): void {
	renameSync(join(s.bin, name), join(s.bin, `${name}.stand`));
	s.stub(name, `${guard}\nexec "$D/bin/${name}.stand" "$@"`, { quiet: true });
}

/** `op` reads a field of the item of the rollout, the OAuth secret where a key is minted, and nothing else. */
function fakeItem(s: Stand, fields: Record<string, string>, mints: boolean): void {
	const refs = Object.entries(fields).map(([name, value]) => [`${OP_ITEM}/${name}`, value]);
	if (mints) refs.push([TAILSCALE.ref, TAILSCALE.secret]);
	fakeOp(s, { refs: Object.fromEntries(refs) });
	const allowed = `[[ $2 == ${sq(`${OP_ITEM}/`)}* ]]${mints ? ` || [ "$2" = ${sq(TAILSCALE.ref)} ]` : ''}`;
	// The real `op` may read its stdin, the stand's does not: a loop fed through stdin loses its lines here.
	narrow(
		s,
		'op',
		`[ $# = 2 ] && [ "$1" = read ] && { ${allowed}; } || exit 2
cat >/dev/null`,
	);
}

/** `tailscale status --json` and no other call. */
function fakeTailnet(s: Stand, peers: TailscalePeer[]): void {
	fakeTailscale(s, { peers });
	narrow(s, 'tailscale', `[ "$*" = 'status --json' ] || exit 99`);
}

/**
 * A request to Dokploy has its answer written to a file (`-o`) and its URL last; a POST has a JSON object as its
 * body, on stdin, and a GET has none. Any other shape is refused.
 */
function strictly(s: Stand, route: CurlRoute): CurlRoute {
	const jq = sq(s.real('jq'));
	const body = route.match.startsWith('POST ')
		? `[[ " $ALL " == *' --data-binary @- '* ]] && ${jq} -es 'length == 1 and (.[0] | type) == "object"' <<<"$req" >/dev/null 2>&1`
		: `[[ " $ALL " != *' --data-binary '* ]]`;
	return {
		match: route.match,
		run: `if [[ " $ALL" == *' -o '?*" $url" ]] && ${body}; then
${route.run}
else
${UNEXPECTED_ROUTE}
fi`,
	};
}

/**
 * The stand's Dokploy knows no mounts. A run that starts without a stored config.yaml may only create the mount, one
 * that starts with it may only update `m1`: the other call has no route.
 */
function mountRoute(s: Stand, options: RolloutOptions): CurlRoute {
	const jq = sq(s.real('jq'));
	const date = sq(s.real('date'));
	const { deploy, mount } = options;
	const endpoint = mount === undefined ? 'mounts.create' : 'mounts.update';
	const match = `POST ${DOKPLOY_URL}/api/${endpoint}`;
	if (options.configRefused) return { match, run: `code=500; resp='{"message":"boom"}'` };
	// The container that the deploy keeps or recreates, by when config.yaml was written.
	let start = '';
	if (deploy) {
		let [offset, millis] = [3600, '000'];
		if (deploy.sameSecond) [offset, millis] = [0, '999'];
		else if (deploy.kept) offset = -3600;
		start = `at=$(${date} -u -d "@$(($(${date} +%s) + ${offset}))" +%Y-%m-%dT%H:%M:%S)
printf '%s' "$at.${millis}123456Z" >"$D/container/startedAt"`;
	}
	const store = (filter: string): string =>
		`n=$(${jq} --argjson b "$req" '${filter}' "$D/dokploy/compose.json") && printf '%s\\n' "$n" >"$D/dokploy/compose.json"
${start}`;
	if (mount === undefined) return { match, run: store('.mounts += [{mountId: "m1"} + $b]') };
	return {
		match,
		run: `if ${jq} -e '.mountId == "m1"' <<<"$req" >/dev/null 2>&1; then
${store('.mounts |= map(.content = $b.content)')}
else
${UNEXPECTED_ROUTE}
fi`,
	};
}

/**
 * A request to Tailscale, flag by flag: the OAuth client goes as a form body and the key request as a JSON object
 * with the token in a curl config.
 */
function tailscaleApi(s: Stand): CurlRoute[] {
	const jq = sq(s.real('jq'));
	const oauthBody = `grant_type=client_credentials&client_id=testid&client_secret=${TAILSCALE.secret}`;
	const [oauth, keys] = tailscaleRoutes({ token: TAILSCALE.token, key: TAILSCALE.key, oauthBody });
	const shaped = (route: CurlRoute, path: string, test: string): CurlRoute => ({
		match: `POST ${TS_API}${path}`,
		run: `if ${test}; then
${route.run}
else
${UNEXPECTED_ROUTE}
fi`,
	});
	return [
		shaped(oauth, '/api/v2/oauth/token', `[ "$ALL" = "-sS -m 20 --fail-with-body -d @- $url" ]`),
		shaped(
			keys,
			'/api/v2/tailnet/-/keys',
			`[[ $ALL == "-sS -m 20 --fail-with-body -K "*" -H Content-Type: application/json -d @- $url" ]] && ${jq} -es 'length == 1 and (.[0] | type) == "object"' <<<"$req" >/dev/null 2>&1`,
		),
	];
}

/** The routes of the stand's Dokploy that answer `calls`, on the panel's own address. */
function dokployRoutes(dokploy: DokployFake, calls: DokployCall[]): CurlRoute[] {
	return calls.map(([method, endpoint, query = '']) => {
		const stands = `${method} */api/${endpoint}`;
		const route = dokploy.routes.find((r) => r.match.split('?')[0] === stands);
		if (!route) throw new Error(`the stand's Dokploy has no route ${stands}`);
		// A bare `?` in a bash pattern is any character.
		const match = `${method} ${DOKPLOY_URL}/api/${endpoint}${query.replace('?', '\\?')}`;
		return { match, run: route.run };
	});
}

/** Dokploy with the app of the rollout or without it, Wealthfolio behind its node, and Tailscale where needed. */
function fakeApis(s: Stand, options: RolloutOptions): { dokploy: DokployFake; curl: CurlFake } {
	const app = { name: 'wealthfolio', composeId: 'c1' };
	const missing = options.app === 'missing';
	const mounts =
		options.mount === undefined
			? []
			: [{ mountId: 'm1', type: 'file', filePath: 'config.yaml', content: options.mount }];
	// The node that the sidecar registers once it is deployed.
	const status = JSON.stringify({
		MagicDNSSuffix: 'tailnet.example',
		Peer: { 'nodekey:n1': NODE },
	});
	const dokploy = fakeDokploy(s, {
		projects: missing
			? []
			: [
					{
						name: 'wf-sync',
						projectId: 'p1',
						environments: [{ environmentId: 'e1', compose: [app] }],
					},
				],
		compose: missing
			? undefined
			: {
					...app,
					appName: 'wf-sync-test',
					composeFile: '',
					env: STORED_ENV,
					...options.stored,
					mounts,
					deployments: [],
				},
		onDeploy:
			options.node === false && !options.unregistered
				? `printf '%s' ${sq(status)} >"$D/tailscale/status.json"`
				: undefined,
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
	const dokployCalls = [
		...(options.deploy ? [] : [stopHere]),
		mountRoute(s, options),
		...dokployRoutes(dokploy, [
			...DOKPLOY_CALLS,
			...(missing ? MISSING_APP_CALLS : EXISTING_APP_CALLS),
		]),
	];
	const curl = fakeCurl(s, [
		authStatus,
		...(options.node === false ? tailscaleApi(s) : []),
		...dokployCalls.map((route) => strictly(s, route)),
	]);
	// The stand's `curl` answers `--version` before any route.
	narrow(s, 'curl', `[ "$1" != --version ] || exit 2`);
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
	// The slug of the app: the one it has, or the one the stand gives a new app.
	const slug = options.app === 'missing' ? 'wf-sync-q1w2e3' : 'wf-sync-test';
	const project = `label=com.docker.compose.project=${slug}`;
	const words = (list: (string | number | null)[]): string =>
		list.map((item) => sq(String(item))).join(' ');
	// The number of words of a call, where the pattern alone would let a `*` take several.
	const arity = (count: number): string => `[ $# = ${count} ] || exit 99`;
	// The word that a `*` stands for: not empty and without blanks.
	const word = (position: number, pattern: string): string =>
		`[[ \${${position}} =~ ^${pattern}$ ]] || exit 99`;
	const imageAt = (position: number): string =>
		word(position, 'ghcr\\.io/alxwlw/wf-sync:[^[:space:]]+');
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
		[`run --rm -i --network none ${image} env -c /dev/stdin`]: `${arity(9)}
${imageAt(6)}
${
	options.oldImage
		? `printf '%s\\n' ${sq(OLD_IMAGE_ANSWER)} >&2; exit 1`
		: `exec ${bun} ${sq(join(APP, 'src', 'cli.ts'))} env -c /dev/stdin`
}`,
		[`run --rm -i --entrypoint bun ${image} -e *Bun.password.hash*`]: `${arity(8)}
${imageAt(6)}
cat >/dev/null
printf '%s\\n' '$argon2id$fake'`,
		[`image inspect -f {{if .Config.Healthcheck}}yes{{end}} ${image}`]: `${arity(5)}
${imageAt(5)}
printf '%s\\n' ${options.noHealthcheck ? "''" : 'yes'}`,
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
${word(7, '[^[:space:]]+')}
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

/** `node_modules` of the copy: the one of the checkout, or one of its own for what `installed` asks. */
function installLibrary(modules: string, installed: string | null | undefined): void {
	if (installed === undefined) {
		symlinkSync(join(APP, 'node_modules'), modules);
		return;
	}
	const scope = join(modules, '@alxwlw');
	mkdirSync(scope, { recursive: true });
	if (installed === null) return;
	const copy = join(scope, 'dokploy');
	cpSync(realpathSync(join(APP, 'node_modules', '@alxwlw', 'dokploy', 'lib')), join(copy, 'lib'), {
		recursive: true,
	});
	writeFileSync(join(copy, 'package.json'), JSON.stringify({ version: installed }));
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
		installLibrary(join(app, 'node_modules'), options.installed);
		cpSync(join(APP, 'package.json'), join(app, 'package.json'));
		const composePath = join(deploy, 'docker-compose.dokploy.yml');
		if (options.compose) {
			writeFileSync(composePath, options.compose(readFileSync(composePath, 'utf8')));
		}
		const configPath = join(s.dir, 'config.yaml');
		writeFileSync(configPath, options.config);

		const fields = { ...FIELDS, ...options.fields };
		fakeItem(s, fields, options.node === false);
		fakeTailnet(s, options.node === false ? [] : [NODE]);
		const { dokploy, curl } = fakeApis(s, options);
		fakeSyncDocker(s, options, configPath, fields);
		s.passThrough('jq', 'date');
		s.stub('sleep', 'exit 0');
		const tmpDir = join(s.dir, 'tmp');
		mkdirSync(tmpDir);
		chmodSync(tmpDir, 0o755);

		// Nothing is inherited but PATH: the rollout reads its settings from the environment.
		const env: Record<string, string> = {
			TMPDIR: tmpDir,
			WF_SYNC_CONFIG_FILE: configPath,
			WF_OP_ITEM: OP_ITEM,
			DOKPLOY_URL,
		};
		const waitSetting = options.waitSetting ?? options.deploy?.waitMinutes?.toString();
		if (waitSetting !== undefined) env.WF_PASS_WAIT_MINUTES = waitSetting;
		if (options.node === false) env.TS_KEY_REF = TAILSCALE.ref;
		const wrapped = ['op', 'docker', 'curl', 'tailscale', 'jq', 'date', 'sleep'];
		const found = s.runText(`command -v ${wrapped.join(' ')}`, { env });
		const expected = wrapped.map((program) => join(s.bin, program)).join('\n');
		if (found.stdout.trim() !== expected) {
			throw new Error(`the fakes are not first on PATH: ${found.stdout}`);
		}

		const script = sq(join(deploy, 'dokploy-rollout.sh'));
		const run = s.runText(`exec bash ${script} ${mode} 2>&1`, { cwd: s.dir, env });
		const nothing =
			options.app === 'missing' ? { composeFile: '', env: '' } : ({} as Record<string, unknown>);
		const { composeFile, env: storedEnv } = dokploy.compose() ?? nothing;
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
			tmpDir,
		};
	};
}
