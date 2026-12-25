/** Packs the built addon into `dist/<name>-<version>.zip`, the file Wealthfolio installs. */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { zipSync, type Zippable } from 'fflate';

// The same code gives the same zip. fflate reads the date in local time, and ZIP has none before 1980.
const MTIME = new Date(1980, 0, 1);

export function archiveOf(root: string): Uint8Array {
	const built = readdirSync(join(root, 'dist'), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && !/\.(map|zip)$/.test(entry.name))
		.map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1));
	const paths = ['manifest.json', 'README.md', ...built.sort()].filter((path) =>
		existsSync(join(root, path)),
	);
	const files: Zippable = Object.fromEntries(
		paths.map((path) => [path, new Uint8Array(readFileSync(join(root, path)))]),
	);
	return zipSync(files, { mtime: MTIME });
}

if (import.meta.main) {
	const root = join(import.meta.dir, '..');
	const { id, version } = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as {
		id: string;
		version: string;
	};
	writeFileSync(join(root, 'dist', `${id}-${version}.zip`), archiveOf(root));
}
