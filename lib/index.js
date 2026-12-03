/**
 * dsh-codex-import — import Codex conversation history into DeepSeek Harness.
 *
 * Runs once when the bundle activates: reads the Codex databases read-only,
 * converts every thread that holds a user message into a DSH Session seed, and
 * writes it through DSH's own `sessionPersistence`.
 *
 * Sessions are filed back where they came from: each Codex thread carries the
 * working directory it ran in, and the import attaches the Session to the DSH
 * Workspace whose directory resolves to that same path (junctions and symlinks
 * resolved). Threads whose directory has no Workspace land in one fallback
 * Workspace, so nothing is silently dropped.
 *
 * Import is idempotent: a state file under the DSH home records the Codex
 * thread id of every written Session, so re-activating the bundle never
 * duplicates conversations.
 *
 * There is no UI on purpose; the bundle does one thing and reports through the
 * Host log and the resulting Workspaces.
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { SESSION_FORMAT_VERSION, loadThreads } from './convert.js'

export const name = 'dsh-codex-import'
export const inject = ['sessionPersistence', 'workspaceRegistry']

let running

/**
 * Register the importer.
 * @param {object} ctx - Cordis context carrying `sessionPersistence` and `workspaceRegistry`.
 * @param {object} [config] - bundle config; see README.
 */
export function apply(ctx, config = {}) {
  // A re-apply after the previous pass finished may run again; a concurrent
  // apply while one pass is still writing must not start a second writer.
  if (running !== undefined) return
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const options = {
    enabled: config.enabled !== false,
    dryRun: config.dryRun === true,
    groupByProject: config.groupByProject !== false,
    reconcile: config.reconcile !== false,
    codexHome: config.codexHome ?? join(homedir(), '.codex'),
    fallbackWorkspacePath: config.fallbackWorkspacePath ?? join(dshHome, 'codex-archive'),
    fallbackWorkspaceTitle: config.fallbackWorkspaceTitle ?? 'Codex archive',
    maxSessions: Number.isInteger(config.maxSessions) ? config.maxSessions : 0,
    maxChars: Number.isInteger(config.maxChars) ? config.maxChars : 4000,
    statePath: config.statePath ?? join(dshHome, 'codex-import-state.json'),
  }
  if (!options.enabled) return

  const log = message => {
    try {
      // eslint-disable-next-line no-console
      console.log(`[codex-import] ${message}`)
    } catch {
      // A broken console must not break the Host.
    }
  }
  running = run(ctx, options, log)
    .catch(error => log(`failed: ${errorText(error)}`))
    .finally(() => {
      running = undefined
    })
}

async function run(ctx, options, log) {
  try {
    await importThreads(ctx, options, log)
  } finally {
    // Even when there is nothing to import, repair Sessions left ungrouped by a
    // moved or re-registered Workspace directory.
    if (options.reconcile) {
      const adopted = await reconcile(ctx, log)
      if (adopted > 0) log(`reconcile: adopted ${adopted} ungrouped session(s)`)
    }
  }
}

async function importThreads(ctx, options, log) {
  if (!existsSync(options.codexHome)) {
    log(`no Codex home at ${options.codexHome}; nothing to import`)
    return
  }
  const state = (await readJson(options.statePath, null)) ?? { version: 1, imported: {} }
  const imported = state.imported ?? {}
  const already = new Set(Object.keys(imported))

  const loaded = loadThreads(options.codexHome, {
    maxSessions: options.maxSessions,
    maxChars: options.maxChars,
    skipThreadIds: already,
  })
  log(`Codex threads=${loaded.total} already-imported=${loaded.known} without-user-message=${loaded.skipped} pending=${loaded.threads.length}`)
  if (loaded.threads.length === 0) return
  if (options.dryRun) {
    log('dryRun: nothing written')
    return
  }

  const byDirectory = options.groupByProject ? await workspaceIndex(ctx, log) : new Map()
  let fallback
  const fallbackWorkspace = async () => {
    if (fallback === undefined) fallback = await ensureFallback(ctx, options, log)
    return fallback
  }

  let written = 0
  let failed = 0
  let grouped = 0
  let fallbacked = 0
  for (const thread of loaded.threads) {
    try {
      const home = options.groupByProject ? byDirectory.get(await canonical(thread.codexCwd)) : undefined
      const workspace = home ?? await fallbackWorkspace()
      if (workspace === undefined) throw new Error('no Workspace available for this thread')
      if (home !== undefined) grouped++
      else fallbacked++
      const sessionId = await writeSession(ctx, workspace, thread)
      imported[thread.threadId] = sessionId
      state.imported = imported
      await writeJson(options.statePath, state)
      written++
      log(`imported ${thread.threadId} -> ${workspace.title} (${thread.turns} turns)`)
    } catch (error) {
      failed++
      log(`failed ${thread.threadId}: ${errorText(error)}`)
    }
  }
  log(`done: imported=${written} into-project=${grouped} fallback=${fallbacked} failed=${failed}`)
}

