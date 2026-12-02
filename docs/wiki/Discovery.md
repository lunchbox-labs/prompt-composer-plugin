# Discovery

Prompt Composer discovers `prompts/` under the host's configuration directories, in the order the host itself reads them. Later directories win collisions by relative filename, including nested names such as `review/findings.md`. Duplicate directory paths retain their first occurrence. Each package reads only its own host's directories and variables, so the Kilo package ignores `.opencode` and `OPENCODE_*`, and the OpenCode package ignores the Kilo ones.

## OpenCode

1. The global config directory: `~/.config/opencode`, or `opencode` under `XDG_CONFIG_HOME` when it is set; a relative value is taken against the working directory. When `OPENCODE_CONFIG_DIR` is set, that directory is read in its place.
2. Every `.opencode` directory from the filesystem root down to the opened directory, so the one nearest the opened directory wins. The search does not stop at the Git worktree. A `.opencode` that is not a directory is skipped.
3. The managed configuration directory: `/etc/opencode` on Linux, `/Library/Application Support/opencode` on macOS and `%ProgramData%\opencode` on Windows.

Setting `OPENCODE_CONFIG_PROJECT_DISABLE` to `true` or `1` skips the project directories and keeps the others. The older `OPENCODE_DISABLE_PROJECT_CONFIG` is read only when the first variable is unset. `~/.opencode` is read only as an ancestor of the opened directory. OpenCode's experimental per-project overlay directory is not read.

As in OpenCode, the global directories never count as project directories. When the opened directory is the global or managed config directory, no `.opencode` directory is read, and a `.opencode` that is a link to the global or managed directory, to `~/.claude` or to `~/.agents` is skipped.

## Kilo CLI

1. The global config directory: `~/.config/kilo`, or `kilo` under an absolute `XDG_CONFIG_HOME`.
2. Existing project config directories, starting at the opened directory and ascending through the worktree. Non-Git projects ascend to the filesystem root. Kilo reads `.kilocode` and then `.kilo` at each level.
3. `.kilocode` and `.kilo` under the home directory, when present.
4. The directory in `KILO_CONFIG_DIR`, when set.

A worktree-root config directory can override a descendant's, and at each level `.kilo` overrides `.kilocode`. Setting `KILO_DISABLE_PROJECT_CONFIG` to `true` or `1` disables project discovery while retaining the other roots. `KILO_TEST_HOME` replaces the home directory, as it does in Kilo's own tests.

## What is not discovered

Prompt Composer does not scan `.agents`, `.claude`, remote skill URLs or arbitrary skill paths for snippets. The host discovers native component definitions; Prompt Composer discovers only prompt snippets. The plugin ignores obsolete `prompt-composer.jsonc` files.

## References

Use forward-slash relative filenames with extensions. Nested includes resolve against the same discovered registry, not relative to the including file. `.md` and `.txt` are distinct names. Snippets are plain text; frontmatter is not interpreted as a name override.

Paths cannot be absolute or contain traversal, hidden segments, backslashes or control characters. Included files must be regular UTF-8 text without NUL. Symlinks contained within the prompt root are allowed. Symlinks that escape the prompt root or point to hidden paths, unreadable entries and directories past the nesting limit are ignored with a warning; directory cycles and a `prompts` path that is not a directory are ignored quietly. Ignored entries are never read.

## Limits

- Included file: 64 KiB.
- Body containing include syntax: 256 KiB before and after expansion. Marker-free native text bypasses this budget.
- Prompt submitted on OpenCode: its includes may add 256 KiB, whatever the size of the prompt itself.
- Include expansion: 32 levels and 256 occurrences.
- Discovery: 4096 entries, 32 directory levels and 256 ancestor-directory iterations. Kilo checks both of its project directories in each iteration.

An include that breaks a limit is left out with a warning, or left as written in a submitted prompt's own text on OpenCode, and a prompt over 256 KiB keeps its native text. Past 4096 entries, discovery keeps what it found and ignores the rest with a warning. These limits apply to prompt snippets and composition, not to a settings file. See [Usage](Usage#snippet-lifetime) for when changes become visible.
