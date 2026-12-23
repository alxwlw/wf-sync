import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { envReferences, loadConfig } from '../src/config.ts';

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
