# Vendor spending

A [Wealthfolio](https://wealthfolio.app) addon: what each vendor of a spending category costs, month by
month. It only reads your operations.

![The page: two hints, a chart and the table with one row opened](docs/page.png)

## What the page shows

Choose a top-level expense category; the page remembers it. It shows the withdrawals of that category and of
its subcategories for the last 12 months, the current one included.

- **The table** has a row per subcategory and currency, grouped by currency, the larger total first. A charge
  filed under the top category itself goes to a row with its name. A row with several vendors opens into
  them. `Avg` is the mean of the finished months since the row's first charge in the table.
- **Amounts are as charged.** A dollar bill on a hryvnia card stays in dollars when
  [wf-sync](https://github.com/alxwlw/wf-sync/blob/main/apps/wf-sync/README.md) has recorded it; any other
  operation counts in its own currency. Currencies are never added together. Months are taken from the date in
  UTC. The sums are the ones `wf-sync report <category>` prints: both use one calculation.
- **The chart** shows the months of the category in one currency, with a switch when there are several.
  A click on a row shows only that row, a second click brings the category back. For a row of one vendor, or
  a vendor inside a row, a dashed line shows the usual level of each month.
- **Worth a look** lists the spikes and the new vendors of the current and the previous month. Five lines are
  shown; a button opens the rest. A spike of an earlier month is marked `↑` in its cell.

### Spikes

A spike is counted for one vendor, inside one subcategory and one currency.

- The usual level is the median of the last six earlier months with charges. There is no level until there are
  three such months.
- A month is a spike when its sum is at least 1.3 times the usual. The current month is checked too.
- The hint says so when the month has more payments than usual.
- Of two spikes in a row the list shows the later one.

### New vendors

A vendor is new when its first charge in the loaded 14 months, in any currency, is in the current or the
previous month. The page loads two months more than it shows, so that a yearly subscription is not new every
year. The rule says nothing while the category has no charge older than the previous month: after a first
import every vendor would be new.

## Who the vendor is

1. The payee of the operation.
2. Without a payee, the merchant text: the imported payee text, or else the note, without the `[mcc NNNN]`
   tag and without the comment that wf-sync adds after a dash (—) with a space on each side.
3. When the loaded operations with the same text and a payee all have one payee, that payee is the vendor.
   Texts are compared without regard to case and repeated spaces.

An operation with neither goes by the name of its row.

Wealthfolio 3.14 has payees. wf-sync sends the merchant as the payee of a card purchase, and whoever got the
money as the payee of a transfer sent out. Operations imported by an earlier wf-sync, or into an earlier
Wealthfolio, have none; rule 3 joins them with the new ones of the same text, so a vendor does not look new in
the month its payee first arrives.

## Build

You need a checkout of this repository and the tools pinned in `.prototools`: `node`, `pnpm`, `bun` and
`moon`, which runs the build. With [proto](https://moonrepo.dev/proto) installed, `proto install` in the
repository root installs them all.

```bash
pnpm install
pnpm exec moon run vendor-spending:build
```

The addon is `apps/vendor-spending/dist/vendor-spending-<version>.zip`.

## Install and update

Wealthfolio 3.14.0 or later, with the spending tracker on (`Settings` → `Spending tracker`). Tried on 3.14.1.

1. Open `Settings` → `Add-ons`.
2. Press `Install from file` (the `+` button) and choose the zip.
3. Read the permissions and press `Approve & install`. `Vendor spending` appears in the sidebar.

To update, install the zip of the new version the same way, over the old one. The chosen category is kept.

## Permissions

| Group        | Calls                        | What for                                        |
| ------------ | ---------------------------- | ----------------------------------------------- |
| `spending`   | `isEnabled`, `getCategories` | to check that the tracker is on, and categories |
| `activities` | `searchCashActivities`       | to read the withdrawals of the chosen category  |

Wealthfolio's addon SDK rates the `activities` group, shown as `Transaction History`, high risk as a whole,
because the group can also write. The addon asks for the search call alone; the install dialog calls such
access minimal. Besides that the addon keeps one value in its own storage: the chosen category. It has no
network access and no secrets.

## Limits

- Amounts are shown even when balances are hidden in Wealthfolio: the setting does not reach an addon.
- Only the accounts that participate in spending are read (`Settings` → `Spending tracker` →
  `Spending accounts`): a charge from any other account is not shown.
- Refunds are not subtracted: only withdrawals are read.
- A transaction split between categories counts whole, in the row named after the top category. It does so in
  every top category that one of its parts belongs to.
- A subscription that stopped gets no hint. Wealthfolio's recurring payments
  (`Insights` → `Spending` → `Recurring`) say when an expected payment was not found.
- The page is in English.

## Development

```bash
pnpm exec moon run vendor-spending:lint vendor-spending:format vendor-spending:typecheck vendor-spending:test
```

`:test` builds the addon first. Do not start `:build` beside it: both write `dist/`.

The sums come from wf-sync through `@alxwlw/wf-sync/spending`. React, `@wealthfolio/ui`, recharts and
react-query are given by Wealthfolio and are not in the bundle. So the versions of React, react-query and
`@wealthfolio/*` here are the ones Wealthfolio ships: Renovate leaves them alone, and they move by hand,
together with Wealthfolio.

## License

[MIT](../../LICENSE)
