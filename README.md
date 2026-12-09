# QQ文档-QQ群消息自动化

## 一期需求：许愿池定时提醒
**基于 GitHub Actions，定时向多个 QQ 群发送许愿池提醒**。默认用 Markdown，并额外带一条
「随机曝光」条目（含图片），让每个条目都有被看到的机会；算法与图片链路见下文「随机曝光（Markdown + 图片）」。

参考 https://github.com/Aik358/dsh-auto-memory 中 /.github/workflows/group-digest.yml 和 .github/scripts/group-digest.mjs ，
在其基础上扩展了读表、随机轮转和 QQ 素材库图片。
QQ_BOT_APP_ID 和 QQ_BOT_APP_SECRET 已经写入本地 ../env-secrets.sh 或 github secrets 中。

所需的群 openid 需要先用 .github/scripts/qq-capture-openid.mjs 抓取。

官方 API 参考文档：
- 获取access_token： https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html
- API 调用指南： https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html
- 发送群聊消息： https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html
- Markdown 消息： https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/markdown.html
- 素材管理： https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/material-management.html

消息形态（随机条目每条提醒不同；没有图片的条目会省略图片行）：
```markdown
## 许愿池青睐之光

![40cm 广町七深 #240px #255px](qqbot-media://image/v1/...)

**40cm 广町七深**
复刻 · 6 人想要

许愿池：可以在这里许愿想要的娃，想要人数多的娃会优先推动饼饼立项开团。
[打开许愿池](https://docs.qq.com/smartsheet/{{QQ_DOC_FILE_ID}}?tab={{QQ_DOC_SHEET_ID}}&viewId=vQSJ4P)
```


## 二期需求：许愿池自动结算

**基于一期需求，添加自动查询处理特定腾讯文档智能表中的信息**。

使用腾讯文档官方API获取 https://docs.qq.com/smartsheet/{{QQ_DOC_FILE_ID}}?tab={{QQ_DOC_SHEET_ID}}&viewId=vQSJ4P 这个 sheet 中的所有记录信息。
然后按照 "类别" 一列分组，基于"总想要人数"一列排序，获取每组的前3条记录信息。
将每组的信息拼成一个字符串，附加上文档链接本身，发送到QQ群。

官方 API 参考文档，由于没有现成的脚本或者封装，你应该需要自己写脚本：
- 在线智能表-概念介绍：https://docs.qq.com/open/document/app/openapi/v2/smartsheet/common/concept.html#fileid
- 在线智能表-记录接口-查询记录：https://docs.qq.com/open/document/app/openapi/v2/smartsheet/record/get_records.html
- 在线智能表-字段接口-查询字段：https://docs.qq.com/open/document/app/openapi/v2/smartsheet/field/get_fields.html


⚠注意腾讯文档免费版每日API查询次数限制每日20000次，调试时注意频控。

消息文本：
```
今日许愿池结算：
${类别1}：
🥇${娃名1}: ${总想要人数1}人
🥈${娃名2}: ${总想要人数2}人
🥉${娃名3}: ${总想要人数3}人

${类别2}：
🥇${娃名4}: ${总想要人数4}人
🥈${娃名5}: ${总想要人数5}人
🥉${娃名6}: ${总想要人数6}人

许愿池：可以在这里许愿想要的娃，想要人数多的娃会优先推动饼饼立项开团。
https://docs.qq.com/smartsheet/{{QQ_DOC_FILE_ID}}?tab={{QQ_DOC_SHEET_ID}}&viewId=vQSJ4P
```

---

# 实现说明

零依赖（Node ≥ 22 自带 `fetch` / `WebSocket`，不需要 `npm install`）。

## 目录结构

