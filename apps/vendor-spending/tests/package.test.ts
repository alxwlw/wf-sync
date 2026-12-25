/** The built addon, as Wealthfolio installs it: `moon run vendor-spending:test` builds `dist/` first. */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { AddonContext } from '@wealthfolio/addon-sdk';
import { strFromU8, unzipSync } from 'fflate';

import { onlyOwnModules } from '../scripts/only-own-modules.ts';
import { archiveOf } from '../scripts/pack.ts';
import enable from '../src/addon.tsx';
import viteConfig from '../vite.config.ts';

const root = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const manifest = JSON.parse(read('manifest.json')) as {
	version: string;
	sdkVersion: string;
	main: string;
	contributes: { routes: { id: string }[] };
	permissions: { category: string; functions: string[]; purpose: string }[];
};
const { version: packageVersion, devDependencies } = JSON.parse(read('package.json')) as {
	version: string;
	devDependencies: Record<string, string>;
};

// What Wealthfolio 3.14.1 ships, from its pnpm-lock.yaml at v3.14.1. When Wealthfolio is upgraded,
// take the new versions from the lockfile of its tag and change them by hand here, in package.json
// and in `sdkVersion` of the manifest; Renovate leaves them alone (renovate.json5).
const HOST_VERSIONS = {
	'@tanstack/react-query': '5.106.1',
	'@wealthfolio/addon-sdk': '3.14.1',
	'@wealthfolio/ui': '3.14.1',
	react: '19.3.1',
	'react-dom': '19.3.1',
};

// What Wealthfolio 3.14.1 gives an addon at runtime.
const HOST_MODULES = new Set([
	'@tanstack/react-query',
	'@wealthfolio/addon-sdk',
	'@wealthfolio/addon-sdk/goal-progress',
	'@wealthfolio/addon-sdk/host-api',
	'@wealthfolio/addon-sdk/host-dependencies',
	'@wealthfolio/addon-sdk/manifest',
	'@wealthfolio/addon-sdk/permissions',
	'@wealthfolio/addon-sdk/query-keys',
	'@wealthfolio/addon-sdk/types',
	'@wealthfolio/addon-sdk/utils',
	'@wealthfolio/ui',
	'@wealthfolio/ui/chart',
	'date-fns',
	'lucide-react',
	'react',
	'react-dom',
	'react-dom/client',
	'react/jsx-dev-runtime',
	'react/jsx-runtime',
	'recharts',
]);

describe('the built addon', () => {
	test('the bundle imports only what the host provides', () => {
		const imports = new Bun.Transpiler({ loader: 'js' })
			.scanImports(read('dist/addon.js'))
			.map((found) => found.path);
		// A bundled React would leave nothing to check.
		expect(imports).toContain('react');
		expect(imports).toContain('@tanstack/react-query');
		expect(imports.filter((path) => !HOST_MODULES.has(path))).toEqual([]);
	});

	test('the archive holds the manifest and its main file, and no source maps', () => {
		const files = unzipSync(
			new Uint8Array(readFileSync(join(root, `dist/vendor-spending-${manifest.version}.zip`))),
		);
		expect(strFromU8(files['manifest.json']!)).toBe(read('manifest.json'));
		expect(strFromU8(files[manifest.main]!)).toBe(read(manifest.main));
		expect(Object.keys(files).filter((path) => /\.(map|zip)$/.test(path))).toEqual([]);
	});

	// Wealthfolio installs every stylesheet of the archive; without it the page has no look of its own.
	test('the archive holds the stylesheet of the page', () => {
		const files = unzipSync(
			new Uint8Array(readFileSync(join(root, `dist/vendor-spending-${manifest.version}.zip`))),
		);
		const sheets = Object.entries(files).filter(([path]) => /^dist\/.+\.css$/.test(path));
		expect(sheets.map(([, content]) => strFromU8(content).includes('.vs-table'))).toEqual([true]);
	});

	test('the build runs the guard of its bundle', () => {
		const plugins = (viteConfig.plugins ?? []).flat() as { name?: string }[];
		expect(plugins.map((plugin) => plugin.name)).toContain('only-own-modules');
	});

	test('the manifest and the package have one version', () => {
		expect(manifest.version).toBe(packageVersion);
	});

	test('the modules of the host have the versions Wealthfolio ships', () => {
		const declared = Object.keys(HOST_VERSIONS).map((name) => [name, devDependencies[name]]);
		expect(Object.fromEntries(declared)).toEqual(HOST_VERSIONS);
	});

	test('the manifest names the version of the SDK and the UI kit', () => {
		expect([devDependencies['@wealthfolio/addon-sdk'], devDependencies['@wealthfolio/ui']]).toEqual(
			[manifest.sdkVersion, manifest.sdkVersion],
		);
	});

	test('the types of React are not ahead of the React of the host', () => {
		const line = (version: string) => version.split('.').slice(0, 2).join('.');
		expect([
			line(devDependencies['@types/react']!),
			line(devDependencies['@types/react-dom']!),
		]).toEqual([line(HOST_VERSIONS.react), line(HOST_VERSIONS['react-dom'])]);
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

describe('the build guard', () => {
	const check = (...moduleIds: string[]) => {
		const hook = onlyOwnModules().generateBundle as (
			this: { error: (message: string) => never },
			options: unknown,
			bundle: unknown,
		) => void;
		hook.call(
			{
				error: (message) => {
					throw new Error(message);
				},
			},
			{},
			{ 'addon.js': { type: 'chunk', moduleIds }, 'page.css': { type: 'asset' } },
		);
	};
	const own = ['/repo/apps/vendor-spending/src/addon.tsx', '/repo/apps/wf-sync/src/spending.ts'];

	test('passes a bundle of the addon and wf-sync sources', () => {
		expect(() => check(...own)).not.toThrow();
	});

	test('names every package module in the bundle', () => {
		const react = '/repo/node_modules/.pnpm/react@19.3.1/node_modules/react/jsx-runtime.js';
		const dom = '/repo/node_modules/.pnpm/react-dom@19.3.1/node_modules/react-dom/client.js';
		// One module is enough.
		expect(() => check(own[0]!, react)).toThrow(react);
		expect(() => check(own[0]!, react, dom)).toThrow(
			`packages in the bundle, not in \`external\`:\n${react}\n${dom}`,
		);
	});
});

describe('the archive', () => {
	const temp = mkdtempSync(join(tmpdir(), 'vendor-spending-'));
	afterAll(() => rmSync(temp, { recursive: true, force: true }));
	for (const [path, text] of [
		['manifest.json', '{"id":"sample","version":"1.0.0"}'],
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
			['manifest.json', '{"id":"sample","version":"1.0.0"}'],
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
		// A copy of the script in the temporary project: the real dist/ is left alone.
		mkdirSync(join(temp, 'scripts'));
		copyFileSync(join(root, 'scripts/pack.ts'), join(temp, 'scripts/pack.ts'));
		symlinkSync(join(root, 'node_modules'), join(temp, 'node_modules'));
		const run = Bun.spawnSync([process.execPath, join(temp, 'scripts/pack.ts')], {
			cwd: join(temp, 'dist'),
		});
		expect(run.exitCode).toBe(0);
		expect([...readFileSync(join(temp, 'dist/sample-1.0.0.zip'))]).toEqual([...archiveOf(temp)]);
	});

	test('is the same for the same code, whatever the clock says', () => {
		const first = archiveOf(temp);
		// The first local file header: the DOS time and date are 1980-01-01 00:00.
		expect([...first.slice(10, 14)]).toEqual([0, 0, 0x21, 0]);
		expect(archiveOf(temp)).toEqual(first);
	});
});
