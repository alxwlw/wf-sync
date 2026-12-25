import { expect, test } from 'bun:test';

// Bun and the usual typecheck know `toSorted`; the oldest browser the addon is built for does not.
test('the addon compiles with the library of the browsers it is built for', () => {
	const app = `${import.meta.dir}/..`;
	const tsc = Bun.spawnSync([
		process.execPath,
		`${app}/../../node_modules/typescript/bin/tsc`,
		'--project',
		`${app}/tsconfig.browser.json`,
		'--listFiles',
		'--pretty',
		'false',
	]);
	const lines = `${tsc.stdout}${tsc.stderr}`.split('\n').filter(Boolean);
	// `--listFiles` prints absolute paths; every other line is the compiler's message.
	const messages = lines.filter((line) => !line.startsWith('/'));
	expect({ exitCode: tsc.exitCode, messages }).toEqual({ exitCode: 0, messages: [] });
	expect(lines.some((file) => file.endsWith('/vendor-spending/src/hints.ts'))).toBe(true);
});
