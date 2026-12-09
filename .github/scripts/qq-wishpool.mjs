#!/usr/bin/env node
/**
 * qq-wishpool.mjs — 许愿池数据归一化、分区排序、以及「无状态随机曝光」轮转。
 *
 * 背景：
 *   - 一期提醒每天跑几次，想额外曝光一条（头部/非头部都进池）；
 *   - 最朴素的做法是「在全部有效记录里等概率随机」，但 i.i.d. 抽样有长尾，
 *     条目一多就会出现某些娃几周甚至几个月抽不到；
 *   - 这里用「按 recordID 稳定哈希排序 + 按 slot 轮转」：
 *       * 不需要任何持久状态（不写文件、不用 Actions cache）；
 *       * 与表格行顺序无关（只看 recordID）；
 *       * 新条目按哈希插入，不打断已有条目的相对顺序；
 *       * 候选集稳定时，每条恰好每 N 个 slot 出现一次。
 *
 * 说明：稳定哈希 + 轮转不是严格意义的「随机抽样」，而是确定性的公平轮转；
 * 对用户来说顺序由 SHA-256 打散，看起来仍是随机的，且同一天/同一 slot 重跑结果一致。
 */
import { createHash } from 'node:crypto'
import {
  cellNumber,
  cellText,
  findField,
  getAllFields,
  getAllRecords,
} from './qq-doc-smartsheet.mjs'

export const DEFAULT_FIELD_NAMES = {
  category: '类别',
  name: '娃名',
  count: '总想要人数',
  plusOne: '+1 我也想要！',
  status: '状态通知',
  image: '图片',
}

const DAY_MS = 86_400_000
/** 上海没有夏令时，固定 UTC+8，直接偏移比 Intl 更稳 */
const SHANGHAI_OFFSET_MS = 8 * 3_600_000

/** 「+1 我也想要！」字段是 userId 数组，按 userId 去重 */
export function plusOneUsers(value) {
  if (!Array.isArray(value)) return []
  const ids = new Set()
  for (const item of value) {
    const id = typeof item === 'object' && item ? (item.userId ?? item.id ?? JSON.stringify(item)) : String(item)
    if (id) ids.add(String(id))
  }
  return [...ids]
}

/** 图片字段是 ImageValue 数组；只取第一张，不遍历后续图片（兼容字符串 URL） */
export function pickRowImage(row) {
  const raw = row?.images
  const first = Array.isArray(raw) ? raw[0] : raw
  if (!first) return null
  if (typeof first === 'string' && first.trim()) return { url: first.trim() }
  if (typeof first === 'object' && first.imageUrl) {
    return {
      url: first.imageUrl,
      width: first.width,
      height: first.height,
      title: first.title || '',
    }
  }
  return null
}

/**
 * 读取许愿池并归一化、分组、排序。
 * 返回 { fields, fieldRefs, records, total, rows, ranked, stats }。
 *
 * 人数口径与二期结算保持一致：
 *   - 「总想要人数」能读到公式值且 > 0 时优先用；
 *   - 否则用「+1 我也想要！」userId 去重数 + 1（创建人）推算。
 */