```
.github/
├── messages/
│   ├── xuyuanchi-reminder.md       一期 Markdown 模板（{{RANDOM_BODY}} + 文档链接占位符）
│   ├── xuyuanchi-reminder.txt      一期纯文本兜底/覆盖文案（--no-random 或降级时用）
│   └── xuyuanchi-settle.txt        二期结算文案模板（{{SETTLE_BODY}} + 文档链接占位符）
├── scripts/
│   ├── qq-bot-api.mjs              共享封装：access_token / 网关 / 发文本与 Markdown / 群信息 / env 文件解析
│   ├── qq-broadcast.mjs            共享封装：群列表解析 / 群名查询 / 主动推送预检 / 逐群广播 / Markdown 降级
│   ├── qq-doc-smartsheet.mjs       共享封装：腾讯文档智能表字段、记录查询（含 fileID 转换、翻页）
│   ├── qq-wishpool.mjs             共享封装：许愿池归一化 / 分区排序 / 无状态随机曝光轮转
│   ├── qq-media-image.mjs          共享封装：腾讯文档图片 → QQ 素材库（qqbot-media://）
│   ├── qq-capture-openid.mjs       一次性：抓群 group_openid（WebSocket 监听群事件）
│   ├── qq-check-env.mjs            环境自检，可 --send-test 实测发送
│   ├── group-digest.mjs            一期：拉许愿池 → 随机曝光 + Markdown 提醒
│   └── group-settle.mjs            二期：拉智能表 → 分组排序 → 发送结算文案（纯文本）
├── workflows/
│   ├── group-digest.yml            一期定时任务
│   ├── group-settle.yml            二期定时任务
│   ├── doc-token-reminder.yml      腾讯文档 token 到期提醒（定时）
│   └── keepalive.yml               保活：定时向 keepalive 分支推空提交
└── messages/
```

根目录的 [wechat-notify.py](wechat-notify.py)：腾讯文档 access_token 到期检测 + Server酱微信提醒。

## 一、抓取群 openid（一次性，本机执行）

`group_openid` 只在群内有事件时才下发（如有人 @机器人、机器人被拉进群），开放平台控制台不展示，所以要监听一次网关：

```bash
# 本机（Node ≥ 22）；--env-file 会读取 ../env-secrets.sh，不覆盖已有环境变量
node .github/scripts/qq-capture-openid.mjs --env-file ../env-secrets.sh --out .local/qq-openids.json

# 或者显式传凭据
QQ_BOT_APP_ID=xxx QQ_BOT_APP_SECRET=xxx node .github/scripts/qq-capture-openid.mjs
```

然后在**每个**目标群里发一条「@机器人 任意内容」（机器人刚进群的话会收到 `GROUP_ADD_ROBOT`，无需 @）。
脚本会自动去重、查询并打印群名，结束时输出可直接粘贴的一行 `QQ_GROUP_OPENID=openid1,openid2,...`。
默认最长监听 900s，抓到群后 240s 没有新群自动结束；`--expect N` 可抓够 N 个就退出。
分批抓群时加 `--merge .local/qq-openids.json` 把之前的结果并进来、`--out` 写回同一文件，就能累积成完整清单。

环境自检（可选，`--send-test` 会真的发一条到已配置的群）：

```bash
node .github/scripts/qq-check-env.mjs --env-file ../env-secrets.sh
node .github/scripts/qq-check-env.mjs --env-file ../env-secrets.sh --send-test "联调测试"
```

## 二、一期：许愿池定时提醒

### 仓库 Secrets

> 仓库是公开的，所以**文档链接不落明文**：模板里用 `{{QQ_DOC_FILE_ID}}` / `{{QQ_DOC_SHEET_ID}}` 占位，
> 运行时由 Secrets 注入；Actions 日志里也会把这两个值、以及 `qqbot-media://` 引用打码
> （拼出来的 URL 本身不是 secret，不会被自动隐藏）。

Settings → Secrets and variables → Actions → **Secrets**：

| Name | 说明 |
| --- | --- |
| `QQ_BOT_APP_ID` | 机器人 AppID |
| `QQ_BOT_APP_SECRET` | 机器人 AppSecret |
| `QQ_GROUP_OPENID` | 群 openid，多个群用英文逗号分隔，例如 `A1B2...,C3D4...` |
| `QQ_DOC_FILE_ID` | 腾讯文档智能表 fileId（拼文档链接用） |
| `QQ_DOC_SHEET_ID` | 智能表 sheetId（拼文档链接用） |
| `QQ_DOC_ACCESS_TOKEN` | 腾讯文档 OAuth2 access_token（随机条目/图片需要；二期也用） |
| `QQ_DOC_CLIENT_ID` | 腾讯文档应用 Client-Id |
| `QQ_DOC_OPEN_ID` | 授权用户 Open-Id |

一期现在也会读表（随机条目），所以二期那三个文档凭据也要配。没配/过期时提醒仍会发，但会降级为纯文本，
并让 Actions 变红（退出码 1）提醒去补配置。

### 文案与链接占位符

