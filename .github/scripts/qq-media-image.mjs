#!/usr/bin/env node
/**
 * qq-media-image.mjs — 把腾讯文档图片搬进 QQ 素材库，得到可在 Markdown 里引用的
 * `qqbot-media://` 链接（零依赖）。
 *
 * 为什么不能直接用腾讯文档的 imageUrl：
 *   - ImageValue 的 imageUrl 是「临时链接，有效期 24 小时」；
 *   - 实测 docimg*.docs.qq.com 有防盗链：不带 Referer: https://docs.qq.com/ 返回 403；
 *   - QQ 平台转存图片时不会带这个 Referer，直链实测返回 40034141「图片转存失败」。
 *
 * 本模块流程（与官方「素材管理」一致）：
 *   1. 带 Referer 下载图片，校验 MIME / 大小 / 文件头；
 *   2. POST /v2/media-images/prepare 申请上传；
 *   3. PUT 预签名 URL 上传二进制；
 *   4. POST /v2/media-images/complete 得到 qqbot-media://image/v1/...
 *   5. 按文件名（recordID + 内容 md5 前缀）复用，避免重复上传；接近 100 张上限时清理旧素材。
 *
 * 文档：https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/material-management.html
 */
import { createHash } from 'node:crypto'
import { callOpenApi } from './qq-bot-api.mjs'

/** 腾讯文档图片 CDN 要求带这个 Referer，否则 403 */
export const DOC_IMAGE_REFERER = 'https://docs.qq.com/'
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MEDIA_FILE_PREFIX = 'wishpool-'
const MEDIA_SOFT_LIMIT = 95
const MEDIA_PRUNE_TARGET = 90

const CONTENT_TYPE_EXT = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
])

function detectImageType(buffer) {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png'
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'image/gif'
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return ''
}

function sanitizeRecordId(recordID) {
  const safe = String(recordID ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)
  return safe || 'record'
}

/**
 * 带 Referer 下载腾讯文档图片。
 * 返回 { buffer, contentType, extension, md5, sha1 }；失败抛错。
 */
export async function downloadDocImage(imageUrl, {
  referer = DOC_IMAGE_REFERER,
  maxBytes = MAX_IMAGE_BYTES,
  timeout = 20_000,
  log = () => {},
} = {}) {
  if (!imageUrl) throw new Error('缺少图片 URL')

  let res
  try {
    res = await fetch(imageUrl, {
      headers: {
        // 只为了通过 CDN 防盗链；不要把这个 Referer 之外的任何凭证带出去
        Referer: referer,
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeout),
    })
  } catch (err) {
    throw new Error(`下载文档图片失败：${err?.message || err}`)
  }
  if (!res.ok) throw new Error(`下载文档图片失败：HTTP ${res.status}`)

  const declared = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  const declaredLength = Number(res.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error(`图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限（content-length=${declaredLength}）`)
  }

  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length === 0) throw new Error('下载到的图片为空')
  if (buffer.length > maxBytes) {
    throw new Error(`图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限（${buffer.length} bytes）`)
  }

  // 以文件头为准；Content-Type 只做一致性提示
  const detected = detectImageType(buffer)
  if (!detected) throw new Error(`不支持的图片格式（Content-Type=${declared || '(空)'}）`)
  if (declared && CONTENT_TYPE_EXT.get(declared) && CONTENT_TYPE_EXT.get(declared) !== CONTENT_TYPE_EXT.get(detected)) {
    log(`[media] Content-Type=${declared} 与文件头 ${detected} 不一致，按文件头处理`)
  }
  const extension = CONTENT_TYPE_EXT.get(detected)

  return {
    buffer,
    contentType: detected,
    extension,
    md5: createHash('md5').update(buffer).digest('hex'),
    sha1: createHash('sha1').update(buffer).digest('hex'),
  }
}

/** 拉取素材库里的有效图片（自动翻页） */
export async function listMediaImages({ token, log = () => {} } = {}) {
  if (!token) throw new Error('listMediaImages 需要 token')
  const images = []
  let total = null
  let cursor = ''
  for (let page = 0; page < 10; page += 1) {
    const path = `/v2/media-images${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`
    const r = await callOpenApi(path, { token, log })
    if (!r.ok) {
      throw new Error(
        `查询 QQ 素材失败：err_code=${r.json?.err_code ?? '-'} ${r.json?.message ?? (r.errors || []).join('; ')}`,
      )
    }
    images.push(...(r.json?.images || []))
    const t = Number(r.json?.total)
    if (Number.isFinite(t)) total = t
    cursor = r.json?.next_cursor || ''
    if (!cursor) break
  }
  return { images, total: total ?? images.length }
}