export async function loadWishPool(docCfg, {
  fieldNames = DEFAULT_FIELD_NAMES,
  topN = 3,
  countCreator = true,
  excludeKeyword = '已立项',
  keepEstablished = false,
  tag = 'wishpool',
  log = () => {},
  fields = null,
  records = null,
  total = null,
} = {}) {
  if (!fields) fields = await getAllFields(docCfg, { log })
  log(`[${tag}] 字段 ${fields.length} 个：${fields.map((f) => f.fieldTitle).join(' / ')}`)

  const fieldRefs = {
    category: findField(fields, fieldNames.category),
    name: findField(fields, fieldNames.name),
    count: findField(fields, fieldNames.count),
    plusOne: findField(fields, fieldNames.plusOne),
    status: findField(fields, fieldNames.status),
    image: findField(fields, fieldNames.image),
  }

  if (!fieldRefs.category) throw new Error(`找不到「类别」字段（${fieldNames.category}）`)
  if (!fieldRefs.name) throw new Error(`找不到「娃名」字段（${fieldNames.name}）`)
  if (!fieldRefs.plusOne) throw new Error(`找不到「+1」字段（${fieldNames.plusOne}）`)
  log(
    `[${tag}] 使用字段：类别=${fieldRefs.category.fieldTitle} / 娃名=${fieldRefs.name.fieldTitle}` +
      ` / 人数=${fieldRefs.count ? fieldRefs.count.fieldTitle : '(用 +1 推算)'}` +
      ` / +1=${fieldRefs.plusOne.fieldTitle}` +
      ` / 状态=${fieldRefs.status ? fieldRefs.status.fieldTitle : '(无)'}` +
      ` / 图片=${fieldRefs.image ? fieldRefs.image.fieldTitle : '(无)'}`,
  )
  log(`[${tag}] 已立项过滤：${keepEstablished ? '关闭（保留全部记录）' : `开启（关键字「${excludeKeyword}」）`}`)

  if (!records) {
    const got = await getAllRecords(docCfg, { log })
    records = got.records
    total = got.total
  }
  log(`[${tag}] 记录 ${records.length} 条（total=${total ?? '-'}）`)

  let fromFormula = 0
  let computed = 0
  let skippedEmptyName = 0
  let skippedNoCategory = 0
  let skippedEstablished = 0
  const rows = []

  for (const r of records) {
    const values = r.values || {}
    const name = cellText(values[fieldRefs.name.fieldTitle])
    if (!name) {
      skippedEmptyName += 1
      continue
    }
    const category = cellText(values[fieldRefs.category.fieldTitle])
    if (!category) {
      skippedNoCategory += 1
      continue
    }
    const status = fieldRefs.status ? cellText(values[fieldRefs.status.fieldTitle]) : ''
    if (!keepEstablished && excludeKeyword && (name.includes(excludeKeyword) || status.includes(excludeKeyword))) {
      skippedEstablished += 1
      continue
    }

    let count
    const rawCount = fieldRefs.count ? values[fieldRefs.count.fieldTitle] : undefined
    const formulaValue = rawCount === undefined || rawCount === null ? NaN : cellNumber(rawCount)
    if (Number.isFinite(formulaValue) && rawCount !== undefined && rawCount !== null && formulaValue > 0) {
      count = formulaValue
      fromFormula += 1
    } else {
      const users = plusOneUsers(values[fieldRefs.plusOne.fieldTitle])
      count = users.length + (countCreator ? 1 : 0)
      computed += 1
    }

    rows.push({
      recordID: r.recordID,
      category,
      name,
      count,
      status,
      createTime: r.createTime || '',
      images: fieldRefs.image ? values[fieldRefs.image.fieldTitle] : [],
    })
  }

  log(`[${tag}] 有效记录 ${rows.length} 条；人数来源：公式值 ${fromFormula} 条 / +1 推算 ${computed} 条`)
  if (skippedEstablished) log(`[${tag}] 跳过已立项 ${skippedEstablished} 条`)
  if (skippedEmptyName) log(`[${tag}] 跳过无娃名 ${skippedEmptyName} 条`)
  if (skippedNoCategory) log(`[${tag}] 跳过无类别 ${skippedNoCategory} 条`)
  if (rows.length === 0) throw new Error('没有可用记录（检查字段名是否匹配）')

  const ranked = rankGroups(rows, { topN })
  log(
    `[${tag}] 类别 ${ranked.length} 个（按第一名人数降序）：` +
      ranked.map((g) => `${g.category}(${g.total} 条/最高 ${g.top[0]?.count ?? 0})`).join(' / '),
  )

  return {
    fields,
    fieldRefs,
    records,
    total,
    rows,
    ranked,
    stats: {
      totalRecords: records.length,
      validRows: rows.length,
      fromFormula,
      computed,
      skippedEmptyName,
      skippedNoCategory,
      skippedEstablished,
    },
  }
}

/** 按类别分组，组内按人数降序（稳定排序，同人数保留表内原顺序），类别按第一名人数降序 */
export function rankGroups(rows, { topN = 3 } = {}) {
  const groups = new Map()
  for (const row of rows) {
    if (!groups.has(row.category)) groups.set(row.category, [])
    groups.get(row.category).push(row)
  }
  const ranked = [...groups.entries()].map(([category, list], index) => {
    const sorted = [...list].sort((a, b) => b.count - a.count)
    return { category, total: list.length, top: sorted.slice(0, topN), firstIndex: index }
  })
  ranked.sort((a, b) => (b.top[0]?.count ?? 0) - (a.top[0]?.count ?? 0) || a.firstIndex - b.firstIndex)
  return ranked
}

