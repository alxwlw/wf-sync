<!-- BEGIN:stack - written by `stack sync`, edits here are overwritten -->

## Shared toolchain

This repository follows the canon `@alxwlw/canon`: `stack sync` writes its files and versions here, `stack check` reports
a difference. `exceptions` in `.stack.jsonc` lists what the repository holds back and why. Where the rest of this file
says otherwise, it wins over this section.

- **Versions.** The canon pins the tools in `.prototools` and shared packages in the `dev` catalog of
  `pnpm-workspace.yaml`, and in `libs` when `with` in `.stack.jsonc` names it. Do not raise these versions here: the next
  release of the canon does.
- **Dependencies.** Before adding a package, look for it in the catalogs of `pnpm-workspace.yaml` and refer to the entry
  that is there, `catalog:<name>`. In `dependencies` and `devDependencies` a range for a package that the canon pins
  fails `stack check`: declare the package as the finding says and run `stack sync`, which adds the entry.
- **Canon files.** `stack sync` overwrites `.prototools`, `.editorconfig`, `.oxfmtrc.jsonc` and the `stack-*` workflows,
  unless an exception holds them. Change them in the canon; if only this repository needs the change, add an exception
  with the reason.
- **Types.** Do not write `any`: take outside data as `unknown` and narrow it.
- **Promises.** Await every promise, or mark it with `void` when nobody waits for it.
- **Suppressions.** Fix the cause first. End a disable comment with `-- reason`.
- **Format.** Where the repository has a formatter and a lint fix, run them instead of laying out code by hand.
- **Before a commit.** Run the checks of the repository, then `pnpm exec stack check`.

<!-- END:stack -->
