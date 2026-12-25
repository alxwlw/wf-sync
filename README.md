# wf-sync

A Bun service that syncs crypto exchanges (Binance, OKX, Kraken, WhiteBIT), EVM and Solana wallets and Monobank
into a self-hosted Wealthfolio, with plugins for any other source.

The repository holds two projects:

- [`apps/wf-sync`](apps/wf-sync/README.md): the service, its documentation and the deploy files;
- [`apps/vendor-spending`](apps/vendor-spending/README.md): a Wealthfolio addon that shows what each vendor of
  a spending category costs, month by month.

## Development

```bash
pnpm install
pnpm exec moon run :lint :format :typecheck :test
pnpm exec stack check
```

## License

[MIT](LICENSE)
