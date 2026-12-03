# dsh-codex-import

English | [中文](README.zh.md)

Import Codex (CLI and desktop) conversation history into DeepSeek Harness as real, **resumable** Sessions — filed back under the project Workspace each conversation belonged to.

## What it does

Codex keeps one flat item stream per thread (`thread_history_1.sqlite:thread_items`) with thread metadata in `state_5.sqlite:threads`. DSH keeps a Session as a validated event log. The bundle bridges the two:

1. opens both Codex databases read-only;
2. converts every thread that holds a user message into DSH seed events (`turn/start`, `step/start`, `user/message`, `assistant/message`, `tool/call`, `tool/result`, `turn/end`);
3. writes them through DSH's own `sessionPersistence` and attaches each Session to the Workspace whose directory resolves to the thread's original working directory (junctions and symlinks resolved).

Threads whose directory has no matching Workspace land in one configurable fallback Workspace, so nothing is silently dropped.

## Install

Host-only bundle, no dependencies, no build step, no network.

1. **Plugins → Add plugin** and pick this package (local directory, or install from Git).
2. Activation imports once; progress goes to the Host log with the `[codex-import]` prefix.
3. Sessions appear under their project Workspaces. Open one and keep talking — DSH answers.

Import is idempotent: every written thread is recorded in `<DSH_HOME>/codex-import-state.json`, so re-activating never duplicates conversations.

From Git:

```text
git+https://github.com/yzxdd123/dsh-codex-session-import.git#<commit>
```

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `codexHome` | `~/.codex` | Codex data directory |
| `groupByProject` | `true` | File Sessions under the Workspace matching their original directory |
| `reconcile` | `true` | Re-adopt stored Sessions left ungrouped by a moved or re-registered Workspace directory |
| `fallbackWorkspacePath` | `<DSH_HOME>/codex-archive` | Workspace for threads with no matching project |
| `fallbackWorkspaceTitle` | `Codex archive` | Its title |
| `maxSessions` | `0` (all) | Import at most this many, newest first |
| `maxChars` | `4000` | Truncation length for message text and tool output |
| `dryRun` | `false` | Count only, write nothing |
| `enabled` | `true` | Turn the importer off entirely |

## Limitations

- **Threads without a user message are skipped** — pure automation or system-only threads have nothing to continue.
- Imported assistant messages are attributed to `codex-import`; model provenance is not faked.
- Tool calls replay as `exec`, `apply_patch`, `web_search`, and `mcp__<server>__<tool>`; output is truncated to `maxChars`.
- Long-term memory, attachment binaries, and Codex plugin runtimes are **not** migrated.
- An imported Session's `cwd` is its Workspace directory; start a new Session when you need to work elsewhere.
- The import is one-way: continuing a conversation in DSH does not write back to Codex.

## Development

`lib/convert.js` is pure — it only reads Codex and returns seed events, so it can be exercised without a Host:

```js
import { loadThreads } from 'dsh-codex-import/convert'
const { threads, skipped, known, total } = loadThreads('~/.codex')
```

Two rules from DSH's format validation are easy to get wrong, and both are encoded here: a `user/message` event's `data` *is* the message, and a tool call must first be advertised as a `tool-call` block inside an `assistant/message` of the same step.

## License

MIT

