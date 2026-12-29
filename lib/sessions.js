/**
 * lib/sessions.js — 列出「机器人收到过的会话」，并把结果缓存到本地。
 *
 * 要解决的问题（v0.4.0）：
 *   面板原来只能让用户手填 chat_id 才能发到群，而 chat_id / open_id /
 *   group_openid 这些值在五个平台的任何网页上都复制不到。于是「我已经加了群，
 *   想发到群里」在界面上根本走不通 —— 不是不能发，是不知道该填什么。
 *
 * 为什么不能只做一次现查：
 *   1. Telegram Bot API **没有**「列出机器人所在全部群」的接口。唯一的线索是
 *      getUpdates（最近 100 条更新）里出现过的 chat。机器人没说过话的群，
 *      官方侧就是查不到 —— 这是平台限制，不是实现缺陷。
 *   2. push-hub 的接收端（lib/receiver.js）如果在跑，它会用 offset 把更新
 *      持续推进并消费掉。这时我们再调 getUpdates，很可能一条都不剩。
 *      实测本机接收端 offset 已经到 488418937，就是这个状态。
 *
 * 所以策略是「现查优先、缓存兜住」：
 *   现查成功 → 结果写进 SESSIONS_PATH，并把缓存里没被现查覆盖到的条目一起合并返回；
 *   现查失败/为空 → 用缓存顶上，并在 note 里说清楚「这是上次看到的，不是此刻现查」。
 * 两条来源都不假装对方存在：界面据此显示「现查」还是「缓存」，用户能分辨真假。
 *
 * 本模块只读外部数据（不写 push-hub 任何文件）。
 *
 * @module sessions
 */

import fs from 'node:fs'
import path from 'node:path'

import { SESSIONS_PATH, ensureDataDir } from './paths.js'

/** 缓存最多留多少条会话，防止无限增长。 */
const MAX_CACHED = 200

/** 单个通道一次最多返回多少条（界面是按钮列表，太多反而不好用）。 */
const MAX_LISTED = 60

/**
 * 缓存文件的实际路径。
 *
 * 为什么不是直接常量：回归测试要跑「缓存命中 / 缓存为空 / 缓存损坏」这些分支，
 * 如果只能写真实路径，每跑一次测试就会覆盖用户真正的会话缓存 ——
 * 那是把测试的副作用留在用户的机器上，不可接受。
 * 所以允许 DSH_NOTIFY_SENDER_SESSIONS 临时改到 tmp 目录；
 * 生产环境不设这个变量，走 SESSIONS_PATH。
 */
function cachePath() {
  const override = String(process.env.DSH_NOTIFY_SENDER_SESSIONS ?? '').trim()
  return override === '' ? SESSIONS_PATH : override
}

/**
 * 读会话缓存。
 * @returns {{version: number, items: Record<string, any[]>, updatedAt?: string}}
 */
export function readCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(), 'utf8'))
    const items = raw && typeof raw.items === 'object' && raw.items !== null ? raw.items : {}
    const clean = {}
    for (const [key, list] of Object.entries(items)) {
      if (!Array.isArray(list)) continue
      clean[key] = list.filter((one) => one && typeof one === 'object' && String(one.id ?? '').trim() !== '')
    }
    return { version: 1, items: clean, updatedAt: String(raw?.updatedAt ?? '') }
  } catch {
    return { version: 1, items: {}, updatedAt: '' }
  }
}

