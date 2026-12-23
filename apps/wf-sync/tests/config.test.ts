import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import {
	checkConfig,
	ConfigError,
	envReferences,
	expandEnv,
	loadConfig,
	parseConfig,
} from '../src/config.ts';

const EXAMPLE_CONFIG = join(import.meta.dir, '..', 'config.example.yaml');
const EXAMPLE_ENV = join(import.meta.dir, '..', '.env.example');
const EXAMPLE_COMPOSE = join(import.meta.dir, '..', 'docker-compose.yml');

/** The variables `.env.example` sets: lines that start with `NAME=`. */
function exampleNames(): string[] {
	return [...readFileSync(EXAMPLE_ENV, 'utf8').matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=/gm)].map(
		(m) => m[1]!,
	);
}

describe('the example files', () => {
	test('config.example.yaml loads with the variables of .env.example', async () => {
		const env = Object.fromEntries(exampleNames().map((name) => [name, 'x']));
		const config = await loadConfig(EXAMPLE_CONFIG, env);
		expect(config.connectors.map((c) => c.id)).toContain('bybit');
	});

	test('.env.example holds what config.example.yaml and docker-compose.yml refer to, and nothing else', () => {
		const names = [EXAMPLE_CONFIG, EXAMPLE_COMPOSE].flatMap((path) =>
			envReferences(readFileSync(path, 'utf8')).map((r) => r.name),
		);
		expect(exampleNames().toSorted()).toEqual([...new Set(names)].toSorted());
	});
});

describe('envReferences', () => {
	test('each name once, in the order of its first mention', () => {
		expect(envReferences("a: ['${B}', '${A}']\nc: '${B}'")).toEqual([
			{ name: 'B', required: true },
			{ name: 'A', required: true },
		]);
	});

	test('two names in one string', () => {
		expect(envReferences("a: '${A}/${B}'")).toEqual([
			{ name: 'A', required: true },
			{ name: 'B', required: true },
		]);
	});

	test('a name is optional only when every mention has a default', () => {
		// A has its default first, C has it last: the order of the mentions does not matter.
		const text = "a: '${A:-1}'\nb: '${A}'\nc: '${B:-}'\nd: '${C}'\ne: '${C:-2}'";
		expect(envReferences(text)).toEqual([
			{ name: 'A', required: true },
			{ name: 'B', required: false },
			{ name: 'C', required: true },
		]);
	});

	test('comments and keys are not references', () => {
		expect(envReferences("# ${X}\n'${K}': 1")).toEqual([]);
	});

	test('a switched-off connector counts', () => {
		expect(envReferences("connectors: [{ type: ccxt, enabled: false, api_key: '${A}' }]")).toEqual([
			{ name: 'A', required: true },
		]);
	});

	test('an empty config has none', () => {
		expect(envReferences('')).toEqual([]);
	});

	test('loadConfig refuses a config without any one of the required names', async () => {
		const references = envReferences(readFileSync(EXAMPLE_CONFIG, 'utf8'));
		const required = references.filter((r) => r.required).map((r) => r.name);
		expect(required).toHaveLength(14);
		for (const missing of required) {
			const env = Object.fromEntries(
				references.filter((r) => r.name !== missing).map((r) => [r.name, 'x']),
			);
			await expect(loadConfig(EXAMPLE_CONFIG, env)).rejects.toThrow(
				`Environment variable ${missing} is not set`,
			);
		}
	});
});

describe('checkConfig', () => {
	const URL = "wealthfolio: { url: 'http://w.invalid' }";

	test('a config without a url', () => {
		expect(() => checkConfig('connectors: []')).toThrow('wealthfolio.url is required');
	});

	test('a connector without a type', () => {
		expect(() => checkConfig(`${URL}\nconnectors: [{ id: a }]`)).toThrow(
			"connectors[0]: 'type' is required",
		);
	});

	test('two connectors of one id', () => {
		const text = `${URL}\nconnectors: [{ id: a, type: manual }, { id: a, type: manual }]`;
		expect(() => checkConfig(text)).toThrow('Duplicate connector id: a');
	});

	test('a url from a variable', () => {
		expect(checkConfig("wealthfolio: { url: '${WF_URL}' }")).toEqual([
			{ name: 'WF_URL', required: true },
		]);
	});

	test('a url from a variable with an empty default', () => {
		expect(checkConfig("wealthfolio: { url: '${WF_URL:-}' }")).toEqual([
			{ name: 'WF_URL', required: false },
		]);
	});

	test('ids from different variables', () => {
		const text = `${URL}\nconnectors: [{ id: '\${A}', type: manual }, { id: '\${B}', type: manual }]`;
		expect(checkConfig(text)).toEqual([
			{ name: 'A', required: true },
			{ name: 'B', required: true },
		]);
	});

	test('ids from one variable with different defaults', () => {
		const text = `${URL}\nconnectors: [{ id: '\${A:-x}', type: manual }, { id: '\${A:-y}', type: manual }]`;
		expect(checkConfig(text)).toEqual([{ name: 'A', required: false }]);
	});

	test('one id written two ways is not found', () => {
		const text = `${URL}\nconnectors: [{ id: '\${A}', type: manual }, { id: '\${A:-x}', type: manual }]`;
		expect(checkConfig(text)).toEqual([{ name: 'A', required: true }]);
	});

	test('an id equal to the name of a variable', () => {
		const text = `${URL}\nconnectors: [{ id: A, type: manual }, { id: '\${A}', type: manual }]`;
		expect(checkConfig(text)).toEqual([{ name: 'A', required: true }]);
	});

	test('a number from a variable', () => {
		expect(checkConfig(`${URL}\ninterval_minutes: '\${N}'`)).toEqual([
			{ name: 'N', required: true },
		]);
	});

	test('config.example.yaml passes', () => {
		const text = readFileSync(EXAMPLE_CONFIG, 'utf8');
		expect(checkConfig(text)).toEqual(envReferences(text));
	});
});

describe('config', () => {
	test('env expansion with defaults', () => {
		expect(expandEnv({ a: '${X}', b: ['${Y:-dflt}'] }, { X: '1' })).toEqual({
			a: '1',
			b: ['dflt'],
		});
		expect(() => expandEnv('${MISSING}', {})).toThrow(ConfigError);
	});

	test('parse', () => {
		const cfg = parseConfig(
			`
wealthfolio: { url: "http://wf:8088/", password: "\${PW}" }
min_value_usd: 5
pricing: { manual_symbols: [wbt] }
connectors:
  - { type: binance, api_key: k, secret: s }
  - { id: mono, type: monobank, token: t, enabled: false }
`,
			'/app',
			{ PW: 'secret' },
		);
		expect(cfg.wealthfolioUrl).toBe('http://wf:8088');
		expect(cfg.wealthfolioPassword).toBe('secret');
		expect(cfg.stateFile).toBe('/app/state.json');
		expect(cfg.pricing.manualSymbols).toEqual(['WBT']);
		expect(cfg.connectors[0]).toMatchObject({
			id: 'binance',
			type: 'binance',
			options: { api_key: 'k' },
		});
		expect(cfg.connectors[1]!.enabled).toBe(false);
	});

	test('duplicate ids rejected', () => {
		expect(() =>
			parseConfig(`wealthfolio: {url: x}\nconnectors: [{type: okx}, {type: okx}]`, '/', {}),
		).toThrow(/Duplicate/);
	});
});
