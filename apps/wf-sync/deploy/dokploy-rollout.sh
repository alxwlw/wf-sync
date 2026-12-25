#!/usr/bin/env bash
# Deploys or updates Wealthfolio + wf-sync as a compose app of the Dokploy on this host. Safe to re-run.
# Usage: dokploy-rollout.sh --check | --apply, from any folder of a checkout where `pnpm install` has run.
#   --check  reads only: what --apply would create in Dokploy (project, app) and change there (config.yaml diff,
#            compose diff, env names new/changed/same/removed), whether the 1Password items are readable, and
#            whether the tailnet name is free. Writes nothing, deploys nothing.
#   --apply  creates a missing project and app, writes compose, env and config.yaml to Dokploy, deploys (containers
#            whose config changed are recreated), waits for Wealthfolio on its tailnet node,
#            https://$TS_NODE.<tailnet>.ts.net, the only way in (no port on the host), and for a finished sync pass.
# The procedure of Dokploy, 1Password and Tailscale comes from the bash library of the npm package @alxwlw/dokploy
# in ../node_modules (its header says how it works). Without the package, or with another version than
# ../package.json names, the script refuses before anything is asked; nothing is downloaded during a run. Its own
# are the names that wf-sync gets, config.yaml and the wait for the first pass.
# The pass is what `wf-sync status` in the wf-sync container says about it, asked every 5 seconds for up to
# WF_PASS_WAIT_MINUTES (default 30); no log is read for it. The container is restarted once first, when it runs
# since before config.yaml was written (it read the old one), or when its first pass broke off (it began before
# Wealthfolio was up, and the next is interval_minutes away). A restart by Docker during the wait stops it; those
# from before it don't count.
# A failed connector fails the rollout with the app deployed; on anything else that is not a clean pass the last
# 20 lines of the log follow. An image without a healthcheck is older than `status` and is refused.
# The env comes from 1Password (op-init.sh creates the item), config.yaml from WF_SYNC_CONFIG_FILE: it holds no
# secrets, only ${NAME} references to that env.
# The names that wf-sync gets are those references: the image lists them (`wf-sync env`), and each is read from
# the 1Password field of the same name and written into the compose in place of its `# @config-env` line. Both
# --check and --apply refuse, before Tailscale and Dokploy are asked anything, when the image cannot list them,
# when a ${NAME} without a default has no value, and when a reference names one of the rollout's own settings.
# TS_AUTHKEY is a single-use, pre-approved, tag:apps auth key that expires in an hour. It is minted through the
# Tailscale API with the OAuth client from 1Password (TS_KEY_REF), only while the tailnet has no $TS_NODE node
# or the stored value is not an auth key; otherwise the stored key is kept, so the sidecar isn't recreated. The
# OAuth secret itself never leaves this script: containerboot hands TS_AUTHKEY to `tailscale up --authkey=…`,
# whose argv any local user can read in /proc, and the env also lands in Dokploy's .env (0644) and in
# `docker inspect`. The sidecar needs the key only while its state volume holds no node (TS_AUTH_ONCE). Lost
# state with the old device still in the tailnet: delete the device in the admin console, then run --apply again.
# A new app beside such a node is refused.
set -euo pipefail

