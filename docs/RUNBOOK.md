# rc_rock Runbook

> 给值班工程师（On-call / SRE）的操作手册。目标是：任何告警发出后，按这份文档能在 10 分钟内定位到根因或决定升级。
>
> 配套阅读：[`../README.md`](../README.md) 第 5 节"坏日子叙事"——这份 runbook 是那一节的操作化版本。

---

## 0. 快速入口

| 我要做什么 | 去哪一节 |
|---|---|
| 收到告警 `provider_soft_paused` | [§2.1](#21-provider_soft_paused-p2) |
| 收到告警 `notification_dead_lettered` | [§2.2](#22-notification_dead_lettered-p1-或-p2) |
| 某业务方说"我提交的通知没发出去" | [§3.1](#31-按-idempotency_key-查单条生命周期) |
| 积压越来越多 | [§3.3](#33-查积压) |
| 需要重放死信 | [§4.2](#42-带速率限制的死信重放) |
| 需要紧急关闭某个 provider | [§4.1](#41-启用禁用-provider) |
| 系统完全没在工作 | [§5](#5-系统级故障排查) |

---

## 1. 日常健康检查

### 1.1 服务是否活着

```bash
curl -f http://rc-rock/healthz    # 应 200，永远返回 ok
curl -f http://rc-rock/readyz     # 应 200，DB 不通时 503
```

### 1.2 关键指标（Prometheus）

| 指标 | 正常范围 | 异常信号 |
|---|---|---|
| `rc_rock_provider_soft_paused{provider}` | 0 | 1 表示该 provider 被熔断 |
| `rc_rock_queue_depth{status="pending",provider}` | < 1000 | 持续 > 5000 需关注 |
| `rc_rock_queue_depth{status="retrying",provider}` | < 500 | > 2000 说明某 provider 在持续失败 |
| `rc_rock_queue_depth{status="dead",provider}` | 缓慢增长或稳定 | 短时暴涨 = 参数/鉴权大批量出错 |
| `rc_rock_notifications_total{status="succeeded"}` 增长率 | 与业务入站 QPS 接近（减去重试） | 下降或停滞 |

### 1.3 SQL 健康一览（直接 `psql` 贴）

```sql
-- 每个 provider 当前分布
SELECT provider_id, status, COUNT(*)
FROM notifications
GROUP BY provider_id, status
ORDER BY provider_id, status;

-- 最近 1 小时失败 top
SELECT provider_id,
       last_error->>'error_class' AS kind,
       last_error->>'status'       AS http_status,
       COUNT(*)
FROM notifications
WHERE status IN ('retrying','dead')
  AND last_attempt_at > NOW() - INTERVAL '1 hour'
GROUP BY 1, 2, 3
ORDER BY COUNT(*) DESC
LIMIT 20;
```

---

## 2. 告警对应操作

### 2.1 `provider_soft_paused` (P2)

**含义**：某个 provider 连续 5 次非-429 失败，已被自动软暂停 120s。期间该 provider 的新任务不被领取。

**第一步：确认是供应商问题还是我们的问题**

```sql
-- 看最近几次失败的详情
SELECT id, attempts, status, last_error, last_attempt_at
FROM notifications
WHERE provider_id = '<PROVIDER_ID>'
  AND status IN ('retrying','dead')
  AND last_attempt_at > NOW() - INTERVAL '10 minutes'
ORDER BY last_attempt_at DESC
LIMIT 10;
```

看 `last_error->>'error_class'` 字段：

| 错误 | 原因 | 处理 |
|---|---|---|
| `network_timeout` | 供应商响应慢或超时设置过低 | 先确认供应商状态页；如是我方误判，调大 `providers.timeout_ms` |
| `5xx` | 供应商故障 | 联系供应商；期间无需操作，暂停到期后会自动半开探测 |
| `dns` | DNS 抖动或域名变更 | 确认 DNS 解析；若域名换了，更新 `providers.url_template` |
| `4xx_permanent` | 我方 payload 或鉴权问题（应该不会触发软暂停，因为 4xx 不进 retry；如果大量出现说明 payload 有规律问题）| 立即检查 payload schema，走 §2.2 流程 |

**第二步：决定是否干预**

- 纯供应商故障：**不操作**。系统会在 120s 后半开探测，成功则自动恢复，失败则续暂停。
- 确认长期不可用：关闭该 provider（见 §4.1），积压任务保留在队列中等恢复。
- 我方 bug：修代码/配置后重启。

### 2.2 `notification_dead_lettered` (P1 或 P2)

**含义**：某条通知达到终局失败（死信）。

- **P1**：`alert_severity=P1`，原因是 401/403（鉴权错）。**必须立即处理**——鉴权错通常说明配置失效或供应商凭证被吊销。
- **P2**：其他终局原因（max_attempts_exceeded / permanent_400/404/422 / contract_mismatch）。

**查死信**

```sql
SELECT id, idempotency_key, provider_id,
       last_error->>'error_class' AS kind,
       last_error->>'reason'       AS reason,
       last_error->>'status'       AS http_status,
       last_error->>'body_preview' AS body_preview,
       last_attempt_at
FROM dead_letters
WHERE provider_id = '<PROVIDER_ID>'
  AND last_attempt_at > NOW() - INTERVAL '1 hour'
ORDER BY last_attempt_at DESC
LIMIT 20;
```

**按 reason 分类处理**

| reason | 判断 | 动作 |
|---|---|---|
| `permanent_401` / `permanent_403` | 鉴权错 | **查环境变量 / 密钥是否被改过**；更新 `providers.header_template`（或密钥），重启服务 |
| `permanent_400` / `permanent_422` | 业务方 payload 有问题 | 把 `body_preview` 贴给业务方确认；不要自动重放（重放不会变对） |
| `permanent_404` | 资源不存在 | 可能是 URL 模板里的字段名拼错、或业务方传的 id 不存在于供应商侧。核对 `providers.url_template` 和 payload |
| `contract_mismatch` | 供应商返回 2xx 但 body 不符合预期契约 | 与供应商对账本次响应。供应商契约可能变了 |
| `max_attempts_exceeded` | 重试耗尽 | 看 `last_error` 的 `error_class`：如果是 5xx/timeout，走 §4.2 重放；如果持续 5xx 说明问题没解决 |

---

## 3. 常用诊断 SQL

### 3.1 按 `idempotency_key` 查单条生命周期

```sql
SELECT
    id, idempotency_key, provider_id, source_system, status,
    attempts,
    created_at, first_attempt_at, last_attempt_at, completed_at,
    next_retry_at,
    last_error
FROM notifications
WHERE idempotency_key = '<KEY>';
```

也可以直接用 HTTP 接口：

```bash
curl http://rc-rock/v1/notifications/<KEY>
```

### 3.2 最近某 provider 的错误画像（过去 1 小时）

```sql
SELECT last_error->>'error_class' AS kind,
       last_error->>'status' AS http_status,
       COUNT(*) AS cnt,
       MAX(last_attempt_at) AS last_seen
FROM notifications
WHERE provider_id = '<PROVIDER_ID>'
  AND status IN ('retrying','dead','failed')
  AND last_attempt_at > NOW() - INTERVAL '1 hour'
GROUP BY 1, 2
ORDER BY cnt DESC;
```

### 3.3 查积压

```sql
-- 按 provider 看堆积最严重的
SELECT provider_id, status, COUNT(*) AS backlog,
       MIN(next_retry_at) AS oldest_due,
       MAX(next_retry_at) AS latest_due
FROM notifications
WHERE status IN ('pending','retrying')
GROUP BY provider_id, status
ORDER BY backlog DESC;

-- 老旧还没被派发的（可能说明 dispatcher 卡住了）
SELECT id, provider_id, attempts, next_retry_at, created_at
FROM notifications
WHERE status IN ('pending','retrying')
  AND next_retry_at < NOW() - INTERVAL '5 minutes'
ORDER BY next_retry_at ASC
LIMIT 20;
```

### 3.4 查某供应商最近 1 小时的成功率

```sql
SELECT
    COUNT(*) FILTER (WHERE status='succeeded') AS ok,
    COUNT(*) FILTER (WHERE status IN ('dead','failed','retrying')) AS bad,
    ROUND(
      100.0 * COUNT(*) FILTER (WHERE status='succeeded')
      / NULLIF(COUNT(*),0)
    , 2) AS success_rate_percent
FROM notifications
WHERE provider_id = '<PROVIDER_ID>'
  AND last_attempt_at > NOW() - INTERVAL '1 hour';
```

---

## 4. 运维操作

### 4.1 启用/禁用 provider

一行 UPDATE 即生效（dispatcher 下一轮轮询感知）：

```sql
-- 禁用：已入队的任务保留，新任务可以继续入队但不会被派发
UPDATE providers SET enabled = FALSE WHERE id = '<PROVIDER_ID>';

-- 启用
UPDATE providers SET enabled = TRUE WHERE id = '<PROVIDER_ID>';
```

**什么时候该禁用**：
- 供应商长期不可用（> 30 分钟）且确认短时间不会恢复 → 禁用，避免积压
- 发现鉴权凭证失效 → 先禁用，修好密钥再启用
- 供应商 API 正在做破坏性变更 → 临时禁用

**什么时候不该禁用**：
- 供应商短时 429（系统会自己处理）
- 软暂停期内（给半开探测机会）

### 4.2 带速率限制的死信重放

**永远不要手动批量 UPDATE status='retrying'**——那会把所有死信一次性放量，恢复中的供应商会被二次打垮。

**正确做法**：用 admin 接口，强制带速率限制。

```bash
# 重放某 provider 的所有死信，限速 10 rps
curl -X POST http://rc-rock/v1/admin/replay \
  -H "Content-Type: application/json" \
  -d '{
    "provider_id": "crm_salesforce",
    "max_rate_per_sec": 10
  }'
```

实现上系统会给每条死信分配错开的 `next_retry_at`，使得重放的瞬时速率 ≤ `max_rate_per_sec`。

**重放前的检查清单**：
1. ☐ 供应商侧故障已真正恢复（不是刚刚好起来 30 秒）
2. ☐ 我方的 provider 配置修好了（如果是鉴权/URL 类问题）
3. ☐ 从小规模开始：先 `max_rate_per_sec=1` 跑一批，确认恢复再提速
4. ☐ 通知业务方"之前积压的通知正在补发"——避免业务方看到老事件以为是系统故障

### 4.3 单条 notification 强制重试

极少用。适用场景：某条通知状态是 `dead` 但运维确认问题已修复，想单独拉起。

```sql
-- 查一下再动
SELECT id, status, attempts, last_error
FROM notifications
WHERE idempotency_key = '<KEY>';

-- 复活单条
UPDATE notifications
SET status = 'retrying',
    next_retry_at = NOW(),
    completed_at = NULL
WHERE idempotency_key = '<KEY>'
  AND status = 'dead';   -- 防御：只能从 dead 拉回来
```

**不要**：直接改 `attempts` 重置为 0。attempts 是事实记录，不该被运维修改。

---

## 5. 系统级故障排查

### 5.1 "没通知在被派发"

**症状**：pending/retrying 堆积，succeeded 计数不增长。

**依次检查**：

```bash
# 1. 进程还活着吗
curl -f http://rc-rock/healthz

# 2. DB 连得上吗
curl -f http://rc-rock/readyz

# 3. 看最新一条被派发的是多久前
```

```sql
SELECT MAX(last_attempt_at) FROM notifications;
```

如果 `last_attempt_at` 是 10 分钟前，说明 dispatcher 停了。

**可能原因**：
- DB 连接池耗尽 → 看 Postgres 的 `pg_stat_activity`，rc_rock 的连接数
- 所有 provider 都进入软暂停 → 看 `rc_rock_provider_soft_paused` 指标
- 进程内死锁或未处理异常 → 看应用日志（搜 `ERROR` 或 unhandled promise rejection）

### 5.2 DB 撑不住了

**症状**：`readyz` 超时，查询变慢。

**查哪些表最大**：

```sql
SELECT schemaname, relname,
       n_live_tup, n_dead_tup,
       pg_size_pretty(pg_relation_size(relid)) AS size
FROM pg_stat_user_tables
ORDER BY pg_relation_size(relid) DESC
LIMIT 10;
```

**notifications 表过大怎么办**：

- 短期：按 `completed_at < NOW() - INTERVAL '90 days'` 的 succeeded 记录归档到冷表
- 中期：考虑按 `provider_id` 做分区或按月 partition（需要停机切换）
- 长期：见 README §8 演进路线

### 5.3 日志里全是 401/403 风暴

**含义**：某供应商的密钥失效了。

**急救三步**：
1. 立即禁用该 provider（§4.1），阻止继续 401 风暴
2. 联系对方 / 找新凭证，更新环境变量 + 重启
3. 启用 provider
4. 重放期间积压的死信（§4.2，带速率）

---

## 6. 变更规程（小事大事都别漏）

### 6.1 新增 provider（配置级，不需要发版）

```sql
INSERT INTO providers (id, url_template, method, header_template, timeout_ms, concurrency, max_attempts, backoff_policy)
VALUES (
    'my_new_provider',
    'https://api.example.com/events/{{event_id}}',
    'POST',
    '{"Content-Type":"application/json","Authorization":"Bearer ${env.MY_NEW_TOKEN}"}',
    10000,
    5,
    6,
    '{"initial_ms":60000,"factor":5,"max_ms":43200000}'
);
```

然后：
1. 把 `MY_NEW_TOKEN` 加到环境变量 + 重启（因为 `${env.X}` 在启动时解析一次）
2. 先用 `demo_echo` 级别的配置做 smoke test
3. 上真实流量

### 6.2 调整某 provider 的并发上限

```sql
UPDATE providers SET concurrency = 20 WHERE id = '<PROVIDER_ID>';
```

Dispatcher 下一轮即生效（无需重启）。

### 6.3 调整重试退避策略

```sql
UPDATE providers
SET backoff_policy = '{"initial_ms":120000,"factor":3,"max_ms":86400000}'::jsonb
WHERE id = '<PROVIDER_ID>';
```

**已经在队列里的 retrying 任务不受影响**——它们的 `next_retry_at` 已经写死。新产生的重试按新策略。

---

## 7. 升级/部署

### 7.1 正常升级

1. `git pull && npm ci && npm run build`
2. `systemctl restart rc-rock`（或 k8s rolling update）
3. 观察 `queue_depth` 是否平稳

SIGTERM 顺序：Dispatcher 先停 poll，API 随后拒绝新请求，等 in-flight 10s 回收。期间短暂的 HTTP 502 是预期的（上游应该有自己的重试）。

### 7.2 灰度

本系统在单实例架构下不适合灰度。如果必须灰度：
- 起新版本绑不同 port
- 用 nginx / haproxy 做按权重分流
- 观察新版本指标 30 分钟无异常再切全量

### 7.3 回滚

`git checkout <last-good-tag> && npm ci && npm run build && systemctl restart rc-rock`

**回滚不会丢数据**——所有任务在 DB 里，重启后 dispatcher 会从 pending/retrying 处继续。但如果回滚版本对应的 schema 与新版本不兼容，需要先 rollback SQL。所以 schema 变更都要双向兼容（add column nullable、不 drop、不 rename）。

---

## 附：什么时候该升级告警、什么时候该按兵不动

| 情况 | 不升级 |
|---|---|
| 单个 429 或偶发 5xx | 系统会自己处理 |
| provider 软暂停 ≤ 10 分钟 | 让半开探测工作 |
| dead_letter 增长 < 10/hour | 走次日例行处理 |
| 某条通知 `attempts=3` 但还没 dead | 退避中，不要干预 |

| 情况 | 必须升级 |
|---|---|
| P1 告警（401/403） | 立即 |
| queue_depth > 10 万且增长 | 立即 |
| 整个 readyz 超时 > 5 分钟 | 立即 |
| 某 provider 成功率 < 50% 持续 30 分钟 | 立即 |
| dispatcher 超过 5 分钟没有任何 dispatch | 立即 |