- 默认文案在 [.github/messages/xuyuanchi-reminder.md](.github/messages/xuyuanchi-reminder.md)：
  `{{RANDOM_BODY}}` 由脚本填入随机条目；文档链接不再写进正文，而是由消息底部的跳转按钮携带。
- [.github/messages/xuyuanchi-reminder.txt](.github/messages/xuyuanchi-reminder.txt) 是纯文本兜底：
  `--no-random`、`--text` / `--text-file` 覆盖、以及随机条目生成失败时用；它仍使用
  `{{QQ_DOC_FILE_ID}}` / `{{QQ_DOC_SHEET_ID}}` 占位符。
- 支持 `{{变量名}}` 占位符，运行时从环境变量/Secrets 取值；**缺变量会直接报错退出**，不会把半截链接发出去。
- 按钮 URL 的 `viewId` 默认 `vQSJ4P`，可用 `QQ_DOC_VIEW_ID` 覆盖；纯文本模板里仍写死 `vQSJ4P`，如需完全一致请同时改模板。
- 公开仓库的 Actions 日志默认对 file/sheet id、`qqbot-media://` 引用打码；本地跑默认显示全文，可用 `--show-text` 强制显示。

可选 **Variables**：`QQ_API_BASE`（默认 `https://api.bot.qq.com`）、`QQ_DOC_API_BASE`（默认 `https://docs.qq.com`）。

### 随机曝光（Markdown + 图片）

默认每天 3 次提醒各带一条「随机曝光」：从许愿池的**全部有效记录**里（只剔除已立项/空名/无类别）按 `recordID` 稳定哈希排序、
按 slot 轮转选一条，配一张 QQ 素材库图片。每日 slot 总数和当前 slot 编号都可以由外部 cron 传参，
调整次数不用改代码。消息形态：

```markdown
## 许愿池青睐之光

![40cm 广町七深 #240px #255px](qqbot-media://image/v1/...)

**40cm 广町七深**
复刻 · 6 人想要

许愿池：可以在这里许愿想要的娃，想要人数多的娃会优先推动饼饼立项开团。
（消息底部附带「打开许愿池」跳转按钮，不在正文里放链接）
```

#### 为什么不是「全表等概率随机」

`Math.random()` 实现最简单、也不需要状态，但它是独立同分布：没有覆盖保证，条目一多就有长尾。
以 39 条有效记录、全表候选、1 条/天为例：

| 方案 | 平均最长间隔 | 95 分位最长间隔 | 90 天覆盖率 |
| --- | --- | --- | --- |
| 等概率抽样 | 109 天 | 183 天 | 90.4% |
| 稳定哈希 + 轮转 | 39 天 | 39 天 | 100% |
| 等概率 + 候选集每天变动 | 154.6 天 | 364 天 | 87.2% |
| 轮转 + 候选集每天变动 | 128.9 天 | 347 天 | 96.2% |

（模拟 2000 次；轮转方案在候选集稳定时每条恰好每 N 个 slot 出现一次。）

#### 轮转算法

```
候选集 = 有效记录（仅剔除已立项/空名/无类别）
排序键 = SHA-256("wishpool:v1:" + recordID) 前 16 个 hex 字符
order  = 候选集按排序键升序
slot   = 上海日期序号 * slotsPerDay + slotIndex
选中   = order[slot mod N]
```

- `slotsPerDay` 默认 3，`slotIndex` 从 0 开始；默认不传 `slotIndex` 时按 `09:24 / 15:47 / 20:23 → 0 / 1 / 2` 推断。
- 外部 cron 可以传 `slots_per_day` / `slot_index`，例如每天 4 次：第 1 次传 `slot_index=0`，第 4 次传 `slot_index=3`。
- 不同天始终用 `上海日期序号 * slotsPerDay` 区分；同一天的不同 slot 用 `slotIndex` 区分。
- 修改 `slotsPerDay` 会让 slot 发生一次相位跳变（某些条目可能提前/延后出现），建议跨天调整。

