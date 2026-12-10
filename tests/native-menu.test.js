import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { transformSync } from 'esbuild'

const require = createRequire(new URL('../src/client/index.jsx', import.meta.url))
const source = readFileSync(new URL('../src/client/index.jsx', import.meta.url), 'utf8')
const { code } = transformSync(source + '\nexport { installSidebarSessionMenuAug };', { loader: 'jsx', format: 'cjs' })

function load(customFetch) {
  const module = { exports: {} }
  const timers = new Map()
  let seq = 0
  runInNewContext(code, {
    module, exports: module.exports, require, console,
    document: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] },
    fetch: customFetch || (async () => ({ ok: true, json: async () => ({ items: [] }) })),
    setInterval(fn) { timers.set(++seq, fn); return seq },
    clearInterval(id) { timers.delete(id) },
    setTimeout, clearTimeout,
  })
  return {
    install: module.exports.installSidebarSessionMenuAug,
    loadCapabilities: () => runInNewContext('typeof dsmLoadCapabilities === "function"', {}),
    timers,
    exports: module.exports,
  }
}

test('native menus register once, cache the first star lookup and cleanly reattach', async () => {
  const { install } = load()
  const entries = new Map(), cleanups = []
  const ctx = {
    get: () => ({ register(entry) { assert.ok(!entries.has(entry.id)); entries.set(entry.id, entry); return () => entries.delete(entry.id) } }),
    effect(fn) { cleanups.push(fn()) },
  }
  const hub = { on() { assert.fail('native menus must not subscribe to portal DOM') } }
  const stop = install(ctx, hub)
  const menuIds = ['dsm.delete-session', 'dsm.mark-unread', 'dsm.move-session', 'dsm.star']
  assert.deepEqual([...entries.keys()].sort(), menuIds)
  const star = entries.get('dsm.star')
  const first = await star.resolve({ sessionId: 'test-session' })
  assert.equal(first[0].id, 'star')
  assert.equal(install(ctx, hub), undefined)
  for (const entry of entries.values()) {
    const resolved = entry.resolve({ sessionId: 'test-session' })
    assert.ok(Array.isArray(resolved), 'menu resolution must stay within the host time budget')
    assert.equal(resolved.length, 1)
  }
  stop()
  for (const cleanup of cleanups.splice(0)) cleanup()
  const stopAgain = install(ctx, hub)
  assert.deepEqual([...entries.keys()].sort(), menuIds)
  stopAgain()
  for (const cleanup of cleanups) cleanup()
  assert.equal(entries.size, 0)
})

test('late native menu service withdraws the shared portal subscription', () => {
  const { install, timers } = load()
  let service, subscribed = 0
  const cleanups = []
  const ctx = { get: () => service, effect(fn) { cleanups.push(fn()) } }
  const stop = install(ctx, { on(event) { assert.equal(event, 'portal'); subscribed++; return () => { subscribed = 0 } } })
  assert.equal(subscribed, 1)
  assert.equal(timers.size, 1)
  const registered = new Map()
  service = { register(entry) { registered.set(entry.id, entry); return () => registered.delete(entry.id) } }
  for (const tick of timers.values()) tick()
  assert.equal(subscribed, 0)
  assert.equal(timers.size, 0)
  assert.deepEqual([...registered.keys()].sort(), ['dsm.delete-session', 'dsm.mark-unread', 'dsm.move-session', 'dsm.star'])
  stop()
  for (const cleanup of cleanups) cleanup()
  assert.equal(registered.size, 0)
})

test('move menu keeps same-path workspace clickable when session is workspaceUnassigned', async () => {
  const { install } = load(async (url) => {
    if (url === '/archived-sessions/capabilities') {
      return { ok: true, json: async () => ({ actions: { relocateSession: { available: true } } }) }
    }
    if (url === '/archived-sessions/workspaces') {
      return { ok: true, json: async () => ({ items: [{ workspaceId: 'ws-def', title: '默认', path: '/home/node/默认' }] }) }
    }
    if (url === '/archived-sessions/sessions') {
      return {
        ok: true,
        json: async () => ({
          items: [
            { sessionId: 'grouped-1', workspacePath: '/home/node/默认', workspaceTitle: '默认' },
            { sessionId: 'detached-1', workspacePath: '/home/node/默认', workspaceTitle: null, workspaceUnassigned: true },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({ items: [] }) }
  })
  const entries = new Map()
  const cleanups = []
  const ctx = {
    get: () => ({ register(entry) { entries.set(entry.id, entry); return () => entries.delete(entry.id) } }),
    effect(fn) { cleanups.push(fn()) },
  }
  const stop = install(ctx, { on: () => () => {} })
  // Wait for warmMenuSnapshot + dsmLoadCapabilities microtasks to settle.
  await new Promise((r) => setTimeout(r, 20))
  const moveEntry = entries.get('dsm.move-session')
  const [groupedMenu] = moveEntry.resolve({ sessionId: 'grouped-1' })
  assert.equal(groupedMenu.children[0].disabled, true, 'already grouped session must mark current workspace disabled')
  assert.match(groupedMenu.children[0].label, /（当前）/)

  const [detachedMenu] = moveEntry.resolve({ sessionId: 'detached-1' })
  assert.equal(detachedMenu.children[0].disabled, false, 'detached session must allow clicking same-path workspace to reclaim')
  assert.equal(detachedMenu.children[0].label, '默认')

  stop()
  for (const cleanup of cleanups) cleanup()
})
