# SideSync

A folder compare and sync app built with [Native Shell](https://nsh.dev): pick two folders, browse them side by side,
and sync them after reviewing every copy, overwrite and delete.

## Run on macOS

Needs Xcode command line tools and Rust.

```sh
xcode-select --install                                            # once
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh    # once
curl -fsSL https://nsh.dev/install.sh | sh                        # once
nsh run                      # build and open the app; TSX edits hot-reload
nsh package --target macos   # build SideSync.app
```

Set `id` in `nsh.json` to your own bundle identifier before packaging.

## Use

- Choose a folder on each side (folder button, typed path, or drop a folder on a side), then **Compare** (F5 or Cmd+R).
- Filter by All / Differences / Orphans / Same. Arrow keys move and expand; right-click a row for copy, reveal and delete.
- **Sync** (Cmd+Shift+S) previews the plan for the chosen mode before anything is changed:

| Mode | Copies | Deletes |
| --- | --- | --- |
| Update right / left | new and newer files to the target | nothing |
| Mirror to right / left | every difference to the target | items only on the target |
| Two-way | new and newer files both ways | nothing |

Files that differ with equal timestamps, and file-versus-folder conflicts, are left alone by Update and Two-way and
listed in the preview. Deleted items go to the Trash unless you untick that option. A file changed after the comparison
is not copied.

"Compare contents" compares bytes instead of size and modified time. Excluded names are glob patterns, comma separated.

## Layout

```text
App.tsx                  entry
src/                     UI (TSX)
ext/sidesync-native/     Rust: compare, plan and sync engine (src/engine.rs), and the module the UI calls (src/lib.rs)
App.test.tsx             UI tests against a fake of the Rust module
dev/                     Linux development container (Ubuntu 24.04) and demo folders
```

## Develop

```sh
nsh check    # type check
nsh test     # Rust engine tests and headless UI tests
```

On Linux older than Ubuntu 24.04, build the container once with `docker build -t sidesync-dev dev` and prefix commands
with `./dev/sh`, e.g. `./dev/sh nsh test`. `./dev/demo-folders` creates two sample folders under `.demo/`.