- `--slots-per-day N --slot-index K`：外部触发用；`slot = 上海日期序号 * N + K`。当前约 40 条候选、每天 4 次约 10 天轮完。
- `--slot day`：每天 1 条（多次提醒重复），约 40 条约 40 天轮完。
- `--slot 123`：手动指定绝对 slot（补发/调试）；不能和 `--slots-per-day` / `--slot-index` 同时用。
- 新条目按哈希插入，不打断已有条目的相对顺序；表格行顺序怎么改都不影响。
- 同一个 slot 内重跑结果确定且相同，不会因 Actions 重试换一条。
- **零持久状态**：不写文件、不用 Actions cache、不往文档里加隐藏列；代价是做不到严格「最久未曝光优先」。
  真要做 LRU 得存 `lastShownAt`，会引入 repo 写权限/cache 失效/并发回滚等成本，当前每天几次的频率不值得。
- 候选与二期结算共用同一套过滤（已立项、空娃名、无类别）和人数口径；**不再剔除榜单前三**——结算只发文字，前三也没有图片渠道，放进随机池也是公平的一部分。

#### 图片：不要直接用腾讯文档 imageUrl

- `imageUrl` 是「临时链接，有效期 24 小时」；实测 `docimg*.docs.qq.com` 有防盗链：
  不带 `Referer: https://docs.qq.com/` 返回 **403**，带上才 200。
- QQ 平台转存图片时不会带这个 Referer，实测直接发直链返回 **`40034141 图片转存失败`**
  （开启 `force_verify_image_resource` 时整条消息不发送）。
- 所以脚本改为：带 Referer 下载 → `POST /v2/media-images/prepare` → `PUT` 预签名 URL →
  `POST /v2/media-images/complete` → Markdown 引用 `qqbot-media://image/v1/...`。
  群里看不到文档原图 URL；素材 90 天滑动有效、按「recordID + 内容 md5」复用；
  单机器人 100 张上限，接近上限会清理最旧的 `wishpool-` 素材（已发送消息不受影响）；
  单图 10MB，支持 png/jpeg/gif/webp。
- 一条记录有多张图时**只取图片数组第一张**，不会上传/发送多张；第一张没有 `imageUrl` 时就不带图。
- 图片处理失败只影响图，不影响文字；没有图片的条目会发纯文字 Markdown。

关于敏感信息：`imageUrl` 不携带 `access_token` / `fileID` / `sheetID` / 签名，不是文档访问凭证；
但它本身是一张图的半公开临时直链（24h 内带 Referer 可取），所以**不把它写进群消息**，只在本机/Actions 内部下载。

#### 跳转按钮

消息用 `msg_type=2`，在 `keyboard` 里挂一个跳转按钮：

```json
{
  "keyboard": {
    "content": {
      "rows": [{
        "buttons": [{
          "id": "wish_pool",
          "render_data": { "label": "打开许愿池", "style": 1 },
          "action": {
            "type": 0,
            "permission": { "type": 2 },
            "data": "https://docs.qq.com/smartsheet/...&recordId=rXXXX",
            "unsupport_tips": "当前 QQ 版本不支持跳转按钮，请升级"
          }
        }]
      }]
    }
  }
}
```

- `action.type=0` 是跳转按钮，`data` 为目标 URL；`permission.type=2` 表示所有人可点。
- `render_data.label` 最多 10 个字符，这里用「打开许愿池」。
- URL 里带 `recordId=<当前曝光条目>`，点按钮会直接落到这一条；也可以只打开表格默认视图。
- 按钮只挂在 Markdown 消息上；纯文本降级时没有按钮，脚本会在文末补上「打开许愿池：<链接>」。
- 键盘参数被平台拒绝时（`304061` / `305007` / `40034029` 等）会自动降级为纯文本重发。

#### 开关与降级

- `--no-random`：不添加随机条目，保持旧版纯文本提醒；workflow 输入 `random=false`。
- `--no-image`：Markdown 但不带图。
- `--image-source url`：直接用文档直链（仅用于验证 `40034141`，不建议生产）。
- `--print-random`：打印候选数、slot、轮转位置和完整轮转顺序。
- `--verify-image`：图片转存失败时让整条消息失败（默认 false，图片失败不影响文字）。
- 降级链：文档接口/token 失败 → 旧纯文本提醒 + 退出码 1；图片失败 → 不带图；
  Markdown 被平台拒绝（模板/URL/图片等错误码）→ 同一内容转纯文本重发；候选为空 → 旧纯文本。

### 触发方式（外部定时器 cron-job.org）

**GitHub 原生 `schedule` 已弃用**：自 2026-08 起大面积延迟甚至不触发，本仓库实测：

