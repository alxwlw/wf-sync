/** The entry of the addon: the host calls the default export when the addon is enabled. */

import './page.css';

import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AddonContext, AddonEnableFunction } from '@wealthfolio/addon-sdk';

import { Page } from './page.tsx';

// The host mounts the route component itself and gives it no context, so it is kept here.
let addonCtx: AddonContext | undefined;

function AddonRoute() {
	if (!addonCtx) return null;
	return (
		<QueryClientProvider client={addonCtx.api.query.getClient() as QueryClient}>
			<Page api={addonCtx.api} />
		</QueryClientProvider>
	);
}

const enable: AddonEnableFunction = (ctx) => {
	addonCtx = ctx;
	// The route `id` is the one of `contributes.routes` in manifest.json.
	ctx.router.add({
		id: 'vendor-spending',
		path: '/addons/vendor-spending',
		component: AddonRoute,
	});
	ctx.onDisable(() => {
		addonCtx = undefined;
	});
};

export default enable;
