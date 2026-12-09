#!/usr/bin/env node
/**
 * group-digest.mjs — 一期：定时向多个 QQ 群发送「许愿池提醒」。
 *
 * 默认（推荐）走 Markdown：固定提醒文案 + 一条「随机曝光」条目（带 QQ 素材库图片），
 * 消息底部附带一个 action.type=0 的「打开许愿池」跳转按钮（deep link 到当前条目）。
 * 随机条目从许愿池全部有效记录（仅剔除已立项/空名/无类别）里按 recordID 稳定哈希排序、按 slot 轮转选出，
 * 不需要任何持久状态；算法细节见 qq-wishpool.mjs。
 *
 * 群列表来自 secrets QQ_GROUP_OPENID（英文逗号分隔，支持任意多个群）；
 * 纯文本兜底文案默认读 .github/messages/xuyuanchi-reminder.txt，
 * Markdown 模板默认读 .github/messages/xuyuanchi-reminder.md。
 *
 * 本地用法：
 *   node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh --dry-run
 *   node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh
 *   node .github/scripts/group-digest.mjs --text "测试" --group EEE7... --dry-run
 *
 * 常用参数：
 *   --dry-run          只做预检并打印将要发送的内容与群，不实际发送（也不会上传图片素材）
 *   --text TEXT        覆盖消息文本（纯文本，不再加随机条目）
 *   --text-file FILE   从文件读消息文本（纯文本覆盖）
 *   --no-random        不添加随机条目，保持旧版纯文本提醒
 *   --no-image         随机条目不带图（仍用 Markdown）
 *   --image-source S   media（默认，QQ 素材库）/ url（腾讯文档直链，仅验证用）/ none
 *   --slot S           day / run / 绝对 slot 非负整数；默认 run（每天 3 次提醒各推进一格）
 *   --slots-per-day N  每日 slot 总数（默认 3；与 --slot-index 配合，可由外部 cron 传参）
 *   --slot-index K     当前 slot 编号（0 开始；N=1 固定 0，N=3 可留空按 09:24/15:47/20:23 推断）
 *   --print-random     打印候选数、slot、轮转位置与完整轮转顺序
 *   --verify-image     Markdown 图片转存失败时让整条消息失败（默认 false）
 *   --category-field / --name-field / --count-field / --plusone-field / --status-field / --image-field
 *   --exclude-keyword S / --keep-established / --no-count-creator  同二期结算
 *   --group ID         指定群（可重复，也可逗号分隔），默认取 QQ_GROUP_OPENID
 *   --min-members N    只通知 group_member_num >= N 的群（默认 0 = 不限制；也可用环境变量 MIN_MEMBERS）
 *   --from-capture F   从 qq-capture-openid.mjs 产出的 JSON 里读群列表
 *   --env-file FILE    读取 export KEY="VALUE" 形式的 env 文件
 *   --no-lookup        不查询群名（省一次 API 调用）
 *   --no-preflight     不预检群内状态（默认会查 allow_proactive_msg，提前挑出没开主动推送的群）
 *   --allow-partial    有群被跳过/失败时仍返回 0（默认返回 1，让 Actions 变红提醒）
 *   --show-text        日志里显示完整文案（默认在 GitHub Actions 里对链接打码）
 *
 * 环境变量：QQ_BOT_APP_ID / QQ_BOT_APP_SECRET（兼容 QQ_APP_ID / QQ_APP_SECRET）
 *           QQ_GROUP_OPENID 或 QQ_GROUP_OPENIDS（逗号/换行分隔）
 *           QQ_DOC_FILE_ID / QQ_DOC_SHEET_ID（拼文案里的文档链接）
 *           QQ_DOC_ACCESS_TOKEN / QQ_DOC_CLIENT_ID / QQ_DOC_OPEN_ID（随机条目与图片需要）
 *           QQ_API_BASE 可选，默认 https://api.bot.qq.com
 *           DIGEST_SLOTS_PER_DAY / DIGEST_SLOT_INDEX 可选，等价于 --slots-per-day / --slot-index
 *
 * 退出码：0 全部成功；1 有失败/有群被跳过/随机条目降级；2 配置缺失。
 */