- 11-21～11-22：每个 cron 都晚到 6h13m–7h55m（`created_at == run_started_at`，延迟全在调度器排队，不是 runner 慢）；
- 11-23 改成「提前 7h」后，全天 5 个时间点 **0 次触发**（Actions 里连一条运行记录都没有）。

所以 `group-digest` / `group-settle` / `doc-token-reminder` 三份 workflow **不再写 `schedule`**，改为
「外部定时器准点 `POST .../actions/workflows/<file>/dispatches` → 触发 `workflow_dispatch`」，
实测 dispatch 后 11 秒内跑完。`keepalive.yml` 仍用 `schedule`（5 天一次，延迟无影响）。

| 目标（北京时间） | 触发哪个 workflow |
| --- | --- |
| 09:24 / 15:47 / 20:23 | `group-digest.yml` |
| 22:14 | `group-settle.yml` |
| 10:12 | `doc-token-reminder.yml` |

#### 1. 建 fine-grained PAT

GitHub → Settings → Developer settings → **Fine-grained tokens** → Generate new token：

| 字段 | 值 |
| --- | --- |
| Token name | `cron-dispatch-qq-doc` |
| Expiration | 90 days（到期前换新，否则外部触发会 401） |
| Resource owner | `penglb3` |
| Repository access | Only select repositories → 只勾 `qq-doc-group-automation` |
| Permissions | Repository permissions → **Actions: Read and write**（其余保持 No access） |

生成后复制 `github_pat_...`（只显示一次）。

#### 2. cron-job.org 建 5 个 job

先 **Settings → Time zone 设为 `Asia/Shanghai`**，否则下面填的时间会按 UTC 解释。

每个 job 填这几个字段（Menu → Cronjobs → Create cronjob）：

| 字段 | 值 |
| --- | --- |
| Title | 例：`qq-digest-0924` |
| URL | `https://api.github.com/repos/penglb3/qq-doc-group-automation/actions/workflows/group-digest.yml/dispatches` |
| Request method | `POST` |
| Headers | `Authorization: Bearer github_pat_xxx`、`Accept: application/vnd.github+json`、`Content-Type: application/json` |
| Request body | `{"ref":"main"}` |
| Schedule | Every day at `09:24` |

按表建 5 个，只改 **Title / URL 里的文件名 / 执行时间**：

| 时间 | workflow 文件名 |
| --- | --- |
| 09:24 / 15:47 / 20:23 | `group-digest.yml` |
| 22:14 | `group-settle.yml` |
| 10:12 | `doc-token-reminder.yml` |

#### 3. 验证与排错

建完点 **TEST RUN**（或等下一个时间点），然后本地确认：

```bash
gh run list -R penglb3/qq-doc-group-automation --event workflow_dispatch --limit 5
```

- **401**：PAT 写错 / 已过期 → 重新生成。
- **403**：PAT 没给 `Actions: write`，或没勾选该仓库。
- **404**：workflow 文件名写错（大小写敏感）。
- **422**：`ref` 写错，必须是 `main`。
- **返回 200/204 但 Actions 没跑**：URL 用错了，`/actions/workflows/<file>/dispatches` 是 workflow 派发；
  写成 `/repos/{owner}/{repo}/dispatches` 是 `repository_dispatch`，本仓库没监听它。

#### 回滚

GitHub 调度恢复后想回到纯 GitHub：把 `schedule` 加回三份 workflow（时间 = 目标北京时间 − 8h，例如 09:24 → `24 1 * * *`），
并停用 cron-job 的 job；两者同时存在会重复发消息。

注意事项：

- `workflow_dispatch` 触发的是 **`ref` 指定分支**上的工作流（本文用 `main`），所以改动要先合并/推送到 `main`。
- 同一个时间点不要配重复 job，本实现没有跨运行的去重状态，重复触发会重复发消息。
- 外部触发只负责「准点开始」，消息内容和数据口径不受影响（脚本不依赖运行时刻）。

### 外部 cron 传入每日 slot 数

`cron-job.org` 的 Request body 可以直接带 `inputs`，不需要改代码。以每天 4 次为例：

| 当日第几次 | Request body |
| --- | --- |
| 第 1 次 | `{"ref":"main","inputs":{"slots_per_day":"4","slot_index":"0"}}` |
| 第 2 次 | `{"ref":"main","inputs":{"slots_per_day":"4","slot_index":"1"}}` |
| 第 3 次 | `{"ref":"main","inputs":{"slots_per_day":"4","slot_index":"2"}}` |
| 第 4 次 | `{"ref":"main","inputs":{"slots_per_day":"4","slot_index":"3"}}` |

