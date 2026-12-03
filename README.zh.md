# dsh-codex-import

[English](README.md) | 中文

把 Codex（CLI 与桌面版）的历史会话导入 DeepSeek Harness，变成**可继续对话**的真实会话，并按原工作目录归回对应项目工作区。

## 它做什么

Codex 把每个会话存成一条扁平条目流（`thread_history_1.sqlite:thread_items`），线程元数据在 `state_5.sqlite:threads`。DSH 的会话是一条经过校验的事件日志。这个 bundle 把两者接起来：

1. 只读打开 Codex 的两个数据库；
2. 把每个含用户消息的线程转换成 DSH 种子事件（`turn/start`、`step/start`、`user/message`、`assistant/message`、`tool/call`、`tool/result`、`turn/end`）；
3. 通过 DSH 自己的 `sessionPersistence` 写入，并把每条会话挂到“真实路径与该线程原工作目录相同”的工作区（junction / 符号链接会被解析）。

对不上任何工作区的线程，落到一个可配置的兜底工作区，不会被静默丢弃。

## 安装

纯 Host bundle：无依赖、无构建、不联网。

1. **插件 → 添加插件**，选这个包（本地目录，或从 Git 安装）；
2. 激活后自动导入一次，进度写到 Host 日志，前缀 `[codex-import]`；
3. 会话出现在对应项目工作区下，点开即可继续对话，由 DSH 回复。

导入是幂等的：每个已写入的线程记在 `<DSH_HOME>/codex-import-state.json`，重复激活不会产生重复会话。

从 Git 安装：

```text
git+https://github.com/yzxdd123/dsh-codex-session-import.git#<commit>
```

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `codexHome` | `~/.codex` | Codex 数据目录 |
| `groupByProject` | `true` | 按原目录归入对应项目工作区 |
| `reconcile` | `true` | 启动时把因工作区目录变动而脱组的已有会话重新认领回工作区 |
| `fallbackWorkspacePath` | `<DSH_HOME>/codex-archive` | 对不上项目时的兜底工作区 |
| `fallbackWorkspaceTitle` | `Codex archive` | 兜底工作区标题 |
| `maxSessions` | `0`（全部） | 最多导入多少条，按时间倒序 |
| `maxChars` | `4000` | 消息正文与工具输出的截断长度 |
| `dryRun` | `false` | 只统计，不写入 |
| `enabled` | `true` | 完全关闭导入 |

## 已知边界

- **不含用户消息的线程会被跳过**——纯自动化或纯系统记录没有可续聊的内容。
- 导入的助手消息来源标记为 `codex-import`，不伪造模型归属。
- 工具调用重放为 `exec`、`apply_patch`、`web_search`、`mcp__<server>__<tool>`，输出按 `maxChars` 截断。
- 长期记忆、附件二进制、Codex 插件运行时**不迁移**。
- 导入会话的 `cwd` 是它所在工作区的目录；要在别处干活，新开会话更合适。
- 导入是单向的：在 DSH 里的新对话不会写回 Codex。

## 开发

`lib/convert.js` 是纯函数：只读 Codex，返回种子事件，不依赖 Host，可以单独跑：

```js
import { loadThreads } from 'dsh-codex-import/convert'
const { threads, skipped, known, total } = loadThreads('~/.codex')
```

DSH 格式校验有两条容易踩的规则，这里都已经处理：`user/message` 的 `data` 本身就是消息体；工具调用必须先在同一步的 `assistant/message` 里用 `tool-call` 块宣告。

## 许可

MIT