# The inputs of the library, which names each in its header.
# shellcheck disable=SC2034
{
	HERE=$(dirname "$(realpath "$0")")
	DK_ROOT=$HERE/../../..
	OP_ITEM=${WF_OP_ITEM:-op://env-devsrvr/wf-sync}
	DOKPLOY_KEY_REF=$OP_ITEM/DOKPLOY_API_KEY
	TS_KEY_REF=${TS_KEY_REF:-op://env-devsrvr/tailscale-apps/oauth-client-secret}
	TS_TAG=tag:apps
	# TS_HOSTNAME of the compose's tailscale service.
	TS_NODE=wealthfolio
	CONFIG_FILE=${WF_SYNC_CONFIG_FILE:-$HOME/.config/wf-sync/config.yaml}
	TIME_ZONE=${WF_TZ:-Europe/Kyiv}
	PROJECT=wf-sync
	APP=wealthfolio
	APP_BASE=wf-sync
	APP_DESCRIPTION='Wealthfolio and wf-sync'
	PROJECT_DESCRIPTION=$APP_DESCRIPTION
	SERVER=
	COMPOSE_FILE=$HERE/docker-compose.dokploy.yml
	RENDER=
}

INSTALL='run pnpm install --frozen-lockfile in the root of the checkout'
PACKAGE=$HERE/../node_modules/@alxwlw/dokploy
if [ ! -f "$PACKAGE/lib/dokploy.sh" ]; then
	echo "rollout: @alxwlw/dokploy is not installed: $INSTALL" >&2
	exit 1
fi
# shellcheck source-path=SCRIPTDIR source=../node_modules/@alxwlw/dokploy/lib/dokploy.sh
. "$PACKAGE/lib/dokploy.sh"
# The compose has no `name:`: the slug is the panel's own and has no place in a public repository.
dk_name_warning() { :; }

dk_mode "${1:-}"

PASS_WAIT_MINUTES=${WF_PASS_WAIT_MINUTES:-30}
# A leading zero is refused too: bash arithmetic would read it as octal.
[[ $PASS_WAIT_MINUTES =~ ^[1-9][0-9]*$ ]] || die "WF_PASS_WAIT_MINUTES must be a whole number of minutes, not '$PASS_WAIT_MINUTES'"

# `git pull` alone leaves the old library in node_modules, and a fix of it would not arrive.
installed=$(jq -r .version "$PACKAGE/package.json")
named=$(jq -r '.devDependencies["@alxwlw/dokploy"]' "$HERE/../package.json")
[ "$installed" = "$named" ] || die "@alxwlw/dokploy $installed is installed, package.json names $named: $INSTALL"

dk_begin
[ -f "$CONFIG_FILE" ] || die "no config at $CONFIG_FILE"

required_field() {
	local value
	value=$(op read "$OP_ITEM/$1" 2>/dev/null) && [ -n "$value" ] || die "cannot read $OP_ITEM/$1 (op signed in? vault readable here? op-init.sh run?)"
	printf '%s' "$value"
}

echo '1Password: reading fields, nothing is printed'
wf_password=$(required_field WF_PASSWORD)
wf_secret_key=$(required_field WF_SECRET_KEY)

# The variables that config.yaml refers to, one "<NAME> required|optional" per line. They are read into an array
# before the loop: `op` may read the stdin of a loop that is fed through it.
sync_image=$(awk '/ghcr.io\/alxwlw\/wf-sync/ { print $2; exit }' "$COMPOSE_FILE")
listing=$(docker run --rm -i --network none "$sync_image" env -c /dev/stdin <"$CONFIG_FILE") ||
	die "cannot list the names of $CONFIG_FILE: the config is refused (see above), or the image is older than the env command"
refs=()
[ -z "$listing" ] || mapfile -t refs <<<"$listing"
# The healthcheck came with the `status` command, which --apply asks about the first pass.
[ "$(docker image inspect -f '{{if .Config.Healthcheck}}yes{{end}}' "$sync_image")" = yes ] ||
	die "$sync_image has no healthcheck: it is older than the status command"

sync_names=()
declare -A sync_values=()
missing=()
for ref in "${refs[@]}"; do
	name=${ref% *}
	case $name in
	# The compose sets it itself.
	TZ) continue ;;
	WF_SECRET_KEY | WF_AUTH_PASSWORD_HASH | WF_CORS_ALLOW_ORIGINS | TS_AUTHKEY | DOKPLOY_API_KEY)
		die "config.yaml refers to $name, which is the rollout's own: the sync has no use for it"
		;;
	esac
	why=""
	if [ "$name" = WF_PASSWORD ]; then
		value=$wf_password
	elif value=$(op read "$OP_ITEM/$name" 2>/dev/null); then
		[ -n "$value" ] || why=empty
	else
		why='not readable'
	fi
	if [ -z "$why" ]; then
		sync_names+=("$name")
		sync_values[$name]=$value
	elif [ "${ref##* }" = required ]; then
		missing+=("$name ($why)")
	else
		echo "  $name: no value, the default of config.yaml applies"
	fi
