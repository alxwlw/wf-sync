/**
 * Fails the build when a package got into the bundle. The addon ships its own source and that of
 * wf-sync; a host module that `external` misses would otherwise be a second copy of it.
 */

import type { Plugin } from 'vite';

export function onlyOwnModules(): Plugin {
	return {
		name: 'only-own-modules',
		generateBundle(_options, bundle) {
			const foreign = Object.values(bundle)
				.flatMap((output) => (output.type === 'chunk' ? output.moduleIds : []))
				.filter((id) => id.includes('/node_modules/'));
			if (foreign.length > 0) {
				this.error(`packages in the bundle, not in \`external\`:\n${foreign.join('\n')}`);
			}
		},
	};
}