- `slots_per_day=1` 可省略 `slot_index`（固定 0）；其他非 3 的值必须一起传 `slot_index`，否则脚本会直接报错退出（不会静默用 3）。`slot_index >= slots_per_day` 也会报错。
- 不传这两个参数 = 旧的 3 槽行为（按 09:24 / 15:47 / 20:23 推断）。
- 这两个参数只影响随机条目的 slot，不影响发送时间、群筛选和文案。

### 通知阈值（按群人数筛选）

群规模差距大时（比如 2000 人 vs 300 人），可以让「小群少收、大群多收」：脚本会查
`GET /v2/groups/{group_openid}/info` 的 `group_member_num`，低于阈值的群直接跳过（不算失败，退出码仍为 0）。

- 入口：`--min-members N` / 环境变量 `MIN_MEMBERS` / workflow_dispatch 输入 `min_members`
- `N = 0` 或留空 = 不限制
- 查不到人数（接口失败/无该字段）时按「不限制」处理并打 warning——宁可多打扰一次，也不漏掉大群
- 阈值对**一次运行里的所有群**生效，所以「不同人数不同次数」的做法是：给不同时间点的 cron-job 传不同阈值

当前群规模（2026-12-07 实测）：

| 群名 | 人数 |
| --- | --- |
| bad sob company | 1982 |
| bsc第二帝国 | 313 |
| BSC游戏/文字和聊天类 | 25 |

例：小群每天只收 1 次提醒、大群照常 3 次——只改 cron-job 的 body：

| 时间 | Request body | 谁收到 |
| --- | --- | --- |
| 09:24 | `{"ref":"main"}` | 全部 3 个群 |
| 15:47 | `{"ref":"main","inputs":{"min_members":"500"}}` | 只有 1984 人的群 |
| 20:23 | `{"ref":"main","inputs":{"min_members":"500"}}` | 只有 1984 人的群 |
| 22:14（结算） | 同上，按需加 | — |

阈值按需调，不用改代码；比如想让「300 人也算大群」，把 `500` 改成 `300` 即可。

查每个群当前人数（只打印、不发消息）：

```bash
node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh --dry-run --min-members 1
```

注意：传非法值（如 `5oo`、负数）会直接报错退出，不会静默当成 0。

### 本地验证

```bash
# 只打印不发（会读表、选随机条目；dry-run 不上传图片，用占位符预览排版）
node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh --dry-run

# 看随机选择细节：候选数 / slot / 轮转位置 / 完整轮转顺序
node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh --dry-run --print-random

# 关闭随机条目，回到旧版纯文本提醒
node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh --dry-run --no-random

# 只看阈值效果（500 人以下的群会被跳过）
node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh --dry-run --min-members 500

# 真实发送（群列表取 QQ_GROUP_OPENID，缺省时回退读 .local/qq-openids.json）
node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh

# 只发指定群 / 临时纯文本文案
node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh --group EEE7... --text "测试"

# 验证腾讯文档直链确实不行（预期 40034141，失败时不会发出消息）
node .github/scripts/group-digest.mjs --env-file ../env-secrets.sh --group EEE7... --image-source url --verify-image

# 零依赖单元测试：排序稳定性、N 天全覆盖、slot、图片尺寸、Markdown 降级
node --test .github/scripts/qq-wishpool.test.mjs
```

### 平台限制（2026-11 官方文档）

- 主动消息频控：Bot 维度 60 qpm（企业/个人身份证认证）或 30 qpm（未认证）；单个群 20 qpm、每群每天最多接收 1000 条。
- 被动回复（带 `msg_id`）：有效期 60 分钟，每条消息最多回复 5 次；机器人账号的管理员是群主/管理员时 50 次。
- 文本消息含 URL 一般可用（已在真实群验证 `docs.qq.com` 链接可发）；若遇到 `40054010 不允许发送URL` 需要换文案形式。
- 群聊 Markdown（`msg_type=2`）已对所有机器人开放，无需模板；图片用 `![说明 #宽px #高px](url)`。
  Markdown 里的图片必须公网可访问，或先用 `qqbot-media://` 上传到素材库；平台会下载转存。