done
unset value
if [ ${#missing[@]} -gt 0 ]; then
	list=$(printf ', %s' "${missing[@]}")
	die "config.yaml refers to variables without a value in $OP_ITEM: ${list:2}"
fi

# The compose that Dokploy gets: a `NAME: ${NAME:?}` line per name, indented as the marker is.
RENDERED=$(dk_tmp)
awk -v names="${sync_names[*]}" '
/^[[:space:]]*# @config-env$/ {
	markers++
	indent = $0
	sub(/#.*/, "", indent)
	n = split(names, list, " ")
	for (i = 1; i <= n; i++) print indent list[i] ": ${" list[i] ":?}"
	next
}
{ print }
END { exit markers != 1 }
' "$COMPOSE_FILE" >"$RENDERED" || die "$COMPOSE_FILE needs exactly one '# @config-env' line"

ENV_NAMES=(WF_PASSWORD WF_SECRET_KEY WF_AUTH_PASSWORD_HASH WF_CORS_ALLOW_ORIGINS TZ "${sync_names[@]}" TS_AUTHKEY)
dk_login
ts_find_node
dk_find_app
ts_refuse_taken_node
# Read before dk_ensure_app, which drops $current.
mount_id=$(jq -r '[(.mounts // [])[] | select(.type == "file" and .filePath == "config.yaml") | .mountId] | first // empty' <<<"$current")

dk_env_begin
# A new salt on every run, so WF_AUTH_PASSWORD_HASH is `changed` every time and a rollout also recreates the
# wealthfolio container: seconds, and the sessions survive.
password_hash=$(printf '%s' "$wf_password" | docker run --rm -i --entrypoint bun "$sync_image" \
	-e 'console.log(await Bun.password.hash(await Bun.stdin.text(), { algorithm: "argon2id" }))' 2>/dev/null)
[[ $password_hash == \$argon2id\$* ]] || die 'hashing the password failed'
add_env WF_PASSWORD "$wf_password"
add_env WF_SECRET_KEY "$wf_secret_key"
add_env WF_AUTH_PASSWORD_HASH "$password_hash"
add_env WF_CORS_ALLOW_ORIGINS "$origin"
add_env TZ "$TIME_ZONE"
for name in "${sync_names[@]}"; do
	# WF_PASSWORD has its line already.
	[ "$name" = WF_PASSWORD ] || add_env "$name" "${sync_values[$name]}"
done
unset wf_password wf_secret_key password_hash sync_values
ts_key_plan
dk_env_removed

if [ "$MODE" = check ]; then
	dk_check_create
	echo 'config.yaml: stored in Dokploy (-) vs the config file (+)'
	diff -u --label dokploy --label "$CONFIG_FILE" \
		<(jq -j '[(.mounts // [])[] | select(.type == "file" and .filePath == "config.yaml") | .content] | first // ""' <<<"$current") "$CONFIG_FILE" || true
	echo
	dk_check_done 'deploys (compose recreates the containers whose config changed, wealthfolio always: its password hash has a new salt) and waits for a clean sync pass'
fi

ts_key_mint
dk_ensure_app
dk_write
echo 'Dokploy: writing config.yaml'
# --rawfile, not -R: jq -R splits a multibyte character of a line longer than 4096 bytes at the edge of its buffer.
if [ -z "$mount_id" ]; then
	jq -n --arg id "$compose_id" --rawfile content "$CONFIG_FILE" '{type: "file", filePath: "config.yaml", mountPath: "/app/config.yaml", content: $content, serviceId: $id, serviceType: "compose"}' |
		post mounts.create >/dev/null
else
	jq -n --arg id "$mount_id" --rawfile content "$CONFIG_FILE" '{mountId: $id, content: $content}' | post mounts.update >/dev/null
fi
# A container that started no later than this second may have read the old config.yaml.
config_written=$(date +%s)
dk_deploy

# The first start registers the node and fetches its certificate before serve answers.
echo "Wealthfolio: waiting for $origin/api/v1/auth/status"
ui_up=""
for _ in $(seq 1 100); do
	curl -fsS -m 5 -o /dev/null "$origin/api/v1/auth/status" && {
		ui_up=1
		break
	}
	sleep 3
done
[ -n "$ui_up" ] || die "no answer on $origin/api/v1/auth/status after 5 minutes; see the logs of the wealthfolio and tailscale containers of $slug"
node=$(tailscale status --json | jq -r --arg n "$TS_NODE.$suffix." '[.Peer[]? | select(.DNSName == $n)] | first // empty | "\(.ID) tags=\(.Tags // [] | join(","))"')
echo "  node $TS_NODE.$suffix: ${node:-not in tailscale status}"

sync_container=$(docker ps -qf "label=com.docker.compose.project=$slug" -f 'label=com.docker.compose.service=wf-sync')
[ -n "$sync_container" ] || die 'the wf-sync container is not running'

# One field of the container, named by the format $1.
inspect_sync() {
	docker inspect -f "$1" "$sync_container" ||
		die "cannot inspect the wf-sync container (${sync_container//$'\n'/ }): gone, replaced, or more than one"
}

# Sets `started`, when the container started as docker writes it, and `restarts_before`, how often Docker had
# restarted it by then: that count covers the container's whole life, and only `docker restart` clears it.
read_start() {
	started=$(inspect_sync '{{.State.StartedAt}}')
	restarts_before=$(inspect_sync '{{.RestartCount}}')
}

# Sets `code` and `report`: what `status` says about a pass that began since $started. Don't run `check`
# next to the daemon instead: the two share the sources' rate limits and it fails on 429.
pass_status() {
	code=0
	report=$(docker exec "$sync_container" bun src/cli.ts status --since "$started" 2>&1) || code=$?
}

# Prints what `status` said and the end of the log, as it is, and stops.
pass_failed() {
	echo "$report"
	docker logs --tail 20 "$sync_container" 2>&1 || true
	die "$1"
}

# config.yaml is a single-file bind mount and is read once at startup, and a deploy that leaves the service
# unchanged doesn't recreate the container: only a restart applies it. It also starts a pass at once.
read_start
started_seconds=$(date -d "$started" +%s)
restart=""
if [ "$started_seconds" -le "$config_written" ]; then
	restart='it runs since before config.yaml was written'
else
	pass_status
	[ "$code" != 1 ] || restart='status exit code 1'
fi
if [ -n "$restart" ]; then
	echo "wf-sync: restarting the container: $restart"
	docker restart "$sync_container" >/dev/null
	read_start
	code=3
	report='No answer from status since the restart'
fi

# A first Monobank import takes long, hence the long wait.
echo "wf-sync: waiting for the first pass, up to $PASS_WAIT_MINUTES minute(s)"
for _ in $(seq 1 $((PASS_WAIT_MINUTES * 60 / 5))); do
	[ "$code" = 3 ] || break
	sleep 5
	restarts=$(inspect_sync '{{.RestartCount}}')
	[ "$restarts" -le "$restarts_before" ] ||
		pass_failed "the wf-sync container restarted $((restarts - restarts_before)) time(s): the daemon does not stay up"
	pass_status
done
case $code in
0) echo "$report" ;;
2)
	echo "$report"
	die 'a connector failed (see above); the app is deployed'
	;;
3) pass_failed "no finished pass after $PASS_WAIT_MINUTES minute(s)" ;;
*) pass_failed "the first pass did not go through (status exit code $code)" ;;
esac

echo
echo "Wealthfolio: $origin  (password: $OP_ITEM/WF_PASSWORD)"
echo "Node: $TS_NODE.$suffix ${node:+($node)}"
echo "App: $slug, volumes: ${slug}_wealthfolio-data, ${slug}_wf-sync-data, ${slug}_tailscale"