/** 写会话缓存（失败不抛：缓存只是加速，坏掉也不能影响发送）。 */
function writeCache(items) {
  try {
    ensureDataDir()
    const payload = { version: 1, updatedAt: new Date().toISOString(), items }
    fs.writeFileSync(cachePath(), JSON.stringify(payload, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

/** 把一条会话洗成界面能直接用的形状；不合格返回 null。 */
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id ?? '').trim()
  if (id === '') return null
  const kind = raw.kind === 'group' ? 'group' : 'user'
  const label = String(raw.label ?? '').trim() || id
  const detail = String(raw.detail ?? '').trim() || (kind === 'group' ? '群 / 频道' : '私聊')
  return { id, kind, label, detail }
}

/** 合并两组会话：以 incoming 为准，label 为空时沿用旧的。 */
function mergeItems(older, newer) {
  const map = new Map()
  for (const one of older) map.set(one.id, { ...one })
  for (const one of newer) {
    const prev = map.get(one.id)
    if (prev && String(one.label ?? '') === '') map.set(one.id, { ...prev, kind: one.kind })
    else map.set(one.id, { ...prev, ...one })
  }
  return Array.from(map.values())
}

/**
 * 列出某个账号能发到的会话。
 *
 * @param {any} hubMods loadPushHub() 的返回值
 * @param {string} channel 通道名（telegram / feishu / …）
 * @param {any} acc 账号原始对象（含凭据）
 * @param {{useCache?: boolean}} [options] useCache=false 表示只现查、不落盘不合并（自检用）
 * @returns {Promise<{ok: boolean, channel: string, items: any[], note: string, source: string}>}
 *   source: 'live'（现查拿到）/ 'cache'（只剩缓存）/ 'none'（都没有）
 */
export async function listSessions(hubMods, channel, acc, options = {}) {
  const useCache = options.useCache !== false
  const cacheKey = channel + '/' + String(acc?.name ?? '').trim()
  const cached = useCache ? (readCache().items[cacheKey] ?? []) : []

  const mods = hubMods?.targets
  if (!mods || typeof mods.listTargets !== 'function') {
    return {
      ok: false,
      channel,
      items: cached.slice(0, MAX_LISTED),
      note: cached.length > 0
        ? '当前 push-hub 没有 lib/targets.js（版本太旧），下面是上次缓存到的会话。'
        : '当前 push-hub 没有 lib/targets.js（版本太旧，需要含「列出可发送目标」的实现）。',
      source: cached.length > 0 ? 'cache' : 'none',
    }
  }

  let live = null
  try {
    live = await mods.listTargets(channel, acc)
  } catch (err) {
    live = { ok: false, items: [], note: '调用 push-hub 的 listTargets 抛错：' + String(err?.message ?? err) }
  }

  const liveItems = Array.isArray(live?.items) ? live.items.map(normalizeItem).filter(Boolean) : []
  const liveNote = String(live?.note ?? '')

  // 现查有结果：写缓存（与旧缓存合并），并把合并结果返回。
  if (liveItems.length > 0) {
    let merged = liveItems
    if (useCache) {
      merged = mergeItems(cached, liveItems)
      const cache = readCache()
      // 一条会话都不留旧无关项：只更新这个 key。
      cache.items[cacheKey] = merged.slice(0, MAX_CACHED)
      writeCache(cache.items)
    }
    const revived = merged.length - liveItems.length
    return {
      ok: true,
      channel,
      items: merged.slice(0, MAX_LISTED),
      note: revived > 0
        ? '这次现查到 ' + liveItems.length + ' 条，另有 ' + revived + ' 条来自上次缓存（官方接口只回最近 100 条更新，早期的会掉出去）。'
        : liveNote,
      source: 'live',
    }
  }

  // 现查没结果：缓存顶上，并如实说明「不是此刻现查的」。
  if (cached.length > 0) {
    return {
      ok: true,
      channel,
      items: cached.slice(0, MAX_LISTED),
      note: '这是上次缓存到的会话，不是此刻现查（' + (liveNote || '官方接口这次没返回任何会话') + '）。'
        + '想刷新：在群里 @ 一下机器人或发一句话，再点一次「获取会话」。',
      source: 'cache',
    }
  }

  return {
    ok: false,
    channel,
    items: [],
    note: liveNote || '官方接口没有返回任何会话。',
    source: 'none',
  }
}

/**
 * 清掉某个账号（或全部）的会话缓存。
 * @param {string} [cacheKey] 省略表示清全部
 */
export function clearCache(cacheKey) {
  const cache = readCache()
  if (cacheKey === undefined) {
    writeCache({})
    return true
  }
  delete cache.items[cacheKey]
  return writeCache(cache.items)
}

/**
 * 缓存文件路径（面板上要显示给用户，方便自己去看/删）。
 *
 * 用 getter 而不是常量：`DSH_NOTIFY_SENDER_SESSIONS` 可以改路径（测试用），
 * 常量会在模块加载那一刻就固化，之后改了 env 也对不上真实写入位置，
 * 界面上显示的路径就会撒谎。
 */
export const CACHE_FILE = SESSIONS_PATH
export const CACHE_DIR = path.dirname(SESSIONS_PATH)
export function cacheFilePath() {
  return cachePath()
}
