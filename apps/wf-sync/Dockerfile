# wf-sync — exchanges, wallets and Monobank → Wealthfolio.
# Build context: apps/wf-sync. Unlike the other tools it has runtime dependencies (ccxt, yaml),
# pinned exactly in package.json; the dev-only catalog entries are dropped before install.
FROM oven/bun:1.5.0-alpine

WORKDIR /app
COPY package.json ./
RUN bun -e 'const p = await Bun.file("package.json").json(); delete p.devDependencies; await Bun.write("package.json", JSON.stringify(p));' \
	&& bun install --production --ignore-scripts \
	&& rm -rf /root/.bun/install/cache
COPY tsconfig.json ./
COPY src ./src
COPY plugins ./plugins
# state.json lives here; a new named volume copies this directory's owner from the image.
RUN mkdir -p /app/data && chown bun:bun /app/data

USER bun
# Same layout as a checkout: config.yaml next to plugins/ and data/, so relative paths
# in the config work in both places.
ENV WF_SYNC_CONFIG=/app/config.yaml
# Only 0, 2 and 3 are healthy: 2 is a failed connector, which `status` names, and 3 means the first pass is still running.
HEALTHCHECK --interval=5m --timeout=30s --start-period=1m --start-interval=10s --retries=2 \
	CMD bun src/cli.ts status; case $? in 0 | 2 | 3) exit 0 ;; *) exit 1 ;; esac
ENTRYPOINT ["bun", "src/cli.ts"]
CMD ["daemon"]
