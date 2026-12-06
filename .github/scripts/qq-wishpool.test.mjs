#!/usr/bin/env node
/**
 * qq-wishpool 的零依赖单元测试：node --test .github/scripts/qq-wishpool.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_FIELD_NAMES,
  buildExposureMarkdown,
  buildExposurePlain,
  exposureCandidates,
  fitImageBox,
  loadWishPool,
  markdownToPlain,
  pickExposure,
  pickRowImage,
  recordOrderKey,
  shanghaiDayIndex,
  slotIndex,
  stableOrder,
} from './qq-wishpool.mjs'

function makeRows(n) {
  return Array.from({ length: n }, (_, i) => ({
    recordID: `r${String(i).padStart(3, '0')}`,
    category: i % 2 === 0 ? '复刻' : '同人原创',
    name: `娃${i}`,
    count: 100 - i,
  }))
}

test('stableOrder 与输入顺序无关', () => {
  const rows = makeRows(20)
  const a = stableOrder(rows).map((r) => r.recordID)
  const b = stableOrder([...rows].reverse()).map((r) => r.recordID)
  const c = stableOrder([...rows].sort((x, y) => x.name.localeCompare(y.name))).map((r) => r.recordID)
  assert.deepEqual(a, b)
  assert.deepEqual(a, c)
})

test('新增条目不改变已有条目的相对顺序', () => {
  const base = makeRows(20)
  const order1 = stableOrder(base).map((r) => r.recordID)
  const grown = [...base, ...makeRows(30).slice(20)]
  const order2 = stableOrder(grown)
    .map((r) => r.recordID)
    .filter((id) => order1.includes(id))
  assert.deepEqual(order2, order1)
})

test('recordOrderKey 稳定且只依赖 recordID', () => {
  assert.equal(recordOrderKey('rABC'), recordOrderKey('rABC'))
  assert.notEqual(recordOrderKey('rABC'), recordOrderKey('rABD'))
})

test('N 个 slot 恰好覆盖全部候选，每条一次', () => {
  const candidates = makeRows(33)
  const picked = new Set()
  for (let slot = 0; slot < candidates.length; slot += 1) {
    picked.add(pickExposure(candidates, { slot }).row.recordID)
  }
  assert.equal(picked.size, candidates.length)
})

test('同一个 slot 结果稳定（重跑不换人）', () => {
  const candidates = makeRows(33)
  const a = pickExposure(candidates, { slot: 12345 })
  const b = pickExposure([...candidates].reverse(), { slot: 12345 })
  assert.equal(a.row.recordID, b.row.recordID)
  assert.equal(a.index, b.index)
})

test('exposureCandidates 剔除每个分区前三', () => {
  const rows = makeRows(10)
  const ranked = [
    { category: '复刻', total: 5, top: rows.filter((r) => r.category === '复刻').slice(0, 3) },
    { category: '同人原创', total: 5, top: rows.filter((r) => r.category === '同人原创').slice(0, 3) },
  ]
  const candidates = exposureCandidates(rows, ranked)
  const excluded = new Set(ranked.flatMap((g) => g.top.map((r) => r.recordID)))
  assert.equal(candidates.length, 4)
  for (const row of candidates) assert.ok(!excluded.has(row.recordID))
})

test('slotIndex：上海日期 + 三次提醒的槽位', () => {
  const day = shanghaiDayIndex(new Date('2026-12-06T16:00:00Z')) // 2026-12-07 00:00 上海
  assert.equal(day, Date.UTC(2026, 11, 7) / 86_400_000)
  assert.equal(slotIndex({ mode: 'day', date: new Date('2026-12-06T16:00:00Z') }), day)
  assert.equal(slotIndex({ mode: 'run', date: new Date('2026-12-07T01:24:00Z') }), day * 3 + 0) // 09:24
  assert.equal(slotIndex({ mode: 'run', date: new Date('2026-12-07T07:47:00Z') }), day * 3 + 1) // 15:47
  assert.equal(slotIndex({ mode: 'run', date: new Date('2026-12-07T12:23:00Z') }), day * 3 + 2) // 20:23
  assert.equal(slotIndex({ mode: 'run', explicit: 123, date: new Date() }), 123)
  // 外部 cron 传每日 slot 总数 + 当前编号
  assert.equal(slotIndex({ mode: 'run', date: new Date('2026-12-06T16:00:00Z'), slotsPerDay: 4, slotOfDay: 2 }), day * 4 + 2)
  assert.equal(slotIndex({ mode: 'run', date: new Date('2026-12-06T16:00:00Z'), slotsPerDay: 3, slotOfDay: 2 }), day * 3 + 2)
  assert.equal(slotIndex({ mode: 'run', date: new Date('2026-12-06T16:00:00Z'), slotsPerDay: 1 }), day)
  assert.throws(() => slotIndex({ mode: 'run', date: new Date('2026-12-06T16:00:00Z'), slotsPerDay: 4 }), /slot-index/)
  assert.throws(() => slotIndex({ mode: 'run', date: new Date('2026-12-06T16:00:00Z'), slotsPerDay: 4, slotOfDay: 4 }), /0~3/)
  assert.throws(() => slotIndex({ mode: 'run', date: new Date('2026-12-06T16:00:00Z'), slotsPerDay: 0 }), /正整数/)
})

test('pickRowImage 只取第一张图片', () => {
  assert.deepEqual(
    pickRowImage({ images: [{ imageUrl: 'https://x/a.png', width: 1, height: 2, title: 'A' }, { imageUrl: 'https://x/b.png' }] }),
    { url: 'https://x/a.png', width: 1, height: 2, title: 'A' },
  )
  // 第一张没有 imageUrl 时不再往后找，直接不带图
  assert.equal(pickRowImage({ images: [{ title: '坏图' }, { imageUrl: 'https://x/b.png' }] }), null)
  assert.deepEqual(pickRowImage({ images: ['https://x/a.png'] }), { url: 'https://x/a.png' })
  assert.equal(pickRowImage({ images: [] }), null)
})

test('fitImageBox 等比缩放且不放大', () => {
  assert.deepEqual(fitImageBox(1080, 1637), { width: 211, height: 320 })
  assert.deepEqual(fitImageBox(100, 100), { width: 100, height: 100 })
  assert.equal(fitImageBox(0, 100), null)
  assert.equal(fitImageBox(undefined, 100), null)
})

test('buildExposureMarkdown 带图/不带图', () => {
  const row = { recordID: 'r1', name: '40cm花园多惠', category: '复刻', count: 29 }
  const withImage = buildExposureMarkdown(row, {
    imageUrl: 'qqbot-media://image/v1/xxx',
    width: 1080,
    height: 1637,
  })
  assert.match(withImage, /^## 许愿池青睐之光\n\n!\[40cm花园多惠 #211px #320px\]\(qqbot-media:\/\/image\/v1\/xxx\)\n\n\*\*40cm花园多惠\*\*\n复刻 · 29 人想要$/)
  const without = buildExposureMarkdown(row, { imageUrl: null })
  assert.ok(!without.includes('!['))
  assert.match(without, /\*\*40cm花园多惠\*\*/)
  assert.equal(buildExposurePlain(row), '随机曝光：40cm花园多惠（复刻，29 人想要）')
})