/**
 * Re-adopt stored Sessions that belong to a Workspace but are not members.
 *
 * DSH groups Sessions under a Workspace by working directory only while the
 * registry bootstraps for the first time. Moving a Workspace directory, or
 * deleting and re-registering one, leaves its Sessions ungrouped for good. This
 * pass walks the stored headers once and attaches every Session whose directory
 * still resolves to a registered Workspace.
 * @returns how many Sessions were adopted.
 */
async function reconcile(ctx, log) {
  let snapshots
  try {
    snapshots = await ctx.sessionPersistence.list()
  } catch (error) {
    log(`reconcile skipped: ${errorText(error)}`)
    return 0
  }
  const index = await workspaceIndex(ctx, log)
  const archived = new Set(ctx.workspaceRegistry.archivedSessionIds ?? [])
  let adopted = 0
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    if (header === undefined || header.cwd === undefined) continue
    if (archived.has(header.id)) continue
    const workspace = index.get(await canonical(header.cwd))
    if (workspace === undefined) continue
    if (workspace.sessionIds?.includes(header.id)) continue
    try {
      await workspace.attachSession(header.id)
      adopted++
    } catch (error) {
      log(`reconcile ${header.id}: ${errorText(error)}`)
    }
  }
  return adopted
}

/**
 * Map every registered Workspace's canonical directory to the Workspace.
 * The registry throws until it has bootstrapped, so this waits for it.
 */
async function workspaceIndex(ctx, log) {
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      const index = new Map()
      for (const space of ctx.workspaceRegistry.list()) {
        const key = await canonical(space.path)
        if (key !== undefined && !index.has(key)) index.set(key, space)
      }
      return index
    } catch (error) {
      if (attempt > 0 && attempt % 20 === 0) log(`waiting for workspace registry: ${errorText(error)}`)
    }
    await delay(1000)
  }
  return new Map()
}

/** Create or reuse the Workspace that receives threads with no matching project. */
async function ensureFallback(ctx, options, log) {
  const index = await workspaceIndex(ctx, log)
  const existing = index.get(await canonical(options.fallbackWorkspacePath))
  if (existing !== undefined) return existing
  try {
    await mkdir(options.fallbackWorkspacePath, { recursive: true })
    return await ctx.workspaceRegistry.create(options.fallbackWorkspacePath, options.fallbackWorkspaceTitle)
  } catch (error) {
    log(`cannot create fallback workspace: ${errorText(error)}`)
    return undefined
  }
}

/** Write one converted thread as a stored Session in the given Workspace. */
async function writeSession(ctx, workspace, thread) {
  const id = randomUUID()
  const header = {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: Number(thread.createdAt) || Date.now(),
    cwd: workspace.path,
    isSeeded: false,
  }
  const handle = await ctx.sessionPersistence.create(header)
  try {
    await handle.append(thread.events)
    await handle.flush()
  } finally {
    await handle.close()
  }
  const cache = ctx.get?.('sessionProjectionCache')
  try {
    cache?.coldSnapshot?.(header, 0, thread.events)
  } catch {
    // The sidebar rebuilds from the stored log anyway.
  }
  await workspace.attachSession(id)
  return id
}

/** Resolve a directory to its real path so junctions and symlinks compare equal. */
async function canonical(path) {
  const value = String(path ?? '').replace(/^\\\\\?\\/u, '').trim()
  if (value.length === 0) return undefined
  try {
    return normalize(await realpath(value))
  } catch {
    return normalize(value)
  }
}

function normalize(value) {
  return String(value).replace(/[\\/]+$/u, '').toLowerCase()
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return fallback
  }
}

async function writeJson(path, value) {
  const temp = `${path}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 1), 'utf8')
  await rename(temp, path)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