import process from 'node:process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  fillTemplate,
  getAccessToken,
  loadEnvFile,
  parseArgs,
  readCredentials,
  redactEnvValues,
} from './qq-bot-api.mjs'
import { broadcastText, parseMinMembers, printBroadcastSummary, resolveGroupList } from './qq-broadcast.mjs'
import { assertDocConfig, readDocConfig } from './qq-doc-smartsheet.mjs'
import {
  DEFAULT_FIELD_NAMES,
  buildExposureMarkdown,
  buildWishPoolKeyboard,
  buildWishPoolUrl,
  loadWishPool,
  markdownToPlain,
  pickExposure,
  pickRowImage,
  slotIndex,
} from './qq-wishpool.mjs'
import { ensureQqMediaImage } from './qq-media-image.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..')
const DEFAULT_TEXT_FILE = resolve(REPO_ROOT, '.github', 'messages', 'xuyuanchi-reminder.txt')
const DEFAULT_MARKDOWN_TEMPLATE = resolve(REPO_ROOT, '.github', 'messages', 'xuyuanchi-reminder.md')
const DOC_ENV_NAMES = ['QQ_DOC_FILE_ID', 'QQ_DOC_SHEET_ID']

const args = parseArgs()
const log = (m) => console.log(m)
const warn = (m) => console.warn(m)

if (typeof args['env-file'] === 'string') {
  try {
    const keys = loadEnvFile(args['env-file'])
    log(`[digest] 从 ${args['env-file']} 载入：${keys.join(', ') || '(无新变量)'}`)
  } catch (err) {
    console.error(`[digest] 读取 env 文件失败：${err.message}`)
    process.exit(2)
  }
}

/** 统一的换行归一化：Windows 的 CRLF 在 QQ 里多出来的 \r 会造成显示异常 */
function normalizeText(text) {
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '')
}

function readTextFile(file, label) {
  if (!existsSync(file)) throw new Error(`找不到${label}：${file}`)
  return normalizeText(readFileSync(file, 'utf8'))
}

/** --text / --text-file / DIGEST_TEXT 是「纯文本覆盖」，此时不添加随机条目 */
function resolveOverrideText() {
  if (typeof args.text === 'string') return { text: normalizeText(args.text), from: '--text' }
  if (typeof args['text-file'] === 'string') {
    return { text: readTextFile(args['text-file'], '消息文件'), from: args['text-file'] }
  }
  if (process.env.DIGEST_TEXT) return { text: normalizeText(process.env.DIGEST_TEXT), from: 'env:DIGEST_TEXT' }
  return null
}

const { appId, appSecret } = readCredentials()
if (!appId || !appSecret) {
  console.error('[digest] 缺少 QQ_BOT_APP_ID / QQ_BOT_APP_SECRET')
  process.exit(2)
}

const COUNT_CREATOR = !args['no-count-creator']
const NO_RANDOM = Boolean(args['no-random'])
const PRINT_RANDOM = Boolean(args['print-random'])
const VERIFY_IMAGE = Boolean(args['verify-image'])
const KEEP_ESTABLISHED = Boolean(args['keep-established'])
const EXCLUDE_KEYWORD = typeof args['exclude-keyword'] === 'string' ? args['exclude-keyword'] : '已立项'
const FIELD_NAMES = {
  ...DEFAULT_FIELD_NAMES,
  category: typeof args['category-field'] === 'string' ? args['category-field'] : DEFAULT_FIELD_NAMES.category,
  name: typeof args['name-field'] === 'string' ? args['name-field'] : DEFAULT_FIELD_NAMES.name,
  count: typeof args['count-field'] === 'string' ? args['count-field'] : DEFAULT_FIELD_NAMES.count,
  plusOne: typeof args['plusone-field'] === 'string' ? args['plusone-field'] : DEFAULT_FIELD_NAMES.plusOne,
  status: typeof args['status-field'] === 'string' ? args['status-field'] : DEFAULT_FIELD_NAMES.status,
  image: typeof args['image-field'] === 'string' ? args['image-field'] : DEFAULT_FIELD_NAMES.image,
}

const IMAGE_SOURCE = (() => {
  const raw = args['no-image'] ? 'none' : typeof args['image-source'] === 'string' ? args['image-source'] : 'media'
  if (!['media', 'url', 'none'].includes(raw)) {
    console.error(`[digest] --image-source 只能是 media / url / none，收到：${raw}`)
    process.exit(2)
  }
  return raw
})()

