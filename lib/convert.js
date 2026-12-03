/**
 * Conversion of Codex conversation history into DeepSeek Harness Session seeds.
 *
 * Codex stores one flat item stream per thread in
 * `thread_history_1.sqlite:thread_items`, with thread metadata in
 * `state_5.sqlite:threads`. DSH stores a Session as a validated event log
 * (`turn/start`, `step/start`, messages, `tool/call`, `tool/result`, ...).
 *
 * This module is pure: it reads Codex's databases read-only and returns the
 * exact seed events a DSH Session accepts. Writing them is the plugin's job.
 *
 * Two rules come from DSH's format validation and are easy to get wrong:
 *   1. A `user/message` event's `data` *is* the message; only the other message
 *      events nest it under `data.message`.
 *   2. A tool call must first be advertised as a `tool-call` block inside an
 *      `assistant/message` of the same step, before `tool/call` and
 *      `tool/result` may follow.
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Logical Session format version DSH stamps into every header. */
export const SESSION_FORMAT_VERSION = 4

/** Source recorded on imported assistant messages. */
const MODEL_SOURCE = { provider: 'codex-import', model: 'codex-import' }

/** Item types that carry no durable conversational value. */
const SKIP_ITEM_TYPES = new Set([
  'reasoning', 'imageView', 'sleep', 'functionCallOutput',
  'dynamicToolCall', 'subAgentActivity', 'collabAgentToolCall',
])

const DEFAULT_MAX_CHARS = 4000

/**
 * Read every thread and convert the ones that hold a user message.
 * @param {string} codexHome - Codex home directory (`~/.codex`).
 * @param {{maxSessions?: number, maxChars?: number}} [options] - limits.
 * @returns {{threads: Array<{threadId: string, title: string, createdAt: number, turns: number, events: Array<object>}>, skipped: number, total: number}}
 */
export function loadThreads(codexHome, options = {}) {
  const maxSessions = Number.isInteger(options.maxSessions) ? options.maxSessions : 0
  const maxChars = Number.isInteger(options.maxChars) ? options.maxChars : DEFAULT_MAX_CHARS
  const skipThreadIds = options.skipThreadIds instanceof Set ? options.skipThreadIds : new Set()
  const statePath = join(codexHome, 'state_5.sqlite')
  const historyPath = join(codexHome, 'thread_history_1.sqlite')
  if (!existsSync(statePath) || !existsSync(historyPath)) {
    return { threads: [], skipped: 0, known: 0, total: 0 }
  }

  const meta = readThreadMeta(statePath)
  const history = new DatabaseSync(historyPath, { readOnly: true })
  const threads = []
  let skipped = 0
  let known = 0
  let total = 0
  try {
    const statement = history.prepare(
      'select thread_id, item_type, item_json, created_at_ms from thread_items order by thread_id, rollout_ordinal',
    )
    let current
    let items = []
    const flush = () => {
      if (current === undefined) return
      total++
      if (skipThreadIds.has(current)) {
        known++
        return
      }
      const info = meta.get(current)
      const title = cleanTitle(info?.title) || `Codex 会话 ${formatDate(info?.createdAt ?? items[0]?.[2])}`
      const events = buildEvents(title, items, maxChars)
      if (events.length === 0) {
        skipped++
        return
      }
      threads.push({
        threadId: current,
        title,
        codexCwd: (info?.cwd ?? '').replace(/^\\\\\?\\/, ''),
        createdAt: Number(info?.createdAt) || events[0].time,
        turns: events.filter(event => event.type === 'turn/start').length,
        events,
      })
    }
    for (const row of iterate(statement)) {
      if (row.thread_id !== current) {
        flush()
        current = row.thread_id
        items = []
      }
      items.push([row.item_type, row.item_json, row.created_at_ms])
    }
    flush()
  } finally {
    history.close()
  }
  threads.sort((left, right) => right.createdAt - left.createdAt)
  return {
    threads: maxSessions > 0 ? threads.slice(0, maxSessions) : threads,
    skipped,
    known,
    total,
  }
}

function readThreadMeta(statePath) {
  const db = new DatabaseSync(statePath, { readOnly: true })
  const meta = new Map()
  try {
    const statement = db.prepare('select id, title, cwd, created_at, updated_at from threads')
    for (const row of iterate(statement)) {
      meta.set(row.id, {
        title: row.title,
        cwd: row.cwd,
        createdAt: Number(row.created_at) * 1000,
        updatedAt: Number(row.updated_at) * 1000,
      })
    }
  } finally {
    db.close()
  }
  return meta
}

/** Prefer `iterate()`; fall back to `all()` on older bindings. */
function* iterate(statement) {
  if (typeof statement.iterate === 'function') {
    yield* statement.iterate()
    return
  }
  yield* statement.all()
}

/** Accumulate events with contiguous seqs and non-decreasing times. */
class LogBuilder {
  constructor() {
    this.events = []
    this.time = 0
  }

  at(ms) {
    const value = Number(ms)
    if (Number.isFinite(value) && value > this.time) this.time = value
  }

  add(type, data, extra) {
    const event = { seq: this.events.length, time: this.time, type, data, ...extra }
    this.events.push(event)
    return event.seq
  }
}

/**
 * Convert one thread's items into a seed log.
 * @param {string} title - normalized session title.
 * @param {Array<[string, string, number]>} items - `[item_type, item_json, created_at_ms]`.
 * @param {number} maxChars - per-message text cap.
 * @returns {Array<object>} seed events, contiguous from seq 0.
 */
