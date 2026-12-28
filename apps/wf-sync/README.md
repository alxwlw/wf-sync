# wf-sync

A [Bun](https://bun.sh) service that keeps a self-hosted [Wealthfolio](https://wealthfolio.app) up to date
with balances and transactions from crypto exchanges, on-chain wallets and Monobank, so net worth and
savings plans stay current without manual entry. It talks to Wealthfolio through its REST API (`/api/v1`).

| Source                                                                                       | Becomes in Wealthfolio                                                               |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Binance, OKX, Kraken, WhiteBIT (and any other [ccxt](https://github.com/ccxt/ccxt) exchange) | a **Holdings** account: a balance snapshot every run, Spot + Funding + Earn          |
| EVM and Solana wallets, through the [Zerion API](https://developers.zerion.io)               | a **Holdings** account per address: tokens on every chain, unverified ones if priced |
| TRON wallets, through the public TronGrid API                                                | a **Holdings** account per address: TRX, staked TRX, USDT and USDC                   |
| Bitcoin addresses, through the public mempool.space API                                      | a **Holdings** account per address                                                   |
| Monobank cards                                                                               | a **Transactions** cash account: each operation imported once, exact opening balance |
| Monobank jars ("банки")                                                                      | a savings account with a balance snapshot                                            |
| Cash and anything without an API                                                             | the `manual` connector: amounts from the config                                      |
| Anything else                                                                                | your own plugin, one `.ts` file                                                      |

Exchange keys are read-only. Wallets need only a public address; EVM and Solana also a free Zerion API key.

## Why a service and not a Wealthfolio addon

Wealthfolio addons run in a sandboxed iframe and only when their page is open, so they can't sync on a
schedule. wf-sync runs next to Wealthfolio (web/server mode) as its own process.

## Quick start (Docker Compose)

```bash
cp .env.example .env              # passwords, exchange keys, Monobank token
cp config.example.yaml config.yaml
# .env: WF_PASSWORD, its argon2id hash WF_AUTH_PASSWORD_HASH, WF_SECRET_KEY (commands are in the file)
# config.yaml: keep the connectors you use, fill in wallet addresses
docker compose run --rm wf-sync check     # Wealthfolio login + every connector
docker compose run --rm wf-sync dry-run   # what the sources report; nothing goes to Wealthfolio
docker compose up -d                      # Wealthfolio + a sync every interval_minutes
```

Follow the syncs with `docker compose logs -f wf-sync`. Ask how the last pass went with
`docker compose exec wf-sync bun src/cli.ts status`; the exit code says:

| Code | The last pass of the daemon                                                                          |
| ---- | ---------------------------------------------------------------------------------------------------- |
| 0    | finished without failures                                                                            |
| 2    | finished, and some connectors failed; each is named with its error                                   |
| 3    | none has finished yet (with `--since <time>`: none that began at that time or later)                 |
| 1    | anything else: it broke off, `interval_minutes` + 60 minutes went by without one, or `status` failed |

The container turns `unhealthy` when `status` keeps answering 1 (a failed connector, code 2, does not
count); Docker does not restart it for that, so look at `status` and the logs.

Wealthfolio is on http://localhost:8088. Already running one? Drop the `wealthfolio` service and point
`wealthfolio.url` in `config.yaml` at it. The desktop app has no HTTP API; the server build does.

A fresh Wealthfolio whose onboarding was skipped has no base currency, and then values nothing; wf-sync
sets it to `base_currency` from the config (USD by default). Change it in Wealthfolio settings at any time.

## On Dokploy

[`deploy/`](deploy) runs the same two services as a Dokploy compose app, for a host with Docker, Tailscale
and read access to 1Password. The UI stays off the internet and off the host: a `tailscale` sidecar in the
compose is a tailnet node of its own, `https://wealthfolio.<tailnet>.ts.net` (tag `tag:apps`), and proxies
to Wealthfolio over the compose network. No port is published on the host; wf-sync reaches Wealthfolio at
`http://wealthfolio:8088` the same way.

`deploy/dokploy-rollout.sh` deploys the compose of the checkout it runs from (it prints that checkout's commit,
branch and `dirty` before the diff), so run it from an up-to-date `main`.

Before the first rollout, and after every `git pull`, run `pnpm install --frozen-lockfile` in the root of the
checkout: the deploy procedure comes from the npm package `@alxwlw/dokploy` in `node_modules`. The script refuses
without the package, or with another version than `package.json` names. The script never downloads the
package itself.

1. In Dokploy, create an API key. Where `op` can write, run `deploy/op-init.sh`: it creates the 1Password
   item with a generated password and encryption key. **Without `WF_SECRET_KEY` neither the database nor
   its backups can be opened.** The host also needs read access to the secret of a Tailscale OAuth client,
   which the rollout mints the sidecar's single-use key with: `TS_KEY_REF` names its 1Password reference
   (the default is in `deploy/dokploy-rollout.sh`).
2. Write `~/.config/wf-sync/config.yaml` from `config.example.yaml`. It holds no secrets, only `${NAME}`. Keep the
   connectors you use, and add a field to the 1Password item for each `${NAME}` left, named as the variable.
3. In `apps/wf-sync`, run `deploy/dokploy-rollout.sh --check`: it reads only and prints the `config.yaml` and
   compose diffs and each env name as new, changed, same or removed; on a panel without the app it also prints
   what `--apply` would create. Then `deploy/dokploy-rollout.sh --apply` finds or creates the app, replaces its env
   and config, deploys, waits for the node and for a finished sync pass. The script itself does not depend on the
   current folder. A new app beside a `wealthfolio` node left from an earlier installation is refused: delete that
   node in the Tailscale admin console first.
   It asks `wf-sync status` in the container about the pass, for up to 30 minutes (`WF_PASS_WAIT_MINUTES`), and
   restarts the container once if it kept running with the old `config.yaml` or if its first pass broke off. It
   stops at once when the daemon does not stay up. It ends with the `status` output: a failed connector fails the
   rollout, with the app deployed. Both `--check` and `--apply` refuse an image without the `status` command. Run
   it again after any change to the item or the config. The Wealthfolio session belongs to the host name: log in
   again on the new address.

To switch a connector on, add its entry to `config.yaml`, add a field to the 1Password item for each
`${NAME}` of the entry, named as the variable, and run the rollout: nothing in the repository changes. The
image lists the names that `config.yaml` refers to (`wf-sync env`), and the rollout writes them into the
compose it deploys. `--check` refuses and names every `${NAME}` without a value; a `${NAME:-default}` without
one keeps its default. A `${NAME}` that isn't set stops the whole config from loading, not only that
connector. `--check` also refuses a config that the daemon would not start with, such as a connector without a
`type` or two connectors with one `id`. References are compared as written, so what only
shows after substitution, such as a repeated `id` or a `url` that comes out empty, is not found: it shows when
the daemon starts.

## Without Docker

```bash
pnpm install                      # from the repository root
cd apps/wf-sync
bun src/cli.ts check
bun src/cli.ts run                # one pass; exit code 2 if a connector failed
bun src/cli.ts daemon             # a pass every interval_minutes
bun src/cli.ts dry-run            # what the sources report; nothing goes to Wealthfolio
bun src/cli.ts env                # the variables config.yaml refers to, one per line
bun src/cli.ts status             # how the daemon's last pass went; --since <time> ignores an older one
bun src/cli.ts report Infra       # a top-level category per subcategory and month, as charged
```

`dry-run` prints every operation the sources return for the history window, those already in Wealthfolio
included: it does not say which of them a run would add.

`-v` turns on debug logging, and so does `LOG_LEVEL=debug` in the environment, which also takes `info` (the
default), `warn` and `error`. The config path is `-c path` or `WF_SYNC_CONFIG` (default `config.yaml`).

## Keys and tokens

- **Binance:** API Management → Create API → only _Enable Reading_. Earn is read with the same key.
- **OKX:** API → Create → _Read_ only, set a passphrase.
- **Kraken:** Settings → API → _Query Funds_ and _Query Ledger Entries_.
- **WhiteBIT:** API keys → read-only: _Wallet balance and history_, _Trade balance and order history_.
- **Bybit:** API → System-generated → _Read-Only_, and tick _Positions_, _Trade_ (SPOT), _Account Transfer_ and
  _Earn Products_. `Read-Only` alone opens no balances: the funding wallet wants _Account Transfer_, and
  `wallet-balance` opened with _Positions_ and _Trade_ ticked together (which of them it needs isn't documented).
  ccxt blames its account type check for any such refusal (`10005`); the check is not the cause.
- **Gate:** `type: ccxt`, `exchange: gate`. API v4 key, read-only, with _Spot Trading_, _Perpetual Futures_, _Earn_,
  _Wallets_, _Account_ and _Margin Trading (Unified Account)_. Name only the wallets you have: without a futures
  account `swap` fails the whole connector (`USER_NOT_FOUND`). Earn isn't read. Add `gate` to `pricing.exchanges`:
  the other exchanges don't list its coins, such as `GT`.
- **HTX:** `type: ccxt`, `exchange: htx`. API key with the read-only permission alone.
- **Monobank:** https://api.monobank.ua/ → "Отримати токен" (confirmed in the app).
- **Zerion:** https://developers.zerion.io → create a key in the dashboard.

Restrict keys to the server's IP wherever the exchange allows it.

## The state file

`state_file` holds what wf-sync remembers between runs. A version that changes its layout converts the file
on its first save and keeps the old one beside it under the same name plus `.v1` (`state.json.v1`). The first
save can also come from `check` or `dry-run`, because the Monobank connector notes the time of each request
in this file. The copy comes from the first conversion; a later one does not refresh it. From this version on,
a file written by a newer version is refused: wf-sync does not start. Beside it the daemon keeps
`last-pass.json`, the outcome of its last pass, which `status` reads and `run`, `dry-run` and `check` leave alone.

An image that reads the same layout needs none of the steps below, only one thing first: let a run end with no
failed connector. A write whose answer was lost is marked in the file until the next run checks it, and an
image from before that mark takes the saved balance as it is.

The steps are for an image from before the conversion, with the Docker Compose setup above. In another setup
(Dokploy, say) they are the same: stop the container by its name, and in place of `docker compose run --rm
--entrypoint sh wf-sync` use `docker run --rm -v <volume of /app/data>:/app/data --entrypoint sh <image>`.

1. Stop wf-sync: `docker compose stop wf-sync`.
2. Print the time of `state.json.v1`. It is in UTC, so convert it to the time zone you see in Wealthfolio:
   `docker compose run --rm --entrypoint sh wf-sync -c 'date -u -r data/state.json.v1'`
3. In Wealthfolio, delete every record with the note `Balance adjustment (wf-sync)` dated after that time,
   whichever version wrote it. Keep all other records. If in doubt about one, keep it: step 6 finds one too
   many, but the older image may never write a missing one again.
4. Put the old file back. Do not skip this: older images do not refuse the converted file, they just find no
   saved balances in it.
   `docker compose run --rm --entrypoint sh wf-sync -c 'cp data/state.json.v1 data/state.json'`
5. Start the older image and wait for the end of its first run: `Done:` in the log, with no `failed` after it.
6. Compare the balance of each Transactions account (a Monobank card, say) with your bank's, without the credit
   limit. If they differ:
   - An adjustment took out exactly what is missing, or added exactly what is too much: it probably counts
     twice. Delete one such record.
   - Otherwise add the difference by hand: a withdrawal if Wealthfolio shows too much, a deposit if too little.
     If a later upgrade leaves the balance off by this amount, delete the record you added.

## How a run works

1. Every connector reports the current state of its accounts. One failing connector is logged; the others
   still sync.
2. Positions are normalized: stablecoins become USD cash (`stablecoins_as_cash`); dust below
   `min_value_usd` is dropped; a coin nobody prices is kept, with a warning in the log; Kraken staking
   suffixes (`DOT.S`, `ETH2.S`) and Binance `LD*` earn shares collapse into the base coin.
3. Accounts are found or created in Wealthfolio, tagged `provider = WF_SYNC` with a stable key, so they
   can be renamed in the UI.
4. Holdings accounts get today's snapshot (one per day, updated in place); one coin is one asset across
   all accounts.
5. Transactions accounts get only new operations, deduplicated by operation id and `idempotencyKey`.
   The Monobank cursor moves only after a successful write. An id is remembered while the source keeps
   returning the operation and for at least 120 days after the last such run; an operation that comes back
   later is not written a second time while its record is still in Wealthfolio, and leaves the balance as it
   is. wf-sync reads its records back and recalculates the balance from them only when Wealthfolio refuses a
   record it already has, when wf-sync has no saved balance for the account (a lost `state.json`, say), or
   when the last write is not known to have succeeded (it failed, its answer was lost, or wf-sync was
   stopped in the middle of it).
   Whatever then differs from the source's balance, your own changes and deletions included, becomes an
   adjustment flagged _needs review_. Two cases differ for an operation whose record you deleted. After a
   lost `state.json` it is written again if the source still returns it. With `state.json` kept, if the
   source returns it after wf-sync forgot its id (the 120 days), it is written again, usually together with
   an adjustment of the opposite amount: if Wealthfolio is then off the source by that amount, delete that
   adjustment.

### Prices

Coins are `CRYPTO` assets quoted in USD, and Wealthfolio prices the common ones itself (Yahoo `BTC-USD`).
If its providers return no quote at all within 6 hours (an obscure token), wf-sync switches the asset to
`MANUAL` and writes its own price every run: Zerion's for EVM and Solana wallets, DefiLlama's for TRON
and Bitcoin, public exchange tickers (no keys) otherwise. When wf-sync finds no price either, it writes
nothing and the asset keeps its last quote. An asset that had quotes and only went stale is left alone
and logged.

Market data and exchange tickers go by symbol, and a worthless token can share its symbol with a coin that
trades. So a wallet token is priced by its contract only: Zerion's price, then DefiLlama's. A new token that
neither of them prices starts as `MANUAL`, without a quote. An asset whose market quote is more than 3 times
above or below every price wf-sync has for the coin is switched to `MANUAL`, dust included; this check, too,
starts 6 hours after the asset was created. Quotes of earlier days stay in the history.

Symbols in `pricing.manual_symbols` are priced by wf-sync from the start (WBT is not on Yahoo). A symbol added
to the list later is switched on the first run after a restart (the config is read at start), and market quotes
of earlier days stay in its history. Taking a symbol off the list does not switch it back; you can switch it
in Wealthfolio.
A quote mode changed in the Wealthfolio interface takes effect on the next run. After a change to `MANUAL`
wf-sync writes the price, and overwrites one you typed in if it knows a price for the coin. After a change to
`MARKET` wf-sync writes it no more: its earlier quotes stay in the history, and an asset without a single
quote becomes `MANUAL` again after 6 hours. A symbol in `pricing.manual_symbols` goes back to `MANUAL`.

### Monobank

- A card is a cash account: spending is `WITHDRAWAL`, income `DEPOSIT`. A move between your own cards is
  `TRANSFER_OUT` and `TRANSFER_IN` in one group, so spending analytics ignore it. The bank doesn't mark these:
  they are recognized as two transfer lines with the same amount on two cards within a minute, seen in the same
  pass, in the same currency. A move into a jar has one leg here and counts as savings. Already imported
  operations keep their type.
- Balances are own funds: the credit limit is subtracted.
- The opening balance comes from the `balance` field of the earliest operation: a positive one is a
  `CREDIT` (neither income nor spending), a negative one a `TRANSFER_OUT`.
- After each import the balance is reconciled with the bank's. A difference (a hold that settled for
  another amount, say) becomes an adjustment flagged _needs review_: `CREDIT` when there's more money,
  `WITHDRAWAL` when there's less. (Wealthfolio's `ADJUSTMENT` type does not move cash.) A credit limit
  that changed inside the history window can cause a false adjustment; the run that brings the next operation
  adds one that cancels it. Keep both: with only one of them the balance is off by that amount.
- The API allows one request a minute: the first import takes a minute per 31 days of history per card,
  later runs one request per card. `history_days` is read by the first import only.
- **Categories.** Each note ends with `[mcc 5411]`, where Wealthfolio's rules can read the code.
  wf-sync adds its cards to the spending reports (`Insights` → `Spending`) once, and seeds one rule per
  category in `Settings` → `Spending tracker` → `Rules`. They sit below the priority a rule written by hand
  starts from, so yours wins. A card you take out stays out, and a rule you edit stays edited until the table
  in `connectors/mcc.ts` changes. Transfers, cash and other money moves stay `Uncategorized`: the code says
  nothing about what the money bought. `categories: false` turns all of it off.
- **Payees.** A purchase carries the merchant's name, and a transfer sent out the name of whoever got it, as
  the bank writes it: for some transfers that is a card mask, and where the bank writes a general text,
  different people become one payee. Wealthfolio 3.14 or later makes a payee of the name: that is what its
  recurring payments and top payees are built on, and people you send money to appear among its payees. Cash,
  other money moves, incoming transfers and the transfers recognized as your own carry none. A subscription
  charged in another currency needs `Amount varies` on, or a move of the rate looks like a new price.
- **Sorting `Uncategorized`.** Needs Wealthfolio 3.14. In `Activities` → `Spending` pick the status
  `Uncategorized`, choose a category for a transfer, and press `Create a rule` in the message that follows:
  the next transfers to the same payee get the category by themselves, and a category you chose by hand stays.
  Operations imported by an earlier wf-sync, or into Wealthfolio before 3.14, have no payee: accept the ones
  Wealthfolio suggests in `Settings` → `Spending tracker` → `Payees` (it suggests none for a card mask), or set
  a payee in a rule.
- **Spending per vendor.** Add a top-level category with a subcategory per vendor, and a rule on each name.
  Wealthfolio shows a subcategory's sum for any period, but a trend and the change against the prior period
  only for the top level. `wf-sync report <category>` prints the rest: a vendor per row, a month per column, in
  the currency charged. Rules apply to new operations by themselves; for existing ones press rerun on the
  rules page. The [Vendor spending addon](https://github.com/alxwlw/wf-sync/tree/main/apps/vendor-spending)
  shows the same sums on a page of Wealthfolio, by vendor, with hints about spikes and new vendors.
- **Amounts in the reports are approximate.** They're in the base currency, at one rate for the whole period,
  so a dollar charge on a hryvnia card won't match its dollar price. Refunds count as income.

## Your own connector (plugin)

Copy [`plugins/example-bank.ts`](plugins/example-bank.ts):

```ts
import { Connector, HoldingsSnapshot, type AccountData } from 'wf-sync';

export default class MyBank extends Connector {
	async fetch(): Promise<AccountData[]> {
		const data = await this.http<{ balance: number }>('https://api.my-bank.com/balance', {
			headers: { authorization: `Bearer ${this.opt('token')}` },
		});
		const snap = new HoldingsSnapshot();
		snap.addCash('EUR', String(data.balance));
		return [
			{
				key: this.id,
				name: this.displayName('My bank'),
				currency: 'EUR',
				accountType: 'CASH',
				holdings: snap,
			},
		];
	}
}
```

```yaml
plugins_dir: ./plugins
connectors:
  - id: my-bank
    type: ./my-bank.ts # or ./my-bank.ts#NamedExport
    token: ${MY_BANK_TOKEN} # this.opt('token')
    savings: ${SAVINGS:-true} # this.flag('savings', true)
```

Read options with `this.opt('x')` (a required string), `this.flag('x', true)` (yes or no: `true` or `false`,
also from a variable, an empty value takes the default, anything else is an error) and
`this.optional('x', fallback)` (anything else).

`import … from 'wf-sync'` works from any folder: wf-sync registers the module before loading plugins. It
exports `Connector`, `HoldingsSnapshot` and decimal helpers (`add`, `fromUnits`, …). A connector reaches the
network with `this.http` (JSON) or `this.request` (the response as it is), reads the time with `this.now()` and
pauses with `this.sleep(ms)`: in a test it gets another `ctx.world` (`wf-sync` exports its type, `World`),
and nothing goes out. Return a snapshot (`holdings`: positions + cash) or operations (`transactions` +
`currentBalance`), never both: that is an error of the connector, and nothing of it is written on that
pass. So are an account without a `key` and, in a snapshot, a position without a `symbol` or an amount
that is not a number. Two accounts of a connector need different keys. The engine does accounts, assets,
prices, dedupe, opening balance and reconciliation.
`this.stored(key, init)` is persistent per-connector state (cursors); `onSynced()` runs after a successful
write.

On an operation, `transfer: { group }` marks a move between your own accounts: both legs carry the same
group, and without it the record counts as spending or income. `original: { amount, currency }` is the
amount in the currency of the operation: `wf-sync report` shows it when that currency differs from the
currency of the account, and what left the account otherwise. `payee` is the name of the other party, when
the source has it apart from the description. `metadata` is kept with the record; wf-sync
does not read it, except two names that belong to `original`: do not use `operationAmount` and
`operationCurrency` for anything else.

## Limits

- **Cost basis.** Exchange snapshots don't carry it, so per-position gains in Wealthfolio are not real
  P&L. Total value and its history are correct; history starts with the first run.
- **Wallets depend on Zerion.** It sees the addresses you track. A run makes one request per address. An API
  error fails the connector instead of writing a zero snapshot, so its accounts keep the last one.
- **Zerion's quota limits how often a run can go.** EVM addresses ask for protocol positions, and those requests
  get only a quarter of the daily quota. The price list says 2000 a day for a free key, but a key can be on the
  `demo` tier: 300 a day, 75 of them for EVM, one a second. Keep `EVM addresses × runs a day` under that limit:
  six addresses on a demo key need `interval_minutes: 180`, with room left for manual runs. Past the limit EVM
  connectors get 429 until midnight UTC. The `ratelimit-*` headers of any answer show a key's real limits.
- **What a wallet account leaves out.** Unverified tokens with no price, and rent locked in Solana token
  accounts. Debt isn't counted either, only logged as a warning, and Zerion has no protocol positions for
  Solana.
- **TRON and Bitcoin.** TRON reads TRX, USDT and USDC only: its other token balances are mostly airdropped
  spam. Bitcoin reads the listed addresses only, so a wallet that moves change to new addresses of its own
  holds more than they show.
- **Protocol positions can overlap.** A receipt token in the wallet (Aave's aToken, say) counts beside its
  deposit. Debt isn't subtracted.
- **One symbol is one asset.** If an exchange holds a coin and a wallet holds another one under the same
  symbol, both are valued at one price. A worthless one is normally dropped as dust; on a run when neither
  Zerion nor DefiLlama has its price it is not.
- **Unverified tokens** that have a price show with part of their contract in the symbol
  (`SOL-USDC-8HOQNE`), so a fake USDT can't count as cash. Their value is whatever Zerion reports.

## Development

```bash
pnpm exec moon run wf-sync:lint wf-sync:format wf-sync:typecheck wf-sync:test
```

Tests run on a world of tables (`tests/fake-world.ts`): its servers and exchanges are written in the test, and a
pause only moves its clock. One file, `tests/world.test.ts`, opens a socket: for the real world and for the
process. Every connector that calls an API runs against a mocked one (exchanges, Zerion, TronGrid,
mempool.space, Monobank). The engine runs on a Wealthfolio kept in memory, the REST client on a fake server, and one shared
set of tests holds the two to the same behaviour. The price rules run on a table (`tests/table-prices.ts`),
the network source of prices on fake answers. The engine was also checked against a locally built
Wealthfolio server. `tests/rollout.test.ts` runs the real `deploy/dokploy-rollout.sh` with `op`, `docker`, `curl`,
`tailscale` and `sleep` faked on `PATH`; it needs `jq`, bash 4.4 or newer and a `date` whose `-d` reads a time
(GNU or uutils; BusyBox does not).

```text
src/
  cli.ts            the commands (run / daemon / dry-run / check / env / status / report) and `main`
  world.ts          the network, the clock, pauses and exchanges, as one interface
  world-real.ts     the real one; a test passes its own
  engine.ts         one sync pass
  book.ts           what to write and what the balance becomes
  state.ts          the state file
  last-pass.ts      the daemon's record of its last pass, and what `status` answers about it
  wealthfolio.ts    what wf-sync asks of Wealthfolio, in its own words
  wealthfolio-http.ts  the REST client and the record format
  charge.ts         a Wealthfolio record read as a charge
  spending-table.ts the sums behind `report`: by month, a row per currency and name
  spending.ts       the two above as `@alxwlw/wf-sync/spending`, for a browser bundle
  pricing.ts        price rules and quote modes: stablecoins → the source's own → DefiLlama → tickers
  pricing-http.ts   DefiLlama and exchange tickers
  connectors/       binance/okx/kraken/whitebit (ccxt), zerion, tron, bitcoin, monobank, manual
  sdk.ts            the 'wf-sync' module plugins import
plugins/            your connectors
```