- 内联键盘（`keyboard`）挂在 Markdown 消息上；按钮 `label` ≤10 字符，跳转按钮 `action.type=0`、`data=URL`；键盘错误会降级纯文本。
- 腾讯文档图片直链实测 `40034141 图片转存失败`；本仓库已改为上传 QQ 素材库（见「随机曝光」）。
- 素材库限制：单图 10MB、png/jpeg/gif/webp、单机器人 100 张、90 天滑动有效；脚本会按文件名复用并清理旧素材。
- Markdown 被拒时脚本会按错误码降级为纯文本重发（`304036/40034124/40034141/40054010/...`）；频控/权限类错误不重发。
- 常见错误码：`40034105` 无主动消息权限、`40034101/40054003` 机器人不在群、`40054100` 主动消息超频、`40054005` 消息被去重（脚本会自动换 `msg_seq` 重试）。
- **群主开关（最常见的 40034105）**：新版 QQ 默认关闭机器人的「主动推送」，需要群主/管理员在群内找到机器人 → 资料页右上角设置 → 打开推送开关。
  可用 `GET /v2/groups/{group_openid}/bot_state` 查看 `allow_proactive_msg`；脚本已内置预检，会直接点名哪个群没开（`--no-preflight` 可关）。
- 有群被跳过/失败时脚本返回非 0（Actions 变红提醒）；如果只想在“至少一个群成功”时算通过，加 `--allow-partial`。

## 三、二期：许愿池自动结算

每天北京时间 **22:14** 跑 [group-settle.yml](.github/workflows/group-settle.yml)（由外部定时器触发，见「触发方式」）：拉智能表 → 过滤已立项 → 按「类别」分组 → 按「总想要人数」降序取每组前 3 → 拼文案 → 发到 `QQ_GROUP_OPENID` 里的所有群。

```
今日许愿池结算：
复刻：
🥇40cm花园多惠: 25人
🥈原尺寸 ksm 大趴趴: 13人
🥉40cm 彩彩: 7人

同人原创：
🥇凑友希那17cm花冠娃: 15人
🥈17cm 947: 10人
🥉今井莉莎17cm花冠娃: 10人

许愿池：可以在这里许愿想要的娃，想要人数多的娃会优先推动饼饼立项开团。
https://docs.qq.com/smartsheet/{{QQ_DOC_FILE_ID}}?tab={{QQ_DOC_SHEET_ID}}&viewId=vQSJ4P
```

### 额外需要的 Secrets（二期）

| Name | 说明 |
| --- | --- |
| `QQ_DOC_ACCESS_TOKEN` | 腾讯文档 OAuth2 access_token（**有有效期**，见下方提醒） |
| `QQ_DOC_CLIENT_ID` | 应用 Client-Id |
| `QQ_DOC_OPEN_ID` | 授权用户 Open-Id |
| `SCT_SENDKEY` | Server酱 SendKey（仅 token 到期提醒用） |

`QQ_DOC_FILE_ID` / `QQ_DOC_SHEET_ID` 一期已配，二期复用。

