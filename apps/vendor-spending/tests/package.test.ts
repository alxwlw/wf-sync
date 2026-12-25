/** The built addon, as Wealthfolio installs it: `moon run vendor-spending:test` builds `dist/` first. */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { AddonContext } from '@wealthfolio/addon-sdk';
import { strFromU8, unzipSync } from 'fflate';

import { archiveOf } from '../scripts/pack.ts';
import enable from '../src/addon.tsx';

const root = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const manifest = JSON.parse(read('manifest.json')) as {
	version: string;
	main: string;
	contributes: { routes: { id: string }[] };
	permissions: { category: string; functions: string[]; purpose: string }[];
};
const packageVersion = (JSON.parse(read('package.json')) as { version: string }).version;

// What Wealthfolio gives an addon at runtime.
const HOST_MODULE =
	/^(@tanstack\/react-query|@wealthfolio\/addon-sdk(\/.+)?|@wealthfolio\/ui(\/chart)?|date-fns|lucide-react|react|react\/jsx-runtime|react\/jsx-dev-runtime|react-dom|react-dom\/client|recharts)$/;

describe('the built addon', () => {
	test('the bundle imports only what the host provides', () => {
		const imports = new Bun.Transpiler({ loader: 'js' })
			.scanImports(read('dist/addon.js'))
			.map((found) => found.path);
		// A bundled React would leave nothing to check.
		expect(imports).toContain('react');
		expect(imports).toContain('@tanstack/react-query');
		expect(imports.filter((path) => !HOST_MODULE.test(path))).toEqual([]);
	});

	test('the archive holds the manifest and its main file, and no source maps', () => {
		const files = unzipSync(
			new Uint8Array(readFileSync(join(root, `dist/vendor-spending-${manifest.version}.zip`))),
		);
		expect(strFromU8(files['manifest.json']!)).toBe(read('manifest.json'));
		expect(strFromU8(files[manifest.main]!)).toBe(read(manifest.main));
		expect(Object.keys(files).filter((path) => /\.(map|zip)$/.test(path))).toEqual([]);
	});

	test('the manifest and the package have one version', () => {
		expect(manifest.version).toBe(packageVersion);
	});

	test('the addon asks only to read', () => {
		expect(manifest.permissions.map((p) => [p.category, p.functions])).toEqual([
			['spending', ['isEnabled', 'getCategories']],
			['activities', ['searchCashActivities']],
		]);
	});

	test('the route the addon adds is the one the manifest names', () => {
		const added: { id: string; path: string }[] = [];
		void enable({
			router: { add: (route: { id: string; path: string }) => added.push(route) },
			onDisable: () => {},
		} as unknown as AddonContext);
		expect(added.map(({ id, path }) => ({ id, path }))).toEqual([
			{ id: 'vendor-spending', path: '/addons/vendor-spending' },
		]);
		expect(manifest.contributes.routes.map((route) => route.id)).toEqual(['vendor-spending']);
	});
});

describe('the archive', () => {
	const temp = mkdtempSync(join(tmpdir(), 'vendor-spending-'));
	afterAll(() => rmSync(temp, { recursive: true, force: true }));
	for (const [path, text] of [
		['manifest.json', '{"version":"1.0.0"}'],
		['README.md', 'readme'],
		['notes.md', 'not packed'],
		['dist/addon.js', 'export default 1;'],
		['dist/addon.js.map', '{}'],
		['dist/vendor-spending-0.9.0.zip', 'old'],
		['dist/assets/page.css', '.vs-page {}'],
	] as const) {
		mkdirSync(dirname(join(temp, path)), { recursive: true });
		writeFileSync(join(temp, path), text);
	}

	test('holds the manifest, the README and the build, without source maps and archives', () => {
		const files = unzipSync(archiveOf(temp));
		expect(Object.entries(files).map(([path, content]) => [path, strFromU8(content)])).toEqual([
			['manifest.json', '{"version":"1.0.0"}'],
			['README.md', 'readme'],
			['dist/addon.js', 'export default 1;'],
			['dist/assets/page.css', '.vs-page {}'],
		]);
	});

	test('needs no README', () => {
		rmSync(join(temp, 'README.md'));
		expect(Object.keys(unzipSync(archiveOf(temp)))).not.toContain('README.md');
		writeFileSync(join(temp, 'README.md'), 'readme');
	});

	test('the script writes the zip of its own project, from any directory', () => {
		const zip = join(root, `dist/vendor-spending-${manifest.version}.zip`);
		const built = readFileSync(zip);
		rmSync(zip);
		try {
			const run = Bun.spawnSync([process.execPath, join(root, 'scripts/pack.ts')], { cwd: temp });
			expect(run.exitCode).toBe(0);
			expect([...readFileSync(zip)]).toEqual([...archiveOf(root)]);
		} finally {
			writeFileSync(zip, built);
		}
	});

	test('is the same for the same code, whatever the clock says', () => {
		const first = archiveOf(temp);
		// The first local file header: the DOS time and date are 1980-01-01 00:00.
		expect([...first.slice(10, 14)]).toEqual([0, 0, 0x21, 0]);
		expect(archiveOf(temp)).toEqual(first);
	});
});