test('markdownToPlain 去掉图片、转换链接', () => {
  const md = [
    '## 许愿池青睐之光',
    '',
    '![图 #10px #10px](qqbot-media://image/v1/x)',
    '',
    '**娃A**',
    '复刻 · 3 人想要',
    '',
    '[打开许愿池](https://docs.qq.com/smartsheet/abc?tab=def)',
  ].join('\n')
  const plain = markdownToPlain(md)
  assert.ok(!plain.includes('!['))
  assert.ok(!plain.includes('## '))
  assert.ok(plain.includes('打开许愿池 https://docs.qq.com/smartsheet/abc?tab=def'))
  assert.ok(plain.includes('娃A'))
})

test('loadWishPool 归一化、过滤与排序（不调网络）', async () => {
  const fields = [
    { fieldID: 'f1', fieldTitle: '类别' },
    { fieldID: 'f2', fieldTitle: '娃名' },
    { fieldID: 'f3', fieldTitle: '+1 我也想要！' },
    { fieldID: 'f4', fieldTitle: '总想要人数' },
    { fieldID: 'f5', fieldTitle: '状态通知' },
    { fieldID: 'f6', fieldTitle: '图片' },
  ]
  const records = [
    {
      recordID: 'r1',
      values: {
        类别: [{ type: 'text', text: '复刻' }],
        娃名: [{ type: 'text', text: '娃A' }],
        '+1 我也想要！': [{ userId: 'u1' }, { userId: 'u2' }],
        状态通知: [{ type: 'text', text: '' }],
        图片: [{ imageUrl: 'https://docimg1.docs.qq.com/image/a.png', width: 100, height: 200 }],
      },
    },
    {
      recordID: 'r2',
      values: {
        类别: [{ type: 'text', text: '复刻' }],
        娃名: [{ type: 'text', text: '娃B' }],
        '+1 我也想要！': [{ userId: 'u1' }],
      },
    },
    {
      recordID: 'r3',
      values: {
        类别: [{ type: 'text', text: '复刻' }],
        娃名: [{ type: 'text', text: '娃C' }],
        '+1 我也想要！': [{ userId: 'u1' }, { userId: 'u2' }, { userId: 'u3' }],
        状态通知: [{ type: 'text', text: '已立项' }],
      },
    },
    {
      recordID: 'r4',
      values: {
        类别: [{ type: 'text', text: '同人原创' }],
        娃名: [],
        '+1 我也想要！': [],
      },
    },
    {
      recordID: 'r5',
      values: {
        类别: [],
        娃名: [{ type: 'text', text: '娃E' }],
        '+1 我也想要！': [],
      },
    },
  ]

  const pool = await loadWishPool(
    {},
    {
      fieldNames: DEFAULT_FIELD_NAMES,
      topN: 1,
      fields,
      records,
      total: records.length,
      tag: 'test',
      log: () => {},
    },
  )
  assert.equal(pool.rows.length, 2) // r3 已立项、r4 无娃名、r5 无类别
  assert.equal(pool.stats.skippedEstablished, 1)
  assert.equal(pool.stats.skippedEmptyName, 1)
  assert.equal(pool.stats.skippedNoCategory, 1)
  assert.equal(pool.rows[0].count, 3) // u1/u2 + 创建人
  assert.equal(pool.rows[0].images.length, 1)
  assert.equal(pool.ranked.length, 1)
  assert.equal(pool.ranked[0].category, '复刻')
  assert.equal(pool.ranked[0].top[0].recordID, 'r1')
  assert.deepEqual(exposureCandidates(pool.rows, pool.ranked).map((r) => r.recordID), ['r2'])
})
