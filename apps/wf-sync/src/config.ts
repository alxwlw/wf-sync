/** YAML config with ${ENV_VAR} / ${ENV_VAR:-default} substitution so secrets can live in .env. */

import { dirname, isAbsolute, resolve } from 'node:path';

import { parse } from 'yaml';

import { arr, bool, num, obj, str } from './json.ts';

export class ConfigError extends Error {}

export interface ConnectorConfig {
	id: string;
	type: string;
	name?: string;
	enabled: boolean;
	options: Record<string, unknown>;
}

export interface PricingConfig {
	/** Symbols that are always priced by wf-sync (MANUAL quotes), never by Yahoo. */
	manualSymbols: string[];
	/** Public exchanges whose tickers are used as a price fallback. */
	exchanges: string[];
}

export interface Config {
	wealthfolioUrl: string;
	wealthfolioPassword?: string;
	baseCurrency: string;
	intervalMinutes: number;
	stateFile: string;
	minValueUsd: number;
	stablecoinsAsCash: boolean;
	pluginsDir?: string;
	pricing: PricingConfig;
	connectors: ConnectorConfig[];
}

const ENV_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g;

/** `value` with every string in it passed through `fn`; keys stay as they are. */
function mapStrings(value: unknown, fn: (text: string) => string): unknown {
	if (typeof value === 'string') return fn(value);
	if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
	}
	return value;
}

export function expandEnv(
	value: unknown,
	env: Record<string, string | undefined> = process.env,
): unknown {
	return mapStrings(value, (text) =>
		text.replace(ENV_RE, (_m, name: string, def?: string) => {
			// An environment is an object: `${constructor}` must not reach what every object has.
			const v = Object.hasOwn(env, name) ? env[name] : undefined;
			if (v !== undefined) return v;
			if (def !== undefined) return def;
			throw new ConfigError(`Environment variable ${name} is not set`);
		}),
	);
}

/** A `${NAME}` that the config refers to. */
export interface EnvReference {
	name: string;
	/** False when every mention brings its own value: `${NAME:-default}`. */
	required: boolean;
}

/** The variables a config needs, in the order of their first mention. Reads no environment. */
export function envReferences(text: string): EnvReference[] {
	const required = new Map<string, boolean>();
	mapStrings(parse(text), (value) => {
		for (const [, name, def] of value.matchAll(ENV_RE))
			required.set(name!, required.get(name!) === true || def === undefined);
		return value;
	});
	return [...required].map(([name, needed]) => ({ name, required: needed }));
}

const RESERVED = new Set(['id', 'type', 'name', 'enabled']);

export function parseConfig(text: string, baseDir: string, env = process.env): Config {
	return configFrom(expandEnv(parse(text), env), baseDir);
}

/**
 * The references of a config, after it passed the rules of `parseConfig` with every `${…}` standing for
 * itself. A yes-or-no setting that holds one is the exception: it is not judged here. The values aren't
 * needed. References are compared as written, so a repeated `id` that only shows after substitution is
 * not found, whether the values decide it or not (`${A}` and `${A:-x}`). One `NAME=value` per variable
 * instead would make the ids `${A:-x}` and `${A:-y}` one and refuse them.
 */
export function checkConfig(text: string): EnvReference[] {
	configFrom(parse(text), '.', true);
	return envReferences(text);
}

/**
 * A yes-or-no setting. `checkConfig` reads the config with its references in place, so it cannot
 * judge a value that holds a `${…}`. After substitution such a value is left over (a nested default,
 * a variable that holds `${X}`) and is neither a yes nor a no.
 */
function setting(value: unknown, where: string, fallback: boolean, unfilled: boolean): boolean {
	if (value === undefined || value === null || value === '') return fallback;
	// Not `ENV_RE.test`: with the `g` flag it starts where the call before it stopped.
	if (unfilled && typeof value === 'string' && value.search(ENV_RE) !== -1) return fallback;
	const answer = bool(value);
	if (answer === undefined) throw new ConfigError(`${where} must be true or false`);
	return answer;
}

/** The rules of a config, over its YAML. `unfilled`: the variables are not in place yet. */
function configFrom(value: unknown, baseDir: string, unfilled = false): Config {
	const raw = obj(value);
	const wf = obj(raw.wealthfolio);
	const url = (str(wf.url) ?? '').replace(/\/+$/, '');
	if (!url) throw new ConfigError('wealthfolio.url is required');

	const seen = new Set<string>();
	const connectors: ConnectorConfig[] = arr(raw.connectors).map((item, i) => {
		const c = obj(item);
		const type = str(c.type);
		if (!type) throw new ConfigError(`connectors[${i}]: 'type' is required`);
		const id = str(c.id) ?? type;
		if (seen.has(id)) throw new ConfigError(`Duplicate connector id: ${id}`);
		seen.add(id);
		return {
			id,
			type,
			name: str(c.name) || undefined,
			enabled: setting(c.enabled, `connectors[${i}].enabled`, true, unfilled),
			options: Object.fromEntries(Object.entries(c).filter(([k]) => !RESERVED.has(k))),
		};
	});

	const abs = (p: string) => (isAbsolute(p) ? p : resolve(baseDir, p));
	const pricing = obj(raw.pricing);
	const exchanges = arr(pricing.exchanges)
		.map(str)
		.filter((x): x is string => Boolean(x));
	const pluginsDir = str(raw.plugins_dir);

	return {
		wealthfolioUrl: url,
		wealthfolioPassword: str(wf.password) || undefined,
		baseCurrency: (str(raw.base_currency) ?? 'USD').toUpperCase(),
		intervalMinutes: num(raw.interval_minutes) ?? 60,
		stateFile: abs(str(raw.state_file) ?? 'state.json'),
		minValueUsd: num(raw.min_value_usd) ?? 1,
		stablecoinsAsCash: setting(raw.stablecoins_as_cash, 'stablecoins_as_cash', true, unfilled),
		pluginsDir: pluginsDir ? abs(pluginsDir) : undefined,
		pricing: {
			manualSymbols: arr(pricing.manual_symbols)
				.map(str)
				.filter((x): x is string => Boolean(x))
				.map((x) => x.toUpperCase()),
			exchanges: exchanges.length ? exchanges : ['binance', 'okx', 'kraken'],
		},
		connectors,
	};
}

/** The text of a config file, as it is on disk. */
export async function readConfig(path: string): Promise<string> {
	const file = Bun.file(path);
	if (!(await file.exists())) throw new ConfigError(`Config file not found: ${path}`);
	return file.text();
}

export async function loadConfig(
	path: string,
	env: Record<string, string | undefined>,
): Promise<Config> {
	return parseConfig(await readConfig(path), dirname(resolve(path)), env);
}