二期的群筛选和一期共用同一套规则（`--min-members` / `min_members`），见「[通知阈值](#通知阈值按群人数筛选)」。

### 接口与数据口径（踩坑记录）

- 链路：`GET /openapi/drive/v2/util/converter?type=2&value=<URL里的ID>` 换成真实 `fileID`（形如 `300000000$xxxx`），
  再 `POST /openapi/smartbook/v2/files/{fileID}/sheets/{sheetID}`，body 为 `{"getFields":{...}}` / `{"getRecords":{...}}`；鉴权是 `Access-Token` / `Client-Id` / `Open-Id` 三个 header，不是 Bearer。
- 记录接口 `limit` **最大 100**，脚本按 `hasMore`/`next` 自动翻页。
- **`总想要人数（含创建人）` 是公式列**（公式为 `COUNTA({取补集}) + 1`，其中 `取补集 = {+1 我也想要！}.FILTER(本行创建人不在其中)`），
  智能表 API **不返回公式值**，所以脚本用 `+1 我也想要！` 的 userId 去重计数 `+ 1（创建人）` 推算；如果以后某行能直接读到公式值则优先用返回值。
  如果某条记录是创建人自己点的 +1，理论口径会比推算值少 1（脚本可用 `--no-count-creator` 改成只数 +1）。
- **已立项的娃会被过滤**：娃名或「状态通知」列命中关键字 `已立项` 就跳过（`--exclude-keyword` 可改、`--keep-established` 可关）。
- 类别按**每组第一名的人数降序**排列；组内按人数降序、同人数保持表内原顺序。
- 归一化/人数口径/分组排序已抽到 [qq-wishpool.mjs](.github/scripts/qq-wishpool.mjs)，二期结算与一期随机曝光共用；重构后结算输出逐字段保持一致。
- 每日 API 配额（免费版 20000 次）：一次结算 ≈ 1 次转换 + 1 次字段 + 1 次记录；一期每次提醒也读一次表（3 次/天），图片首次上传 3 次素材 API、之后按文件名复用只 1 次列表查询，配额仍远低于上限。

### 本地验证

```bash
# 只计算 + 打印，不发消息（会真实读表）
node .github/scripts/group-settle.mjs --env-file ../env-secrets.sh --dry-run

# 看每类前 N 明细、把计算结果落盘
node .github/scripts/group-settle.mjs --env-file ../env-secrets.sh --dry-run --print-table --out-json .local/settle.json

# 结算也只发给大群（500 人以上；规则同一期，见「通知阈值」）
node .github/scripts/group-settle.mjs --env-file ../env-secrets.sh --dry-run --min-members 500

# 真发
node .github/scripts/group-settle.mjs --env-file ../env-secrets.sh
```

### ⚠️ access_token 到期提醒（已有定时任务）

`QQ_DOC_ACCESS_TOKEN` 是 OAuth2 凭证，会过期（当前这支的 JWT `exp` 是 **2026-12-21**）。过期后二期接口返回 `37019 Token 校验失败`。

[doc-token-reminder.yml](.github/workflows/doc-token-reminder.yml) 每天北京时间 **10:12** 跑一次 [wechat-notify.py](wechat-notify.py)（由外部定时器触发，见「触发方式」）：

- 到期日**直接从 token 的 JWT `exp` 解析**，不用手工维护日期（`QQ_DOC_ACCESS_TOKEN_EXPIRE_DATE` 只作兜底）；
- 剩余 ≤ 3 天（或已过期）时推送微信，附带更新步骤；其余时间只打印一行“还早，跳过”；
  （access_token 本身只有 30 天有效期，阈值取 3 天，避免提醒过于频繁）
- 阈值可用 `QQ_DOC_TOKEN_WARN_DAYS` / 手动触发的 `warn_days` 调整，`dry_run` 可先看推送内容。

本地验证（不会真推送）：

```bash
python wechat-notify.py --dry-run                  # 剩余 > 3 天：只打印“还早”
python wechat-notify.py --dry-run --warn-days 400  # 强制走提醒分支，看文案
```

## 四、保活（防止定时任务被自动禁用）

公开仓库如果 **60 天内没有任何提交**，GitHub 会自动禁用所有 `schedule` 触发的 workflow
（Actions 页面会显示 “This scheduled workflow is disabled because there hasn't been activity in this repository for at least 60 days”）。
一期/二期的 daily 运行本身不算“仓库活动”，所以需要保活。

[keepalive.yml](.github/workflows/keepalive.yml) 每 **5 天**（UTC `17 3 */5 * *`，北京 11:17）向专门的 `keepalive` 分支推一个**空提交**：

- 首次运行自动创建 orphan **空树**分支（不含任何文件），之后只在该分支追加空提交，不污染 `main`；
- 用默认 `GITHUB_TOKEN` 推送（`permissions: contents: write`），不会触发其它 workflow；
- 60 天内至少 12 次，偶尔漏跑一次也远不到 60 天阈值。

注意事项：

- 仓库 **Settings → Actions → General → Workflow permissions** 需要允许写，否则 push 会 403；只读的话改成 “Read and write permissions”。
- 合并后建议在 Actions 里手动 **Run workflow** 一次，先把 `keepalive` 分支建出来并确认能 push。
- 保险起见可以加一个仓库 Variable **`KEEPALIVE_BRANCH=main`**：改成就向默认分支推空提交（5 天一个空提交，不动代码），
  避免“GitHub 的仓库活动是否认非默认分支”这种不确定性；确认分支方案有效的话删掉这个 Variable 即可。
- 万一以后还是被禁用，也可以在 Actions 页面点 “Enable workflow” 一键恢复后观察。
