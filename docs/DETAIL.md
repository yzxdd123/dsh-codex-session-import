# Codex 会话导入

把 Codex（CLI / 桌面版）的历史会话导入 DeepSeek Harness，变成**可打开、可继续对话**的真实 DSH 会话。

## 它做什么

Codex 把每个会话存成一条扁平的条目流（`thread_history_1.sqlite:thread_items`），线程元数据在 `state_5.sqlite:threads`。DSH 的会话则是一条经过校验的事件日志。这个 bundle 做三件事：

1. 只读打开 Codex 的两个数据库；
2. 把每个含用户消息的线程，转换成 DSH 的种子事件（`turn/start`、`step/start`、`user/message`、`assistant/message`、`tool/call`、`tool/result`、`turn/end`）；
3. 通过 DSH 自己的 `sessionPersistence` 写入，并挂到对应的工作区。

**归档位置**：每条会话带着它在 Codex 里的工作目录。导入时会解析真实路径（junction / 符号链接），把它挂到路径相同的 DSH 工作区——也就是你原来的项目。对不上任何工作区的线程，落到一个兜底工作区。

## 使用

装上即生效，没有界面，也不需要联网：

1. 插件页 → 添加插件 → 选这个包（本地目录或 Git 仓库）；
2. 激活后自动导入一次，进度写在 Host 日志（前缀 `[codex-import]`）；
3. 侧栏对应项目下出现会话，点开就是完整历史，直接接着聊。

重复激活不会重复导入：每个已写入的线程记在 `<DSH_HOME>/codex-import-state.json`。

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `codexHome` | `~/.codex` | Codex 数据目录 |
| `groupByProject` | `true` | 按原工作目录归入项目工作区 |
| `reconcile` | `true` | 启动时把因工作区目录变动而脱组的已有会话重新认领 |
| `fallbackWorkspacePath` | `<DSH_HOME>/codex-archive` | 对不上项目时的兜底工作区 |
| `fallbackWorkspaceTitle` | `Codex archive` | 兜底工作区标题 |
| `maxSessions` | `0`（全部） | 最多导入多少条（按时间倒序） |
| `maxChars` | `4000` | 单条消息 / 工具输出截断长度 |
| `dryRun` | `false` | 只统计不写入 |
| `enabled` | `true` | 关掉后完全不动 |

## 已知边界

- **只导入含用户消息的线程**。纯自动化、纯系统记录的线程没有可续聊的内容，会被跳过（日志里计入 `without-user-message`）。
- 导入的助手消息来源标记为 `codex-import`，不伪造模型归属。
- 工具调用重放为 `exec`、`apply_patch`、`web_search`、`mcp__<server>__<tool>`；输出按 `maxChars` 截断。
- 长期记忆、附件二进制、Codex 的插件运行时**不迁移**。
- 会话的 `cwd` 固定为它所在工作区的目录；要在别的目录干活，新开会话更合适。
- 导入是单向的：DSH 里继续的对话不会写回 Codex。

## 许可

MIT