export function buildEvents(title, items, maxChars = DEFAULT_MAX_CHARS) {
  const log = new LogBuilder()
  let turn = 0
  let step = 0
  let stepOpen = false
  let emitted = false

  const beginStep = () => {
    if (stepOpen) return
    step += 1
    log.add('step/start', { turn, step })
    stepOpen = true
    emitted = false
  }
  const endStep = () => {
    if (!stepOpen) return
    log.add('step/end', { turn, step })
    stepOpen = false
  }
  const assistantMessage = content => {
    log.add('assistant/message', {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'assistant',
        content,
        source: { kind: 'model', ...MODEL_SOURCE },
      },
      stream: [],
    }, { surfaceOp: 'append' })
  }
  const emitText = text => {
    if (emitted) endStep()
    beginStep()
    assistantMessage([{ type: 'text', text: clip(text, maxChars) }])
    emitted = true
  }
  const emitTool = (name, args, output, isError) => {
    if (emitted) endStep()
    beginStep()
    const callId = randomUUID()
    assistantMessage([{ type: 'tool-call', id: callId, name, arguments: args }])
    const callSeq = log.add('tool/call', { turn, step, callId, name, arguments: args })
    log.add('tool/result', {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'tool',
        content: [{ type: 'text', text: clip(output, maxChars) }],
        isError,
        source: { kind: 'tool', callId },
        toolCallId: callId,
      },
    }, { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
    emitted = true
    endStep()
  }

  for (const [itemType, itemJson, createdAt] of items) {
    if (SKIP_ITEM_TYPES.has(itemType)) continue
    let item
    try {
      item = JSON.parse(itemJson)
    } catch {
      continue
    }

    if (itemType === 'userMessage') {
      const body = userText(item)
      if (!body) continue
      endStep()
      if (turn > 0) log.add('turn/end', { turn, reason: { kind: 'completed' } })
      turn += 1
      step = 0
      log.at(createdAt)
      log.add('turn/start', { turn })
      beginStep()
      if (turn === 1) {
        log.add('system/message', {
          turn,
          step,
          message: { id: randomUUID(), role: 'system', content: [], source: { kind: 'system-prompt' } },
        }, { surfaceOp: 'append' })
      }
      log.add('user/message', {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: clip(body, maxChars) }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      if (turn === 1) {
        log.add('session/title', { title: cleanTitle(title) || 'Codex 会话', messageSeqs: [], source: { kind: 'user' } })
      }
      continue
    }

    if (turn === 0) continue
    log.at(createdAt)

    if (itemType === 'agentMessage') {
      const body = String(item.text ?? '').trim()
      if (body) emitText(body)
      continue
    }

    const call = toolCallOf(itemType, item, maxChars)
    if (call !== undefined) emitTool(...call)
  }

  if (turn === 0) return []
  endStep()
  log.add('turn/end', { turn, reason: { kind: 'completed' } })
  return log.events
}

/** Plain text of a Codex user message. */
function userText(item) {
  const parts = []
  for (const part of item.content ?? []) {
    if (part?.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n').trim()
}

/** Map one Codex tool item to `[name, argumentsJson, outputText, isError]`. */
function toolCallOf(itemType, item, maxChars) {
  if (itemType === 'commandExecution') {
    const command = String(item.command ?? '').trim()
    const output = String(item.aggregatedOutput ?? '')
    const code = item.exitCode
    const status = String(item.status ?? '')
    const isError = (code !== null && code !== undefined && Number(code) !== 0)
      || (status !== '' && status !== 'completed')
    const text = Number.isFinite(Number(code)) && code !== null ? `exit=${code}\n${output}` : output
    return ['exec', JSON.stringify({ command }), text.trim() || '(no output)', isError]
  }
  if (itemType === 'fileChange') {
    const changes = Array.isArray(item.changes) ? item.changes : []
    const paths = []
    const diffs = []
    for (const change of changes) {
      const kind = change?.kind?.type ?? 'change'
      paths.push(`${kind}: ${change?.path}`)
      if (typeof change?.diff === 'string' && change.diff.length > 0) diffs.push(change.diff)
    }
    if (paths.length === 0) return undefined
    return ['apply_patch', JSON.stringify({ changes: paths }), diffs.join('\n') || paths.join('\n'), false]
  }
  if (itemType === 'mcpToolCall') {
    const name = `mcp__${String(item.server)}__${String(item.tool)}`
    const result = item.result
    const text = typeof result === 'string' ? result : JSON.stringify(result ?? null)
    return [name, JSON.stringify(item.arguments ?? {}), clip(text, maxChars), item.error !== undefined && item.error !== null]
  }
  if (itemType === 'webSearch') {
    let queries = []
    if (Array.isArray(item.action?.queries)) queries = item.action.queries.filter(value => typeof value === 'string')
    if (queries.length === 0 && typeof item.query === 'string' && item.query.length > 0) queries = [item.query]
    const sources = []
    for (const entry of item.results ?? []) {
      const url = entry?.url ?? entry?.link
      if (typeof url === 'string' && url.length > 0) {
        sources.push(`${entry.title ?? entry.name ?? url} ${url}`)
      }
    }
    return ['web_search', JSON.stringify({ queries }), sources.join('\n') || '(no results)', false]
  }
  return undefined
}

function clip(text, limit) {
  const value = String(text ?? '')
  if (!Number.isFinite(limit) || limit <= 0 || value.length <= limit) return value
  return `${value.slice(0, limit)}\n… (truncated)`
}

/** Collapse a Codex title to one bounded line. */
export function cleanTitle(value) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').replace(/^#+/u, '').trim()
  if (text.length === 0) return ''
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

function formatDate(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value <= 0) return ''
  return new Date(value).toISOString().slice(0, 10)
}
