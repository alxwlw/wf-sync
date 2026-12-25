import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

import { onlyOwnModules } from './scripts/only-own-modules.ts';

// The modules Wealthfolio gives an addon at runtime: none of them may be in the bundle.
const hostProvided = [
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
];

export default defineConfig({
	plugins: [react(), onlyOwnModules()],
	define: { 'process.env.NODE_ENV': JSON.stringify('production') },
	build: {
		target: ['chrome107', 'edge107', 'firefox104', 'safari16'],
		lib: { entry: 'src/addon.tsx', fileName: () => 'addon.js', formats: ['es'] },
		outDir: 'dist',
		sourcemap: false,
		rolldownOptions: { external: hostProvided },
	},
});