const SLOT = (() => {
  const raw = args.slot
  if (raw === undefined) return { mode: 'run' }
  if (raw === true) {
    console.error('[digest] --slot 需要 day / run / 非负整数')
    process.exit(2)
  }
  const value = String(raw).trim()
  if (value === 'day' || value === 'run') return { mode: value }
  if (/^\d+$/.test(value)) return { mode: 'explicit', explicit: Number(value) }
  console.error(`[digest] --slot 需要 day / run / 非负整数，收到：${raw}`)
  process.exit(2)
})()

if (args.slot !== undefined && (args['slots-per-day'] !== undefined || args['slot-index'] !== undefined)) {
  console.error('[digest] --slot 不能与 --slots-per-day / --slot-index 同时使用')
  process.exit(2)
}

const SLOTS_PER_DAY = (() => {
  const raw = args['slots-per-day'] ?? process.env.DIGEST_SLOTS_PER_DAY
  if (raw === undefined || raw === '') return 3
  if (raw === true) {
    console.error('[digest] --slots-per-day 需要一个正整数')
    process.exit(2)
  }
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    console.error(`[digest] --slots-per-day 需要 1~100 的整数，收到：${raw}`)
    process.exit(2)
  }
  return n
})()

const SLOT_OF_DAY = (() => {
  const raw = args['slot-index'] ?? process.env.DIGEST_SLOT_INDEX
  if (raw === undefined || raw === '') return undefined
  if (raw === true) {
    console.error('[digest] --slot-index 需要一个非负整数')
    process.exit(2)
  }
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    console.error(`[digest] --slot-index 需要非负整数，收到：${raw}`)
    process.exit(2)
  }
  if (n >= SLOTS_PER_DAY) {
    console.error(`[digest] --slot-index 需要 0~${SLOTS_PER_DAY - 1}，收到：${n}（每日共 ${SLOTS_PER_DAY} 槽）`)
    process.exit(2)
  }
  return n
})()

if (SLOT.mode === 'run' && SLOTS_PER_DAY !== 1 && SLOTS_PER_DAY !== 3 && SLOT_OF_DAY === undefined) {
  console.error(`[digest] 每日 slot 数为 ${SLOTS_PER_DAY} 时必须同时传 --slot-index（0 开始）`)
  process.exit(2)
}

const dryRun = Boolean(args['dry-run'])
const preflight = !args['no-preflight']
const allowPartial = Boolean(args['allow-partial'])
const lookupNames = !args['no-lookup']
let minMembers = 0
try {
  minMembers = parseMinMembers(args['min-members'] ?? process.env.MIN_MEMBERS)
} catch (err) {
  console.error(`[digest] ${err.message}`)
  process.exit(2)
}
// 公开仓库的 Actions 日志是公开的：默认在 CI 里把链接里的 file/sheet id 打码，本地照常显示
const showFullText = Boolean(args['show-text']) || process.env.GITHUB_ACTIONS !== 'true'

let override
try {
  override = resolveOverrideText()
} catch (err) {
  console.error(`[digest] ${err.message}`)
  process.exit(2)
}
if (args.top !== undefined) {
  warn('[digest] --top 已不适用于一期随机曝光（不再剔除 topN），参数将被忽略')
}
const wantRandom = !override && !NO_RANDOM

