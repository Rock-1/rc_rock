# rc_rock: 内部 HTTP 通知中继服务（MVP）

[![CI](https://github.com/Rock-1/rc_rock/actions/workflows/ci.yml/badge.svg)](https://github.com/Rock-1/rc_rock/actions/workflows/ci.yml)

> 一个"尽可能可靠地把业务系统的通知请求送达外部供应商 API"的内部服务。
>
> 本仓库是一个 MVP，交付重点是**工程判断与取舍**，不是功能完备性。

---

## 0. 这份 README 想传达什么

阅读顺序建议：先看 [§1 我对问题的理解](#1-我对问题的理解) 和 [§2 系统边界](#2-系统边界)，这两节决定了后面所有设计的合理性。然后可以挑 [§5 坏日子叙事](#5-坏日子叙事) 先看——那是我最想让你看到的一节。

配套文档：
- [`AI_USAGE.md`](./AI_USAGE.md) — AI 使用说明（在哪里帮到我 / 哪些建议未采纳 / 哪些是我自己拍板）
- [`docs/RUNBOOK.md`](./docs/RUNBOOK.md) — 运维手册（告警对应的诊断流程、SQL、操作规程），是对 §5 坏日子叙事的操作化版本

---

## 1. 我对问题的理解

### 1.1 这是一个"出站 webhook relay"，不是"消息队列"

需求表面上是"可靠投递"，很容易被滑向"我要做一个消息队列"。但题目关键约束有两条我认为定性了整个系统：

1. **业务方不需要关心外部 API 的返回值**——这意味着 fire-and-forget 是系统前提，不是实现选择
2. **只需确保通知请求能够被稳定、可靠地送达**——"送达"只到 HTTP 2xx 为止，不到业务语义

所以它的本质是：**一个带持久化、重试、隔离能力的出站 HTTP 反向代理**。这是一个远小于通用消息队列的问题空间。我的第一条取舍就是——不假装在做消息队列，也不复用消息队列的概念集。

### 1.2 三个业务场景的异质性

题目给了三个例子，它们的语义诉求差异巨大：

| 场景 | 流量特征 | 一致性要求 | 顺序敏感 | 时效敏感 |
|---|---|---|---|---|
| 广告系统注册通知 | 大 | 弱 | 无 | 有（归因窗口） |
| CRM 订阅状态变更 | 中 | 最终一致 | 无 | 中 |
| 库存变更通知 | 小 | 最终一致 | **有**（同商品） | 中 |

如果对三者采用同一套语义，那一定会在某一场景下过度或欠缺。我的结论：**系统只承诺 at-least-once 投递，不承诺顺序、不承诺时效上限**。库存的顺序要求应由业务方通过"携带版本号/时间戳"自行保障；这不是通知中继该背的锅。这条约束我明确写进对外语义里。

### 1.3 "可靠"到底意味着什么

拆开讲：

- **不丢**：落库先于 ack，崩溃重启不丢任务
- **能送达**：可长时间重试、有退避、不做指数级炸裂
- **坏日子可降级**：一个供应商挂掉，不传染其他供应商
- **事后可查**：任何一条通知，可按幂等键回溯完整生命周期

以上四条才是"可靠"的可操作定义。后面的设计都围绕这四条展开。

---

## 2. 系统边界

### 2.1 这个系统做什么

| 能力 | 说明 |
|---|---|
| 接收 HTTP 通知请求 | `POST /v1/notifications`，业务方提交一条出站通知 |
| 幂等去重 | 业务方必须带 `Idempotency-Key`，同键重复提交返回同一结果 |
| 持久化 | 落库先于返回 2xx；单机崩溃不丢消息 |
| 按 provider 配置渲染 | URL / Header / Body 用模板（不走 DSL，见 §4.6） |
| 异步投递 + 分级重试 | 见 §4.3 失败处理矩阵 |
| 慢供应商隔离 | per-provider worker pool，不共享池（见 §4.4） |
| 死信 + 受控重放 | DLQ 不是终点，见 §4.5 |
| 生命周期查询 | `GET /v1/notifications/{idempotency_key}` |
| 每供应商健康指标 | success rate / p99 / queue depth（Prometheus 格式） |

### 2.2 这个系统明确不做什么（以及为什么）

这一节和上一节同样重要，甚至更重要。"不做"是边界，是复杂度预算的守门人。

| 不做的能力 | 为什么不做 | 如果以后要做怎么接 |
|---|---|---|
| **exactly-once 语义** | 物理上无法保证。跨网络的远程调用没有"成功但未返回"之外的第三种状态。由下游供应商通过自己的幂等机制承担 | 保留 `Idempotency-Key` 透传字段，下游自己配合即可 |
| **顺序保证** | 会显著增加系统复杂度（串行化、分区键、offset 管理），且三个业务场景里只有库存有顺序需求，由业务方自己带版本号更合适 | 若将来必须做，可按 `sequence_key` 分区，单分区串行消费 |
| **双向回调 / 结果回传** | 业务前提是 fire-and-forget，加回调是过度设计 | 可新增一张 `callback_subscriptions` 表，不影响现有表结构 |
| **Web UI / 管理后台** | 运维诉求 MVP 阶段用 SQL + CLI 即可满足，UI 是后期运营诉求，不是工程诉求 | 后期独立仓库建 admin web，读同一数据库 |
| **多租户 / 权限体系** | 企业内部服务，信任边界在网络层。加一个 `source_system` 字段标识来源足以追溯 | 字段已留，后期可扩展 RBAC |
| **配置热更新** | v1 用 YAML + DB 表，重启生效。引入配置中心是 v2+ 问题 | provider 配置已经是 DB 行，热更只需要加一个监听通道 |
| **分布式 Trace（Jaeger/OTLP）** | v1 用 `trace_id` 在日志里透传足够排查问题 | 保留 `trace_id` 字段，后续接 OTLP 只需在 HTTP 客户端注入 |
| **完整测试覆盖** | MVP 阶段时间换取重点：**只测语义易错点**（幂等、重试矩阵、状态机） | 见 §7 |
| **供应商返回值的业务解析** | 题目明确说业务方不关心返回值 | 永远不做，这是语义边界 |
| **自建调度器** | `next_retry_at` 字段 + 轮询足以；引入 scheduler 框架是过度 | Postgres 的轮询延迟在可接受范围；v2 可用 LISTEN/NOTIFY 降延迟 |

---

## 3. 整体架构

```
┌──────────────┐    POST /v1/notifications    ┌─────────────────────┐
│ 业务系统 A    │ ────────────────────────────▶│   API Server        │
│ 业务系统 B    │                              │                     │
│ 业务系统 C    │                              │ 1. 参数校验          │
└──────────────┘                              │ 2. 幂等去重 (SELECT) │
       ▲                                      │ 3. 事务落库          │
       │ GET /v1/notifications/{key}          │ 4. 立即返回 2xx      │
       │                                      └────────┬────────────┘
       │                                               │ 任务 status=pending
       │                                               ▼
       │                                   ┌──────────────────────┐
       │                                   │  PostgreSQL           │
       │                                   │  notifications(...)   │
       │                                   │  providers(...)       │
       │                                   │  dead_letters(...)    │
       │                                   └──────────┬────────────┘
       │                                              │
       │             FOR UPDATE SKIP LOCKED 按 provider 出队
       │                                              ▼
       │                     ┌──────────────────────────────────────┐
       │                     │  Dispatcher                          │
       │                     │                                      │
       │                     │  ┌──────────┐ ┌──────────┐ ┌──────┐  │
       │                     │  │ pool_ad  │ │ pool_crm │ │ pool_│  │
       │                     │  │  (N=20)  │ │  (N=10)  │ │inv(5)│  │
       │                     │  └────┬─────┘ └────┬─────┘ └──┬───┘  │
       │                     │       │            │          │      │
       │                     │  每个 provider 独立并发上限；慢不传染     │
       │                     └───────┼────────────┼──────────┼──────┘
       │                             ▼            ▼          ▼
       │                     ┌────────────────────────────────┐
       └─────查询生命周期─────│  外部供应商 HTTPS API            │
                             └────────────────────────────────┘
```

部署形态：**单进程多角色**（API + Dispatcher 同一个 Node 进程的两个模块）。拆分成独立服务是 v2 问题——拆分代价是额外的部署/监控/版本耦合面，在流量未知的 v1 不划算。这一判断在 §8 演进路线里会给出"何时该拆"的具体信号。

---

## 4. 关键设计决策

每一条都同时说明：**选了什么 / 没选什么 / 为什么 / 未来怎么换**。

### 4.1 存储层选型：Postgres + `SKIP LOCKED`（不引入 MQ）

**选了**：用 Postgres 的 `SELECT ... FOR UPDATE SKIP LOCKED` 实现工作队列。任务入队即一条行记录 INSERT，出队即一次带锁的 SELECT。

**没选**：Kafka / RabbitMQ / Redis Stream。

**为什么**：

1. **本题只有单消费者域**，没有跨团队订阅 / 广播 / 重放历史的需求，MQ 的核心优势用不上
2. **引入 broker 会把核心难点从"投递语义"转成"基础设施搭建"**——评审时间里证明"我会用 Kafka"价值远低于"我证明了投递语义正确"
3. **Postgres 在 MVP 流量下完全够用**：按单机 PG 每秒 1K-3K 写入计算，这条队列能撑到日均千万级通知，远超 v1 预期（见 §8 容量分析）
4. **运维面只有一个数据库**，事务一致性强（任务入库+状态变更是同一事务），排查问题只看一张表

**风险与化解**：

- 有人会问"你是不是不会用 MQ"。我的回答写在 §8：MQ 的迁移接口已经预留——我的任务状态机、调度逻辑、dispatcher 接口都不绑定 Postgres 的行锁实现，只绑定"能提供 `next_available` 的队列"这一抽象。换 MQ 时，只替换 `src/db/queue.ts` 一个文件。
- 有人会问"查询行锁不是会爆吗"。答：`SKIP LOCKED` 正是为此设计的；此外同 provider 分区的并发上限本身就限制了锁竞争。

**什么时候该换到 MQ**：§8 给了 4 个可量化信号，触发其一就开始迁。

### 4.2 传输语义：at-least-once，三层幂等拆分

**选了**：at-least-once。业务方必须带 `Idempotency-Key`。

**没选**：exactly-once（上面说过，物理不可行）、at-most-once（会丢消息，题目明确要"可靠"）。

三层幂等要分清楚——这是很多设计会混为一谈的点：

| 层 | 由谁保障 | 目的 | 实现 |
|---|---|---|---|
| **L1: 业务方 → 本服务** | 本服务 | 防止业务方重复提交（网络重试、手工重放） | API 层按 `idempotency_key` 做唯一键；同键的第二次请求返回第一次的结果 |
| **L2: 本服务 → 供应商（我方重试）** | 本服务 | 我方指数退避重投时，同一任务对供应商重复请求 | dispatcher 向供应商请求时**带同一个 Idempotency-Key header**（若供应商支持） |
| **L3: 供应商侧去重** | 供应商 | 供应商自己判重 | 我方只能透传，不能代劳 |

对不支持幂等的供应商，我明确在 README 里写死："at-least-once 的代价是重复。若供应商不具备幂等，可能收到重复通知。"——这不是 bug，是语义。

### 4.3 失败处理矩阵

这是我认为最能体现工程经验的一节。"失败"不是一类事情，分类决策要在代码之前讲清楚：

| 失败类型 | 判定依据 | 处理策略 | 退避 | 终局 |
|---|---|---|---|---|
| **网络超时 / 连接失败** | `ETIMEDOUT` / `ECONNREFUSED` / 自定义超时 | 重试 | 指数退避（1m → 5m → 30m → 2h → 12h） | 6 次后进 DLQ |
| **DNS 失败** | `ENOTFOUND` / `EAI_AGAIN` | 重试但首次退避更长 | 5m 起步 | 同上 |
| **5xx** | HTTP status 500-599 | 重试 | 同网络超时 | 同上 |
| **429 Too Many Requests** | status=429 | 重试，**读取 `Retry-After` 头**；无头则按供应商默认 5m | 优先 Retry-After，退化到指数 | 同上，但不触发健康降级（本来就是限流） |
| **400 / 422 参数错误** | status=400/422 | **不重试**，直接 DLQ | 不适用 | 立即 DLQ，触发告警（参数问题是配置或代码 bug，重试不会让它变对） |
| **401 / 403 鉴权错误** | status=401/403 | **不重试**，DLQ + 告警 P1 | 不适用 | 立即 DLQ；鉴权问题是运维问题，重试无用 |
| **404** | status=404 | **不重试**（默认），DLQ | 不适用 | 立即 DLQ |
| **2xx 但 body 非标准成功** | 需要供应商按约定返回某字段，未命中（契约校验接口） | **视同 4xx，不重试** | 不适用 | DLQ + 告警（这是供应商契约问题，自动重试无益） |
| **2xx 成功** | status=2xx（MVP 默认契约：任何 2xx 都算成功） | 标记 succeeded | - | 结束 |

**实现上的关键约束**：这张表不是散落在代码各处的 `if`，它是一个集中注册的 decision table（`src/dispatcher/retry-policy.ts`），`ErrorKind` 枚举完整覆盖了上表每一行。

**MVP 范围说明**：decision 函数本身已支持 `2xx_contract_fail` 这一路径；但"如何判定 2xx 的 body 契约"这件事（按 provider 配置不同字段）**未在 MVP 实现**——dispatch-task 目前把任何 2xx 直接标记为 `succeeded`。同样，"per-provider 覆盖某一行"（例如某供应商把 404 等价于成功）也只是占位，`retry-policy.decide` 当前没接收 provider-specific 的覆盖参数。这是一条**明确的扩展点**，不是一条已交付的能力——评审如果追问，我不藏。

### 4.4 慢供应商隔离：per-provider worker pool

**问题**：如果所有供应商共享一个 worker 池，一个供应商变慢（100ms → 10s）会把 worker 全卡住，其他健康供应商的通知也投不出去。这是共享资源的经典失败模式。

**选了**：每个 provider 一个独立并发上限（配置在 `providers` 表的 `concurrency` 字段）。

**没选**：
- 共享大池 + 每请求超时（不够——超时之前 worker 仍被占用）
- 用 Hystrix 风格完整熔断器（过度——每 provider 一个简单的"连续 N 次失败则跳过该 provider M 秒"计数器即可）

**实现**：

- `providers` 表上 `concurrency` 字段决定该 provider 最多几个 in-flight 请求
- dispatcher 按 provider 分桶获取任务
- 出现连续 N 次同 provider 失败时，该 provider 进入"软暂停"状态，其他 provider 不受影响
- 软暂停时间到后自动探测一个任务（半开态，类似熔断器但简化版）

### 4.5 死信不是终点：带速率限制的重放

很多系统把 DLQ 当成垃圾桶。但真实的运营需求是：**供应商恢复后，这些 DLQ 里的任务要能被有序地、可控地、带限速地重放**。

**选了**：

- 失败达到上限的任务进 `dead_letters` 表（不删原 `notifications` 表，只变状态）
- 提供 CLI / HTTP 接口 `POST /v1/admin/replay`，支持按 provider、时间范围、错误类型筛选
- 重放时**强制带速率限制**（默认 10 rps，可配）——避免一次性放量把刚恢复的供应商二次打垮
- 重放产生的请求保留原 `idempotency_key`，不会引入新的重复

**没选**：

- 定时自动重放——死信原因多样（参数错/鉴权错/供应商故障），自动重放参数错的任务只会浪费
- 重放时修改 payload——这改变了语义，由业务方自己决定是否重新提交

### 4.6 模板渲染：text/template，不上 DSL

**选了**：Node 自带的字符串模板（用 `lodash.template` 或手写简单的变量替换）。

**没选**：
- JSONPath / JMESPath 规则引擎——供应商差异没到需要 DSL 的程度
- 自研 schema-based 映射 DSL——典型 AI 过度设计
- 代码里每个 provider 写一个 adapter class——能配置就不要写代码

**为什么**：90% 的供应商差异可以通过 URL 模板 + Header map + Body 模板覆盖。

**关于剩下的 10%**：`providers` 表预留了 `custom_adapter` 字段作为扩展位，目的是未来接入一个按 provider 加载 JS 模块的插件机制——但 **MVP 未实现插件加载器**。这是"扩展点已就位、实现待补"的状态，在真正遇到需要插件的供应商时再做。在 README 里把这个讲明白，比留一个"看似可扩展"的字段更诚实。

### 4.7 观测性：三个维度按业务视角设计

不是先想"用什么工具"，先想"谁在什么情况下需要问什么"：

| 问题 | 谁问 | 怎么回答 |
|---|---|---|
| "我 10 分钟前提交的那条通知发出去了没？" | 业务方 | `GET /v1/notifications/{idempotency_key}` 返回完整时间线（created_at / first_attempt_at / last_attempt_at / status / attempts / last_error） |
| "某供应商现在健康吗？" | 运维 / SRE | 基于 `rc_rock_notifications_total{provider,status}` 在 Prometheus 里用 PromQL 推导成功率：`sum(rate(rc_rock_notifications_total{status="succeeded"}[5m])) by (provider) / sum(rate(rc_rock_notifications_total[5m])) by (provider)`。另暴露 `rc_rock_provider_soft_paused{provider}` 直接看是否被熔断 |
| "现在有多少积压？" | 运维 | `rc_rock_queue_depth{provider,status}`（scrape 时按 provider × status 查 `SELECT COUNT(*)`） |
| "某条失败了，为什么？" | 开发 | 结构化日志按 `trace_id` + `idempotency_key` 可定位；日志包含请求的 URL / status / 关键 header（body 脱敏） |
| "系统在变慢，是谁拖的？" | SRE | `rc_rock_dispatch_duration_seconds_bucket{provider,le=...}` 直方图（bucket 分布 0.1/0.25/0.5/1/2.5/5/10/30s），p99 通过 `histogram_quantile(0.99, ...)` 推 |
| "某供应商返回了什么状态码？" | SRE / 开发 | `rc_rock_http_status{provider,status}` counter |

**说明**：`/metrics` 直接暴露的是"原子指标"（total、histogram、gauge），**成功率与 p99 不是直接指标**——由 Prometheus 在查询时用 PromQL 推。这是刻意选择：直接暴露派生指标会带来"用哪个时间窗"这种不该系统做的决策。

日志脱敏：body 中的 PII 字段（email / phone / 身份证 / card number）只保留哈希或末四位。这个脱敏配置放 `providers.log_redact_paths` 字段，支持 JSONPath 的**常用子集**（点分路径和数组索引），不硬编码。

---

## 5. 坏日子叙事

Happy path 谁都写得出。真实的工程判断在系统"过得不好的时候"怎么表现。下面三个场景是我在设计这个系统时脑海里真实跑过的故障演练，也是代码里每个防御机制存在的原因。

### 场景 A：某广告供应商连续 429 持续 30 分钟

**系统动作**：
- dispatcher 收到 429 → 读取 `Retry-After`（假设 60s）→ 把该任务 `next_retry_at = now + 60s`
- 429 不计入"连续失败次数"——这是供应商主动限流，不是故障
- 同时 per-provider 的 `rate_limit_observed` 指标上升，触发软告警
- 该 provider 的 worker pool 不会被耗尽（因为被暂停的任务不占 in-flight 槽位）
- 其他 provider（CRM / 库存）完全不受影响

**运维可观测**：
- 看到 `rc_rock_http_status{provider="ad",status="429"}` 曲线拉起
- 看到该 provider 的 `queue_depth` 暂时涨一点（被暂停的任务堆积）
- 没有收到系统级告警（因为这是供应商的合法行为）
- 30 分钟后 429 消退，堆积的任务按速率自然消化

**证据保留**：每次 429 的原始响应 header 存 `notifications.last_error`，便于事后与供应商对账。

### 场景 B：某 CRM 供应商持续返回 5xx 两小时

**系统动作**：
- 前几次 5xx 触发指数退避（1m / 5m / 30m / ...）
- **连续失败 N 次**（默认 5 次）触发该 provider 的"软暂停"：暂停 2 分钟后半开探测一个任务
- 软暂停期间新到的同 provider 任务不再被 dispatcher 领取，保持在队列里
- 同时发出 P2 告警（"provider=crm degraded"），通过 webhook/邮件通知运维
- CRM 之外的供应商完全正常工作
- 数据库写入压力不会因为重试变大（退避让重试频次低）

**运维介入路径**：
1. 告警触发 → 运维检查 CRM 供应商状态页 / 与对方联系
2. 确认是供应商侧故障 → 决定是否临时关闭该 provider（DB 一行 UPDATE 即生效）
3. 供应商恢复后，软暂停自动半开放行；确认 success rate 回升后系统自动全开
4. 如果积压过多，用 `admin/replay` 接口带速率限制重放（见 §4.5）

**什么不做**：
- 不做"自动切换备用供应商"——业务语义上两个供应商不等价，备用不是通用能力，应由调用方决定
- 不做"自动回调业务方告知降级"——业务方不关心返回值是题目前提

### 场景 C：某供应商完全宕机超过 12 小时（最大退避已达上限）

**系统动作**：
- 达到最大重试次数（默认 6 次）的任务进 `dead_letters` 表
- 告警升级为 P1
- 积压的任务堆在 `notifications` 表中（status=pending 或 retrying），不会被自动丢弃
- 数据库空间会缓慢增长——DBA 需要知道这一点，因此 `queue_depth` 告警有阈值

**运维介入路径**：
1. P1 告警 → 运维确认供应商长期不可用
2. 决策：(a) 暂时关闭该 provider（防止继续堆积）或 (b) 保留队列等待恢复
3. 供应商恢复后：
   - 手动触发 `admin/replay --provider=X --speed=slow`（默认 1 rps）
   - 边观察供应商健康度边逐步放量
   - 所有重放任务带原始 `Idempotency-Key`，供应商侧幂等机制会处理可能的重复

**什么不做**：
- 不做"自动全量重投"——这是把刚恢复的供应商二次打垮的最常见方式
- 不做"超 N 天直接丢弃"——丢弃策略应由业务方决策，系统不擅作主张

### 共性：坏日子里的系统原则

1. **隔离大于优化**：慢/坏的供应商不能影响健康的供应商
2. **保留证据大于抢修**：所有失败响应（status、header、body 前 N 字节）都留存，便于事后对账
3. **人工介入通道必须存在**：admin/replay、provider 开关、强制退避重置都暴露为 DB 操作或 HTTP 接口
4. **自动化不越俎代庖**：凡涉及"业务决策"的行为（换供应商、丢弃任务）由人做，系统只提供工具

---

## 6. 数据模型

最小够用的表结构。每一列都有它存在的理由。

```sql
-- providers: 供应商配置（配置即代码的替代方案）
CREATE TABLE providers (
  id              TEXT PRIMARY KEY,            -- 'ad_google', 'crm_salesforce', ...
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  url_template    TEXT NOT NULL,               -- 'https://api.x.com/v1/events/{{event_id}}'
  method          TEXT NOT NULL DEFAULT 'POST',
  header_template JSONB NOT NULL DEFAULT '{}'::jsonb,
  body_template   TEXT,                        -- null 表示直接透传 payload
  timeout_ms      INTEGER NOT NULL DEFAULT 10000,
  concurrency     INTEGER NOT NULL DEFAULT 10, -- §4.4 的 per-provider 并发上限
  max_attempts    INTEGER NOT NULL DEFAULT 6,
  backoff_policy  JSONB NOT NULL,              -- {"initial_ms":60000,"factor":5,"max_ms":43200000}
  log_redact_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
  custom_adapter  TEXT                         -- 逃生口，指向一个插件文件名
);

-- notifications: 核心任务表，兼做工作队列
CREATE TABLE notifications (
  id              BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,        -- §4.2 L1 幂等
  source_system   TEXT NOT NULL,               -- §2.2 替代多租户的轻量方案
  provider_id     TEXT NOT NULL REFERENCES providers(id),
  payload         JSONB NOT NULL,              -- 业务方原始请求体
  status          TEXT NOT NULL,               -- pending | in_flight | succeeded | failed | dead
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_retry_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error      JSONB,                       -- {status, headers, body_preview, error_class}
  trace_id        TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  first_attempt_at TIMESTAMPTZ,
  last_attempt_at TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ
);

-- 出队的核心索引：按 provider + next_retry_at 偏序
CREATE INDEX idx_notifications_dispatch
  ON notifications (provider_id, next_retry_at)
  WHERE status IN ('pending', 'retrying');

-- 查询接口的索引
CREATE INDEX idx_notifications_idempotency ON notifications (idempotency_key);
```

**为什么没有单独的 `dead_letters` 表**：
死信只是 `status='dead'` 的通知。独立表会带来"两张表需要同步"的一致性问题，收益只是"查询方便"——用视图就够了：

```sql
CREATE VIEW dead_letters AS
  SELECT * FROM notifications WHERE status = 'dead';
```

这是一个反过度设计的小例子。

---

## 7. 测试策略

**不做**：90% 覆盖率 / 全组件 mock / E2E 自动化。这些在 MVP 阶段是成本大于收益的活动。

**做**：只写三类测试，都是"如果错了会很痛"的地方。

| 测试 | 类型 | 为什么非它不可 |
|---|---|---|
| 幂等键冲突 | 单元 + DB | L1 幂等是对业务方的核心承诺，回归一次就是事故 |
| 重试矩阵（§4.3 的每一行） | 单元 | 失败分类错一个，可能导致"所有 400 都被当 5xx 无限重试" |
| 状态机转移合法性 | 单元 | pending → in_flight → succeeded/failed/dead 的每条边都测 |

一条集成测试（用 mock HTTP server）验证"业务方提交→dispatcher 消费→HTTP 成功→状态变 succeeded→幂等查询得到结果"的整条链路。

---

## 8. 容量与演进

### 8.1 v1 单机能扛多少

粗算（给出推理过程，不是随口报数）：

- Postgres 单机持续写入：保守 1K-2K rows/s
- `notifications` 行大小约 2KB（payload 是 JSONB）
- SKIP LOCKED 带来的锁竞争在 `concurrency × provider_count` 小于数据库连接池（默认 50）时几乎无感
- 假设每条通知最终平均 1.5 次尝试（一次首发 + 50% 需要重试），则每 1K 入站 QPS 对应 1.5K 次 HTTP 出站

**推算结论**（保守估算，MVP 未做压测验证）：单机 Postgres + 单 Node 进程理论上可支撑 500-1000 QPS 入站，日均 4000 万-8000 万条通知。真实值需要压测证明——这是 MVP 明确的验证缺口，以下 §8.2 的"演进信号"触发前，应该先补一次真实压测来确认数字。

### 8.2 触发演进的信号（不是想演进就演进）

以下任一信号持续出现，才开始讨论下一版：

| 信号 | 阈值（示例） | 演进动作 |
|---|---|---|
| Postgres CPU 稳定 > 70% | 持续一周 | 先垂直扩容 / 慢查询优化；仍不够则水平拆分 notifications 表 |
| 入站 QPS > 500 持续 | 峰值 | 拆 API 与 dispatcher 为独立进程（水平扩 dispatcher） |
| 单 provider 积压 > 10 万 | 持续一周 | 该 provider 独占物理队列（比如独立的 Redis List） |
| 跨团队复用需求出现 | 产品/架构决策 | 引入 Kafka，把"出站通知事件"作为事件源广播 |

### 8.3 MQ 迁移接口如何预留（诚实版）

当前 `src/db/queue.ts` 把**出队**这一高频热路径抽象成了 interface：

```ts
export interface TaskQueue {
  dequeueBatch(providerId: string, limit: number): Promise<Notification[]>;
}
```

迁移到 MQ（比如 Kafka）时，**不是"只换一个文件"**——这句话我原本写得太满，实际情况是：

1. TaskQueue interface 需要**扩展**：加入 `enqueue / markCompleted / markFailed / markDead`（当前这些逻辑分散在 `src/db/notifications.ts` 的 `insertIdempotent` 与状态迁移函数里）
2. 把 `notifications.ts` 里的入队/状态迁移调用点改为依赖 TaskQueue interface
3. 再新写一个 `KafkaTaskQueue` 实现

所以真实状态是：**出队已经隔离好了（切换 dequeue 实现无需改 dispatcher），入队与状态迁移没隔离**。这是 MVP 的取舍——出队是性能和语义最敏感的部分（SKIP LOCKED 的具体行锁行为会泄漏到调用方），所以先抽象它；入队和状态迁移当前和 Postgres 的事务语义耦合得更紧（比如 insertIdempotent 用了 `ON CONFLICT`），强行抽象反而会把接口设计得很难用。

未来真要迁 MQ，这一节就是 kick-off meeting 的 checklist——而不是"改一行就完事"。

---

## 9. 运行与使用

```bash
# 启动依赖（Postgres）
docker-compose up -d

# 安装 & 编译
npm install
npm run build

# 初始化 DB schema 和示例 provider 配置
npm run db:migrate
npm run db:seed

# 启动服务（API + dispatcher 同进程）
npm start

# 提交一条通知
curl -X POST http://localhost:3000/v1/notifications \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-001" \
  -d '{
    "source_system": "billing",
    "provider_id": "demo_echo",
    "payload": {"user_id": "u_123", "event": "subscribed"}
  }'

# 查询生命周期
curl http://localhost:3000/v1/notifications/demo-001

# 查看指标
curl http://localhost:3000/metrics
```

仓库里包含一个 `demo_echo` provider，指向 `httpbin.org/post`，可以直接跑通主链路。

---

## 10. 取舍一览表

把所有决策点汇总成一张表，方便 review：

| 决策 | 选 | 弃 | 主因 |
|---|---|---|---|
| 投递语义 | at-least-once | exactly-once / at-most-once | 物理可行 + 下游幂等覆盖 |
| 队列实现 | Postgres SKIP LOCKED | Kafka / RabbitMQ | MVP 复杂度预算 |
| 调度 | `next_retry_at` + poll | 独立 scheduler 服务 | 一列搞定 |
| 失败分类 | decision table | 统一 "retry N 次" | 真实工程语义 |
| 慢供应商 | per-provider pool + 简化熔断 | 共享池 / 完整 Hystrix | 隔离是底线 |
| 模板 | 字符串模板 | DSL / 规则引擎 | 够用且清晰 |
| 配置 | DB 表 + YAML | 配置中心 | v1 单实例 |
| 部署 | 单进程多角色 | 微服务拆 API/Worker | 先单体 |
| 鉴权 | env 变量 | Vault / KMS | v1 信任网络 |
| Trace | trace_id 透传 | OTLP 全链路 | v2 升级路径清晰 |
| 死信 | `status='dead'` + view | 独立表 | 避免双写一致性 |
| 管理界面 | SQL + CLI | Web UI | MVP 阶段足够 |
| 测试 | 三类关键语义测试 | 高覆盖率 | 成本收益 |
| 多租户 | `source_system` 字段 | 完整租户体系 | 企业内部 |

---

## 11. 附：延伸阅读

相关设计思路和我未采纳的 AI 建议，请见 [`AI_USAGE.md`](./AI_USAGE.md)。