async function deleteMediaImage({ token, imageID, log = () => {} } = {}) {
  const r = await callOpenApi(`/v2/media-images/${encodeURIComponent(imageID)}/delete`, {
    method: 'DELETE',
    token,
    log,
  })
  if (!r.ok) log(`[media] 删除素材失败：image_id=${imageID} err_code=${r.json?.err_code ?? '-'}`)
  return r.ok
}

/** 超过软上限时，删掉最旧的 wishpool- 素材；已发送消息不受影响 */
async function pruneMediaImages({ token, images, total, keepFileName, log = () => {} } = {}) {
  let count = total ?? images.length
  const candidates = images
    .filter((img) => img?.file_name?.startsWith(MEDIA_FILE_PREFIX) && img.file_name !== keepFileName)
    .sort((a, b) => (a.created_at || 0) - (b.created_at || 0))
  let removed = 0
  for (const img of candidates) {
    if (count <= MEDIA_PRUNE_TARGET) break
    if (await deleteMediaImage({ token, imageID: img.image_id, log })) {
      count -= 1
      removed += 1
    }
  }
  return removed
}

/**
 * 确保某条记录的图片已经在 QQ 素材库中，返回 { url, imageID, width, height, uploaded }。
 * 文件名包含 recordID + 内容 md5 前缀：图片换了会重新上传，没换则直接复用。
 */
export async function ensureQqMediaImage({
  token,
  recordID,
  imageUrl,
  width,
  height,
  log = () => {},
  now = Date.now(),
} = {}) {
  if (!token) throw new Error('缺少 access_token，无法上传图片')
  if (!imageUrl) return null

  const file = await downloadDocImage(imageUrl, { log })
  const fileName = `${MEDIA_FILE_PREFIX}${sanitizeRecordId(recordID)}-${file.md5.slice(0, 8)}.${file.extension}`

  const { images, total } = await listMediaImages({ token, log })
  const reusable = images
    .filter((img) => img.file_name === fileName && img.url)
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0]
  // 素材 90 天滑动过期；留 7 天余量，快过期的重新传
  if (reusable && (!reusable.expires_at || reusable.expires_at * 1000 > now + 7 * 86_400_000)) {
    log(`[media] 复用素材 ${fileName}`)
    return { url: reusable.url, imageID: reusable.image_id, width, height, uploaded: false }
  }

  if ((total ?? images.length) >= MEDIA_SOFT_LIMIT) {
    const removed = await pruneMediaImages({ token, images, total, keepFileName: fileName, log })
    if (removed) log(`[media] 素材接近上限，已清理 ${removed} 张旧图`)
  }

  const prep = await callOpenApi('/v2/media-images/prepare', {
    method: 'POST',
    token,
    body: {
      file_name: fileName,
      file_size: file.buffer.length,
      content_type: file.contentType,
      md5: file.md5,
      sha1: file.sha1,
    },
    log,
  })
  if (!prep.ok || !prep.json?.presigned_url) {
    throw new Error(
      `申请素材上传失败：err_code=${prep.json?.err_code ?? '-'} ${prep.json?.message ?? (prep.errors || []).join('; ')}`,
    )
  }

  const put = await fetch(prep.json.presigned_url, {
    method: 'PUT',
    headers: { 'Content-Type': file.contentType },
    body: file.buffer,
    signal: AbortSignal.timeout(30_000),
  })
  if (!put.ok) throw new Error(`上传素材失败：HTTP ${put.status}`)

  const etag = (put.headers.get('etag') || '').replace(/"/g, '').toLowerCase()
  let complete = await callOpenApi('/v2/media-images/complete', {
    method: 'POST',
    token,
    body: { upload_id: prep.json.upload_id, md5: etag || file.md5 },
    log,
  })
  // 极少数情况下 COS 的 ETag 不是对象 MD5：退回本地计算的 md5 再试一次
  if (!complete.ok && complete.json?.err_code === 40035003 && etag && etag !== file.md5) {
    log('[media] ETag 与本地 MD5 不一致，改用本地 MD5 重试 complete')
    complete = await callOpenApi('/v2/media-images/complete', {
      method: 'POST',
      token,
      body: { upload_id: prep.json.upload_id, md5: file.md5 },
      log,
    })
  }
  if (!complete.ok || !complete.json?.url) {
    throw new Error(
      `完成素材上传失败：err_code=${complete.json?.err_code ?? '-'} ${complete.json?.message ?? (complete.errors || []).join('; ')}`,
    )
  }

  log(
    `[media] 已上传素材 ${fileName}（${(file.buffer.length / 1024).toFixed(0)}KB，` +
      `image_id=${complete.json.image_id ?? '-'}）`,
  )
  return {
    url: complete.json.url,
    imageID: complete.json.image_id,
    width,
    height,
    uploaded: true,
  }
}