/** 取一条随机曝光条目并准备图片；失败由调用方决定是否降级 */
async function buildRandomBlock({ token: botToken, dryRun: isDryRun }) {
  const docCfg = readDocConfig()
  assertDocConfig(docCfg)

  const pool = await loadWishPool(docCfg, {
    fieldNames: FIELD_NAMES,
    countCreator: COUNT_CREATOR,
    excludeKeyword: EXCLUDE_KEYWORD,
    keepEstablished: KEEP_ESTABLISHED,
    tag: 'digest',
    log,
  })
  // 不剔除 topN：结算只发文字，榜单前三也没有图片渠道；只保留已立项/空名/无类别的过滤
  const candidates = pool.rows
  if (candidates.length === 0) throw new Error('没有可曝光的有效记录')

  const slot = slotIndex({
    mode: SLOT.mode,
    explicit: SLOT.explicit,
    date: new Date(),
    slotsPerDay: SLOTS_PER_DAY,
    slotOfDay: SLOT_OF_DAY,
  })
  const picked = pickExposure(candidates, { slot })
  const image = pickRowImage(picked.row)
  // 按钮直接跳到当前曝光的条目（recordId 是稳定行 ID）
  const wishPoolUrl = buildWishPoolUrl({ recordID: picked.row.recordID })
  const keyboard = buildWishPoolKeyboard({ url: wishPoolUrl })

  let media = null
  if (image && IMAGE_SOURCE !== 'none') {
    if (IMAGE_SOURCE === 'url') {
      warn('[digest] --image-source url：直接使用腾讯文档临时链接（实测会 40034141，仅用于验证）')
      media = { url: image.url, width: image.width, height: image.height }
    } else if (isDryRun) {
      warn('[digest] dry-run：不下载/上传图片，Markdown 里用占位符预览排版')
      media = { url: 'qqbot-media://image/v1/DRY_RUN', width: image.width, height: image.height }
    } else {
      try {
        media = await ensureQqMediaImage({
          token: botToken,
          recordID: picked.row.recordID,
          imageUrl: image.url,
          width: image.width,
          height: image.height,
          log,
        })
      } catch (err) {
        warn(`[digest] 图片处理失败，本条不带图：${err.message}`)
      }
    }
  }

  return {
    pool,
    candidates,
    picked,
    slot,
    media,
    wishPoolUrl,
    keyboard,
    body: buildExposureMarkdown(picked.row, {
      imageUrl: media?.url,
      width: media?.width,
      height: media?.height,
    }),
  }
}