/**
 * 稳定排序键：只用 recordID，不依赖行号/娃名。
 * 取 SHA-256 前 16 个 hex 字符（64 bit），碰撞概率可忽略。
 */
export function recordOrderKey(recordID) {
  return createHash('sha256').update(`wishpool:v1:${recordID}`).digest('hex').slice(0, 16)
}

/** 按稳定哈希排序；同 key 用 recordID 兜底，保证任何输入顺序下结果一致 */
export function stableOrder(rows) {
  return [...rows].sort((a, b) => {
    const ka = recordOrderKey(a.recordID)
    const kb = recordOrderKey(b.recordID)
    if (ka !== kb) return ka < kb ? -1 : 1
    return String(a.recordID).localeCompare(String(b.recordID))
  })
}

/** 上海日期序号：1970-01-01 起的天数（固定 UTC+8） */
export function shanghaiDayIndex(date = new Date()) {
  const value = date instanceof Date ? date.getTime() : new Date(date).getTime()
  return Math.floor((value + SHANGHAI_OFFSET_MS) / DAY_MS)
}

/** 上海小时（0-23） */
export function shanghaiHour(date = new Date()) {
  const value = date instanceof Date ? date.getTime() : new Date(date).getTime()
  return new Date(value + SHANGHAI_OFFSET_MS).getUTCHours()
}

/**
 * 一天 3 次提醒分别落在哪个 slot：
 *   09:24 → 0，15:47 → 1，20:23 → 2
 * 用小时粗分（<12 / <18 / 其余），手动在别的时间触发也能落到固定的槽位。
 */
export function runSlotOfDay(date = new Date()) {
  const hour = shanghaiHour(date)
  if (hour < 12) return 0
  if (hour < 18) return 1
  return 2
}

function normalizeSlotsPerDay(value) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`slotsPerDay 需要正整数，收到：${value}`)
  }
  return n
}

/**
 * 计算曝光 slot：
 *   mode=day  → 每天 1 条（多次提醒重复同一条）
 *   mode=run  → 每次提醒 1 条（默认）
 *                  slot = 上海日期序号 * slotsPerDay + slotOfDay
 *                  slotsPerDay 默认 3；slotOfDay 可由外部触发传入（0 开始）。
 *                  不传 slotOfDay 且 slotsPerDay=3 时，按 09:24/15:47/20:23 推断 0/1/2。
 *   explicit  → 手动指定绝对 slot 非负整数（调试/补发）
 *
 * 注意：slotsPerDay 变化会让 slot 发生一次相位跳变（跨天调整最稳）；
 * 但不同天始终用 day * slotsPerDay 区分，不会和前一天撞车。
 */
export function slotIndex({
  mode = 'run',
  explicit,
  date = new Date(),
  slotsPerDay = 3,
  slotOfDay,
} = {}) {
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    const n = Number(explicit)
    if (!Number.isInteger(n) || n < 0) throw new Error(`slot 需要非负整数，收到：${explicit}`)
    return n
  }
  const day = shanghaiDayIndex(date)
  if (mode === 'day') return day
  if (mode !== 'run') throw new Error(`未知 slot 模式：${mode}（可选 day / run / 非负整数）`)

  const perDay = normalizeSlotsPerDay(slotsPerDay)
  let index
  if (slotOfDay === undefined || slotOfDay === null || slotOfDay === '') {
    if (perDay === 1) {
      index = 0
    } else if (perDay === 3) {
      index = runSlotOfDay(date)
    } else {
      throw new Error(`每日 slot 数为 ${perDay} 时必须提供当前 slot 编号（0 开始，--slot-index）`)
    }
  } else {
    index = Number(slotOfDay)
    if (!Number.isInteger(index) || index < 0 || index >= perDay) {
      throw new Error(`当前 slot 编号需要 0~${perDay - 1} 的整数，收到：${slotOfDay}`)
    }
  }
  return day * perDay + index
}

/**
 * 从候选池里按 slot 轮转选一条。
 * 返回 { row, index, size, orderedRecordIds }；候选为空返回 null。
 */
