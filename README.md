# pi-plugins

Private collection of [pi](https://github.com/earendil-works/pi) coding-agent extensions.

## Extensions

### `auto-mode`

Port of [opencode-auto-mode](https://github.com/dobrinyonkov/opencode-auto-mode), modelled on Claude Code's auto mode. A second model reviews each tool call instead of letting everything run.

```
PI_AUTO_MODE=1 AUTO_MODE_MODEL=<provider/modelId[#thinkingLevel]> pi
```

- `PI_AUTO_MODE=1` turns it on. Otherwise the extension does nothing.
- Classifier model: `autoMode.model` in settings, else `AUTO_MODE_MODEL`. Pick a small, cheap model. Without one, unknown actions are blocked.

How it decides:

1. Reads (`read`, `ls`, `find`) and `edit`/`write` inside the project are allowed. Secret files (`.env`, keys, `.ssh`, ...) and protected files (`package.json`, `.git/`, `.pi/`, rc files, ...) are not.
2. Dangerous `bash` commands (`curl | sh`, force push, `reset --hard`, `rm -rf /`, ...) are blocked.
3. Everything else (all other `bash`, `grep`, custom/MCP tools) goes to the classifier. It sees your recent messages and the action, never tool output. It must reply `ALLOW`; anything else, an error or a timeout (30s) is a block.
4. After 3 blocks in a row you get a confirm dialog (TUI/RPC). Without a UI the call stays blocked.

User `!` shell commands are not checked. This is a safety net, not a security boundary.

### `auto-title`

Names the current session from its conversation, so the session selector shows a topic instead of the first message.

- Titles once, after the first exchange settles, and on startup/resume of an unnamed session with history.
- Never overwrites an existing name, and backs off if you name the session while a title request is in flight.
- Falls back to a local title from the first user message if the model call fails.

Commands:

```
/auto-title          regenerate the title now
/auto-title off      disable for this session
/auto-title on       re-enable for this session
```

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
```

Mode changes apply to new tool rows; run `/reload` to re-render existing rows.

Optional setting (global `~/.pi/agent/settings.json` or project `.pi/settings.json`):

```json
{
  "compactTools": "compact"
}
```

Allowed values are `"compact"`, `"hidden"`, and `"off"` (`false` also means off).

### `session-search`

Search and resume sessions across all projects on the machine.

`/sessions` opens a picker over every session in the Pi session store (not just the current working directory), plus any extra session directories you configure. Search matches session names, working directories, session IDs/paths, first messages, and the full user/assistant transcript.

```
/sessions              open the searchable picker
/sessions auth bug     open the picker pre-filtered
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
  "sessionSearch": {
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
ln -s ../../../pi-plugins/extensions/session-search ~/.pi/agent/extensions/session-search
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
