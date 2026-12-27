# pi-plugins

Private collection of [pi](https://github.com/earendil-works/pi) coding-agent extensions.

## Extensions

Every extension exposes a `config` subcommand to inspect and update its saved parameters without editing `settings.json`:

```
/<plugin> config                    show current parameters and usage
/<plugin> config set <key> <value>  save a parameter (applies immediately)
/<plugin> config unset <key>        remove a saved parameter (back to default)
/<plugin> config reset              remove all saved settings for the plugin
```

Changes are persisted to the user settings file (`$PI_CODING_AGENT_DIR/settings.json`, default `~/.pi/agent/settings.json`). Extensions with an `enabled` parameter also accept `/<plugin> on` and `/<plugin> off`.

### `auto-mode`

Port of [opencode-auto-mode](https://github.com/dobrinyonkov/opencode-auto-mode), modelled on Claude Code's auto mode. Local rules screen tool calls and a separate model request reviews actions that need judgment.

Run `bun install --frozen-lockfile` in the repository before loading this extension to install the `unbash` parser.

```
PI_AUTO_MODE=1 AUTO_MODE_MODEL=<provider/modelId[#thinkingLevel]> pi
```

To persist across sessions, add this to `~/.pi/agent/settings.json` and run `/reload`:

```json
{ "autoMode": { "enabled": true, "model": "provider/model-id" } }
```

Replace `provider/model-id` with a configured model. `PI_AUTO_MODE=1` (on), `PI_AUTO_MODE=0` (off) and `AUTO_MODE_MODEL` override settings. The footer shows the selected classifier. Without a recognized model, actions needing review are blocked.

Commands:

```
/auto-mode                 show current status and usage
/auto-mode on|off          enable/disable and save to settings
/auto-mode model <spec>    set classifier model and save to settings
/auto-mode set <key> <v>   set a parameter (enabled, model)
/auto-mode unset <key>     remove a saved parameter
/auto-mode reset           remove all saved auto-mode settings
```

How it decides:

1. Ordinary project reads (`read`, `ls`, `find`) pass locally. Sensitive or out-of-project reads go to review. Explicit symlink paths and multiply linked files are blocked; use the actual target instead.
2. Bash syntax parsing and local rules block common destructive commands, parse failures and opaque substitutions. Exact `true` passes locally. Literal scripts, recognized diagnostic substitutions, browser evaluation, Docker exec and simple `curl` previews still require review.
3. The classifier receives up to five user messages paired with the completed assistant text immediately before each reply (6,000 assistant characters total, newest pairs first for inclusion). This lets it interpret “yes, except #2” without treating assistant suggestions as permission. It also receives up to six tool outcome summaries, relevant unchanged session-created file paths, the working directory and full arguments, including **file contents for writes, edit diffs and grep filters**. On Linux, a matching PID reported by a successful background launch can supply a hint after checking user, working directory, executable and start time. File and process hints reset on reload or branch switch and never grant approval. This sends data to the configured provider and can incur usage charges. Oversized actions, incomplete responses, errors, timeouts (30s) and replies other than exactly `ALLOW` are blocked.
4. After three consecutive review or shell denials, TUI/RPC can prompt for approval of the last action. Without a UI it stays blocked.

Reasoning defaults to off unless a thinking level is specified. Truncated classifier responses get one retry (2,048 → 4,096 tokens) within the same 30-second deadline.

Review decisions in `~/.pi/agent/auto-mode.jsonl` (or under `PI_CODING_AGENT_DIR`). The private append-only log records timestamps, hashed session/call IDs, action category, rule or error category, final decision, elapsed milliseconds and any override. It omits commands, arguments, prompts and free-text reasons. Rotate manually as needed.

User `!` shell commands are not checked. This is a safety net, not a security boundary.

### `auto-title`

Names the current session from its conversation, so the session selector shows a topic instead of the first message.

- Titles once, after the first exchange settles, and on startup/resume of an unnamed session with history.
- Never overwrites an existing name, and backs off if you name the session while a title request is in flight.
- Falls back to a local title from the first user message if the model call fails.

Commands:

```
/auto-title                     regenerate the title now
/auto-title on|off              enable/disable and save to settings
/auto-title config              show current settings and usage
/auto-title config set <key> <v>   set enabled, model, maxWords, or timeoutMs
/auto-title config unset <key>     remove a saved parameter
/auto-title config reset           remove all saved auto-title settings
```

Parameter updates are saved to settings and apply immediately. `on`/`off` also reset the per-session disabled state.

Optional settings (global `~/.pi/agent/settings.json` or project `.pi/settings.json`):

```json
{
  "autoTitle": {
    "enabled": true,
    "model": "provider/model-id",
    "maxWords": 6,
    "timeoutMs": 20000
  }
}
```

`model` defaults to the active session model. Point it at a cheap model to avoid spending main-model tokens.

### `cd`

Quickly jump to a directory by filtering. `/cd` scans subdirectories under a configurable root (home by default) up to a configurable nesting depth, then opens a searchable picker. Selecting a directory starts a new Pi session there.

```
/cd              open the directory picker
/cd proj api     open pre-filtered
/cd config       show current settings and usage
/cd config set levels 3
/cd config set root ~/src
/cd config set includeHidden on
/cd config set exclude node_modules,.git,dist
/cd config unset exclude
/cd config reset
```

Keys:

- type to filter (all tokens must match; supports fuzzy matching)
- `↑`/`↓`, `PageUp`/`PageDown` to move
- `Enter` to open a new session in the selected directory
- `Esc` to cancel

Optional setting (global `~/.pi/agent/settings.json` or project `.pi/settings.json`):

```json
{
  "cd": {
    "root": "~",
    "levels": 2,
    "includeHidden": false,
    "exclude": ["node_modules", ".git", "dist", "build"]
  }
}
```

`root` defaults to `~` and accepts `~` expansion; relative paths resolve from home. `levels` (alias `depth`) is how many nesting levels below `root` to scan; `0` includes only the root itself. Symlinks are skipped. `exclude` replaces the default list of common build/dependency directories.

### `compact-tools`

Compacts each tool call and its result into a single row in the transcript.

- Collapsed rows show the tool call and a short result summary, for example `bash npm test → ✓ 8 lines · 1.2s`.
- `Ctrl+O` still expands rows to reveal full arguments and tool output.
- Works for built-in tools, custom tools, and MCP tools.

Commands:

```
/compact-tools compact   one row per tool call + result (default)
/compact-tools hidden    hide tool rows completely while collapsed
/compact-tools off       use pi's built-in tool rendering
/compact-tools status    show the current mode
/compact-tools config    show settings and usage
/compact-tools set mode <compact|hidden|off>
/compact-tools unset mode
/compact-tools reset
```

Mode changes are saved to settings and apply to new tool rows; run `/reload` to re-render existing rows.

Optional setting (global `~/.pi/agent/settings.json` or project `.pi/settings.json`):

```json
{
  "compactTools": "compact"
}
```

Allowed values are `"compact"`, `"hidden"`, and `"off"` (`false` also means off).

### `recall`

Search and resume sessions across all projects on the machine.

`/recall` opens a picker over every session in the Pi session store (not just the current working directory), plus any extra session directories you configure. Search matches session names, working directories, session IDs/paths, first messages, and the full user/assistant transcript.

```
/recall                open the searchable picker
/recall auth bug       open the picker pre-filtered
/recall config         show current settings and usage
/recall config set extraDirs /path/a,~/sessions-b
/recall config unset extraDirs
/recall config reset
```

Keys:

- type to filter (multiple tokens must all match; transcript search is substring, metadata also allows fuzzy matching)
- `↑`/`↓`, `PageUp`/`PageDown` to move
- `Enter` to resume the selected session
- `Esc` to cancel

Sessions from different working directories are switched with Pi's normal resume flow, including the prompt to continue/fork when the original folder no longer exists. `(current)` marks the active session.

Optional setting (global `~/.pi/agent/settings.json` or project `.pi/settings.json`):

```json
{
  "recall": {
    "extraDirs": ["/path/to/other/session-dir", "~/another-sessions-dir"]
  }
}
```

Extra directories are scanned in addition to the default Pi session directory; duplicate files are deduplicated by path. `~` is expanded.

## Install

Copy or symlink an extension into a discovered location:

```bash
git clone git@github.com:dobrinyonkov/pi-plugins.git ~/pi-plugins
ln -s ../../../pi-plugins/extensions/auto-title.ts ~/.pi/agent/extensions/auto-title.ts
ln -s ../../../pi-plugins/extensions/compact-tools.ts ~/.pi/agent/extensions/compact-tools.ts
ln -s ../../../pi-plugins/extensions/recall ~/.pi/agent/extensions/recall
ln -s ../../../pi-plugins/extensions/cd ~/.pi/agent/extensions/cd
```

Then run `/reload` in a pi session, or start a new one.

For a directory extension, link the directory: `ln -s ~/pi-plugins/extensions/auto-mode ~/.pi/agent/extensions/auto-mode`.

## Test

`bun test`

Alternatively, point settings at the directory:

```json
{ "extensions": ["/home/you/pi-plugins/extensions/auto-title.ts"] }
```

## Requirements

Extensions are loaded and executed by pi with full user permissions. Only run code you trust.