async function main() {
  log('================ 群消息推送（一期：许愿池提醒） ================')
  log(`时间     : ${new Date().toISOString()}（本地 ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}）`)
  log(`模式     : ${dryRun ? 'DRY-RUN（只打印不发）' : '真实发送'}`)
  const slotModeLabel =
    SLOT.mode === 'explicit'
      ? `explicit:${SLOT.explicit}`
      : SLOT.mode === 'day'
        ? 'day（每天 1 条）'
        : `run（每日 ${SLOTS_PER_DAY} 槽${
            SLOT_OF_DAY !== undefined
              ? `，当前第 ${SLOT_OF_DAY + 1}/${SLOTS_PER_DAY}`
              : SLOTS_PER_DAY === 1
                ? '，固定 0'
                : '，按 3 次提醒时间推断'
          }）`
  log(`随机条目 : ${wantRandom ? `开启（全表有效记录；slot=${slotModeLabel}）` : '关闭'}`)
  log(`图片     : ${IMAGE_SOURCE === 'none' ? '不带图' : IMAGE_SOURCE === 'url' ? '腾讯文档直链（验证用）' : 'QQ 素材库'}`)

  let token = ''
  if (!dryRun || preflight || minMembers > 0 || wantRandom) {
    try {
      token = await getAccessToken({ appId, appSecret, log })
    } catch (err) {
      if (!dryRun) {
        console.error(`[digest] 取 access_token 失败：${err.message}`)
        process.exit(1)
      }
      warn(`[digest] 预检/图片上传跳过：${err.message}`)
    }
  }

  let text
  let textFrom
  let markdown = null
  let fallbackText = null
  let degraded = false
  let randomInfo = null

  if (override) {
    // --text / --text-file / DIGEST_TEXT：保持旧版纯文本行为，不添加随机条目
    try {
      text = fillTemplate(override.text)
    } catch (err) {
      console.error(`[digest] ${err.message}`)
      process.exit(2)
    }
    textFrom = override.from
  } else if (!wantRandom) {
    try {
      text = fillTemplate(readTextFile(DEFAULT_TEXT_FILE, '默认消息文件'))
    } catch (err) {
      console.error(`[digest] ${err.message}`)
      process.exit(2)
    }
    textFrom = DEFAULT_TEXT_FILE
  } else {
    try {
      randomInfo = await buildRandomBlock({ token, dryRun })
      const template = readTextFile(DEFAULT_MARKDOWN_TEMPLATE, 'Markdown 模板')
      markdown = fillTemplate(template, { vars: { RANDOM_BODY: randomInfo.body } })
      text = markdown
      // 纯文本降级没有按钮，补上链接，保证还能点进去
      fallbackText = `${markdownToPlainSafe(markdown)}\n\n打开许愿池：${randomInfo.wishPoolUrl}`
      textFrom = DEFAULT_MARKDOWN_TEMPLATE
    } catch (err) {
      warn(`[digest] 随机条目生成失败，降级为纯文本提醒：${err.message}`)
      degraded = true
      try {
        text = fillTemplate(readTextFile(DEFAULT_TEXT_FILE, '默认消息文件'))
      } catch (err2) {
        console.error(`[digest] ${err2.message}`)
        process.exit(2)
      }
      textFrom = `${DEFAULT_TEXT_FILE}（降级）`
    }
  }

  if (!text) {
    console.error('[digest] 消息文本为空')
    process.exit(2)
  }

  if (randomInfo) {
    const { pool, candidates, picked, slot, media } = randomInfo
    log(
      `[digest] 随机候选 ${candidates.length} 条（全部有效记录，仅剔除已立项/空名/无类别）；` +
        `slot=${slot}，轮转位置 ${picked.index + 1}/${picked.size}`,
    )
    const mediaLabel = media
      ? media.url?.includes('DRY_RUN')
        ? '，带图（dry-run 占位）'
        : media.url?.startsWith('qqbot-media://')
          ? '，带素材图'
          : '，带图'
      : '，无图'
    log(
      `[digest] 选中：${picked.row.category} / ${picked.row.name}（${picked.row.count}人，${picked.row.recordID}）${mediaLabel}`,
    )
    log(`[digest] 跳转按钮：打开许愿池（type=0，recordId=${picked.row.recordID}）`)
    if (PRINT_RANDOM) {
      const byId = new Map(candidates.map((row) => [row.recordID, row]))
      const order = picked.orderedRecordIds.map((id, i) => `${i + 1}.${byId.get(id)?.name ?? id}`).join(' → ')
      log(`[digest] 完整轮转顺序：${order}`)
    }
  }

  const { groups, from: groupsFrom } = resolveGroupList({ argv: process.argv.slice(2), args })
  if (groups.length === 0) {
    console.error('[digest] 没有可发送的群：请配置 secrets QQ_GROUP_OPENID（英文逗号分隔），或用 --group 指定')
    process.exit(2)
  }

  log(`文本来源 : ${textFrom}`)
  log(`群来源   : ${groupsFrom}，共 ${groups.length} 个群`)
  log(`人数阈值 : ${minMembers > 0 ? `>= ${minMembers} 人（低于阈值的群不通知）` : '不限制'}`)
  log('---------------- 消息内容 ----------------')
  const displayText = showFullText ? text : redactMediaLinks(redactEnvValues(text, DOC_ENV_NAMES))
  log(displayText)
  if (displayText !== text) log('（日志已对文档 id 和 qqbot-media 引用打码；本地运行时默认显示全文）')
  if (markdown) {
    log(
      IMAGE_SOURCE === 'none'
        ? '（Markdown 消息，不带图）'
        : IMAGE_SOURCE === 'url'
          ? '（Markdown 消息；图片使用腾讯文档直链，仅用于验证）'
          : '（Markdown 消息；图片使用 QQ 素材库 qqbot-media:// 引用，不暴露腾讯文档临时链接）',
    )
  }
  if (degraded) log('（随机条目不可用，本次已降级为纯文本提醒）')
  log('------------------------------------------')

  const { okCount, blocked, skippedBySize, failed, exitCode } = await broadcastText({
    token,
    groups,
    text,
    markdown,
    fallbackText,
    keyboard: randomInfo?.keyboard ?? null,
    verifyImage: VERIFY_IMAGE,
    dryRun,
    preflight,
    lookupNames,
    allowPartial,
    minMembers,
    log,
    warn,
  })

  printBroadcastSummary({ okCount, blocked, skippedBySize, failed, total: groups.length, dryRun, allowPartial, log })
  // 随机条目降级时即使提醒发成功也返回 1，让 Actions 变红提醒去查文档 token/图片
  process.exit(degraded ? 1 : exitCode)
}

/** 日志里不要把完整的 qqbot-media 引用打出来（很长，而且只对当前机器人有效） */
function redactMediaLinks(text) {
  return String(text).replace(/qqbot-media:\/\/image\/v1\/[A-Za-z0-9._-]+/g, 'qqbot-media://image/v1/***')
}

/** markdownToPlain 的容错包装：转义失败也不该阻断发送 */
function markdownToPlainSafe(md) {
  try {
    return markdownToPlain(md)
  } catch {
    return md
  }
}

main().catch((err) => {
  console.error(`[digest] 失败：${err.message}`)
  process.exit(2)
})