export function pickExposure(candidates, { slot = 0 } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null
  const ordered = stableOrder(candidates)
  const s = Number.isFinite(Number(slot)) ? Math.trunc(Number(slot)) : 0
  const index = ((s % ordered.length) + ordered.length) % ordered.length
  return {
    row: ordered[index],
    index,
    size: ordered.length,
    orderedRecordIds: ordered.map((row) => row.recordID),
  }
}

/** 腾讯文档智能表默认视图；可用 QQ_DOC_VIEW_ID 覆盖 */
export const DEFAULT_WISH_POOL_VIEW_ID = 'vQSJ4P'

/**
 * 许愿池文档链接；传 recordID 时带上 recordId，按钮可以直接落到当前曝光的条目。
 * 需要 QQ_DOC_FILE_ID / QQ_DOC_SHEET_ID（与模板里的占位符同源）。
 */
export function buildWishPoolUrl({ env = process.env, recordID = '' } = {}) {
  const fileId = env.QQ_DOC_FILE_ID
  const sheetId = env.QQ_DOC_SHEET_ID
  if (!fileId || !sheetId) throw new Error('缺少 QQ_DOC_FILE_ID / QQ_DOC_SHEET_ID，无法生成许愿池链接')
  const viewId = env.QQ_DOC_VIEW_ID || DEFAULT_WISH_POOL_VIEW_ID
  const base = `https://docs.qq.com/smartsheet/${encodeURIComponent(fileId)}?tab=${encodeURIComponent(sheetId)}&viewId=${encodeURIComponent(viewId)}`
  return recordID ? `${base}&recordId=${encodeURIComponent(recordID)}` : base
}

/**
 * 生成 Markdown 消息下方的内联键盘：一个 action.type=0 的跳转按钮。
 * 官方限制 label 最多 10 个字符；permission.type=2 表示所有人可点。
 */
export function buildWishPoolKeyboard({ url, label = '打开许愿池', id = 'wish_pool' } = {}) {
  if (!url) throw new Error('buildWishPoolKeyboard 需要 url')
  return {
    content: {
      rows: [
        {
          buttons: [
            {
              id,
              render_data: { label: String(label).slice(0, 10), style: 1 },
              action: {
                type: 0,
                permission: { type: 2 },
                data: url,
                unsupport_tips: '当前 QQ 版本不支持跳转按钮，请升级',
              },
            },
          ],
        },
      ],
    },
  }
}

/** 按最大宽高等比缩放（不放大） */
export function fitImageBox(width, height, { maxWidth = 240, maxHeight = 320 } = {}) {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  const scale = Math.min(maxWidth / w, maxHeight / h, 1)
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  }
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/** 图片 alt 里不能出现 ] ( ) #，否则会破坏 Markdown 语法 */
function imageAlt(text) {
  return oneLine(text).replace(/[[\]()#\\]/g, ' ').replace(/\s+/g, ' ').trim() || '图片'
}

/**
 * 生成随机曝光的 Markdown 片段（不含模板里的文档链接）：
 *
 *   ## 许愿池青睐之光
 *
 *   ![娃名 #240px #320px](qqbot-media://...)
 *
 *   **娃名**
 *   类别 · N 人想要
 */
export function buildExposureMarkdown(row, { imageUrl = null, width, height, heading = '许愿池青睐之光' } = {}) {
  const lines = [`## ${heading}`, '']
  if (imageUrl) {
    const box = fitImageBox(width, height)
    const size = box ? ` #${box.width}px #${box.height}px` : ''
    lines.push(`![${imageAlt(row.name)}${size}](${imageUrl})`, '')
  }
  lines.push(`**${oneLine(row.name)}**`, `${oneLine(row.category)} · ${row.count} 人想要`)
  return lines.join('\n')
}

/** 纯文本降级版本（Markdown 被平台拒绝时用） */
export function buildExposurePlain(row) {
  return `随机曝光：${oneLine(row.name)}（${oneLine(row.category)}，${row.count} 人想要）`
}

/** 把 Markdown 粗略转成纯文本，用于发送失败时的降级（不追求完美，只求可读） */
export function markdownToPlain(md) {
  return String(md)
    .replace(/^!\[[^\]]*\]\([^)]*\)\s*$/gm, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 $2')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
