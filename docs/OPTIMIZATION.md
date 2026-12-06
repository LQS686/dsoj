# 优化落地说明（Optimization Changelog）

> 对应审查报告：《大山OJ-代码审查与优化建议》
> 本文记录**已经落地**的改动、**上线需要做的动作**，以及**刻意未做**的部分及原因。
> 基线：`master @ d143d0a`；改动后通过 `npm run typecheck` / `npm run lint:ci` / `npm test`（343 例）。

---

## 一、上线前必须执行

| 动作                           | 说明                                                                           | 命令                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| 同步索引                       | 本次新增 10 个索引 + `UserSolved` 集合（见 §4），Mongo 侧需 `db push` 才会创建 | `docker compose run --rm --no-deps app /opt/prisma-cli/node_modules/.bin/prisma db push --skip-generate` |
| 执行数据迁移                   | 回填 `UserSolved` 并重算 `solvedCount`（部署脚本会自动跑；幂等）               | `docker compose run --rm --no-deps app npx tsx --conditions=react-server migrate.ts`                     |
| 重启服务                       | 评测心跳、熔断阈值、限流双桶、缓存订阅都是进程内状态                           | `docker compose up -d --build`（或 `restart`）                                                           |
| 确认 Redis 可用                | 跨实例缓存失效、恢复租约、评测心跳都依赖 Redis；未配置时自动降级（单实例）     | `docker compose exec redis redis-cli ping`                                                               |
| 确认 `REDIS_MAXMEMORY`（可选） | 默认 192mb / allkeys-lru，低配机可下调                                         | `.env` 中 `REDIS_MAXMEMORY=128mb`                                                                        |
| （可选）切换拆分拓扑           | 默认仍是单容器；要拆 worker 看 [docs/JUDGE_QUEUE.md](JUDGE_QUEUE.md)           | `JUDGE_QUEUE_DRIVER=redis` + `JUDGE_WORKER_ENABLED=false` + `docker compose --profile split up -d`       |

> ⚠️ 本次**没有**数据回填类改动，`db push` 只会新增索引，不会修改已有数据。

---

## 二、评测与队列（P0-2 / P1-13）

| 改动           | 文件                                   | 效果                                                                                             |
| -------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 任务存活心跳   | `lib/judge/heartbeat.ts`（新增）       | 评测开始写 `judge:active:<id>`（TTL 120s，30s 续期），结束即删                                   |
| 心跳可信度判定 | `lib/judge/heartbeat.ts`               | `ok` / `unconfigured`（单实例）/ `unavailable`（**跳过本轮，绝不把"读不到"当"没有"**）           |
| 恢复判定纯函数 | `lib/judge/recovery-policy.ts`（新增） | 「无心跳 + 超过宽限期」才判 SE；宽限期 = max(5min, jobTimeout+2min)                              |
| 启动恢复加租约 | `lib/judge/worker.ts`                  | 只有抢到 `judge:recovery:lease` 的实例做恢复；**优雅关闭时主动释放**（`releaseRecoveryLease`）   |
| 启动兜底巡检   | `lib/judge/worker.ts`                  | 启动后 5s 补跑一次：崩溃重启时旧租约可能还在（TTL 120s），否则要干等 60s                         |
| 周期巡检       | `lib/judge/worker.ts`                  | 每 60s：① 到期且无心跳的中间态 → SE ② 卡住的 PENDING 重新投递（`getJob` 去重，30s 内新提交不动） |
| 队列接入心跳   | `lib/judge/queue.ts`                   | `armJobGuards/clearJobGuards/dispose` 统一启停心跳                                               |

**行为变化**：单实例重启后，刚起不久的 JUDGING 提交不一定立刻变 SE，而是在宽限期后被巡检判定（最多约 5 分钟）。这是为了避免误杀其它实例正在跑的任务。

**仍然存在（未在本次改动）**：队列是进程内数组，重启丢队列；评测与 Web 同容器同 uid。彻底解决需要拆 worker 服务 + Redis Stream + 真沙箱，见 §6。

---

## 三、可用性与安全（P0-3 / P1-1 / P1-2 / P1-3 / P1-7 / P1-9 / P1-10 / P1-14）

### 3.1 熔断不再自伤

- `system` 阈值从 **3 次/60s 硬拦** 改为 **30 次/60s 仅告警**；只有 `database`（5/60s）与 `auth`（50/60s）会熔断。
- `withApi` 的熔断检查从 **3 次串行 Redis GET** 改为 **1 次 MGET**（`isBlockedManyAsync`）。
- 客户端输入类异常（`TypeError` / `RangeError` / Prisma `P2023`）返回 **400** 且**不计入熔断**，避免「构造一个类型不符的请求体 → 全站 503」。

### 3.2 限流不再可枚举绕过

- 新增 `lib/http/route-pattern.ts`：把 `/api/problems/<ObjectId>`、`/api/x/123` 归一到路由模板。
- `middleware` 改为**双桶**：路由模板桶（各路由原配额）+ IP 全站桶（默认 **1200/min**，`RATE_LIMIT_IP_PER_MIN` 可调），Redis 下由 **1 个 Lua 脚本**原子完成两个桶（比原来单桶的 INCR+PTTL 还少一次往返）。
  - 默认值刻意放大到 1200：校园/机房常常整班共用一个出口 IP，300/min 会把正常考试流量一起挡住。
- `unknown` IP 不再退化为共享桶；`authRateLimiter` 对未知来源使用随机键，避免单个攻击者把全站登录打成 429。

### 3.3 登录

- **先校验密码、再暴露封禁状态**：不再用任意密码就能探测「账号存在且被封」。
- 账号锁定语义未改（5 次/15 分钟），仍是「知道用户名即可拒登」的已知权衡；如需彻底解决应叠加 IP 维度与验证码。

### 3.4 客观题

- 单题最多 **3 次**作答（`MAX_OBJECTIVE_ATTEMPTS`），用满返回 429 `ATTEMPT_LIMIT_REACHED`。
- **答对即锁定**：再提交幂等返回原结果（`locked: true`），不允许把正确答改回错误反复刷。
- **解析 `explanation` 仅在作业结束后下发**（进行中返回 `null`）。

### 3.5 部署引导恢复

- `restoreFromArchive` 新增 `requireEmptyDatabase`：在**第一次 `deleteMany` 之前**复核空库，关闭「上传期间管理员完成注册」的 TOCTOU 窗口（`/api/setup/restore` 已开启）。
- 新增 `lib/backup/lock.ts`：`/setup/restore` 与 `/api/admin/restore/upload` 通过 Redis 租约互斥。
- **密钥不再回传浏览器**：`RestoreResult.secrets` 改为 `restoredSecretKeys`（只给键名 + warning），`JWT_SECRET` / `ENCRYPTION_KEY` 需运维手动配置。
- uploads 路径穿越判断改用 `path.relative`，修复 Windows 下「所有 uploads 被静默跳过却报成功」。

### 3.6 静态资源与同源判定

- `/uploads/*` 改**流式**返回（原 `readFile` 整块进内存），加 `ETag` / `Last-Modified` / 304、`nosniff`、`Content-Disposition`，MIME 收敛为 JPEG/PNG/GIF/WebP（**移除 `.svg`**，避免同源 XSS）。
- 同源判定收敛到 `lib/security/origin.ts`，`middleware` / `server.ts` / `guardLargeUploadRequest` 共用一份，不再三份实现各自漂移。
- `server.ts` 题库导入去掉了重复的 `getCachedUser` 调用。

### 3.7 其他小缺陷

- `throw throw401()` 双抛写法清理；`throw4xx` 改为 **function 声明**，TypeScript 因此能正确窄化（`if (!user) throw401()` 后 user 不再可空）。
- `classRole` 会话失效由 **403 → 401**，前端可正常跳登录。
- 三处分页补上限（`clampPage` / `clampPageSize`）：班级笔记、作业列表、作业提交列表。
- 班级 `PATCH` 的 `isPublic` / `maxMembers` 仅 owner 可改（assistant 之前能改）。
- 头像 init 校验 `fileSize` 必须为 1B–5MB 正数（原 `!fileSize` 允许负数）且 `filename ≤ 255`。
- 举报接口接入 zod（`lib/schemas/report.ts`），`detail` 传数字不再穿透到服务层触发 TypeError。
- `fail('ERR', ...)` 改为可编程的业务错误码；`throw400('NOT_FOUND')` 改为 `throw404()`。

---

## 四、数据层（P0-5 / P1-11）

### 4.1 缓存

- `problem:stats` 的失效从**精确 delete** 改为 `deleteByPrefix` —— 写入键是三参变体（`problem:stats:{id}:{contest}:{viewer}`），精确删除此前**永远打不中**（`lib/problem/cache-invalidation.ts`、`lib/judge/worker.ts`）。
- `lib/cache.ts` 新增 **Redis Pub/Sub 失效广播**（`dsoj:cache:invalidate`）：`delete` / `deleteByPrefix` / `clear` 会通知其它实例清理自己的 L1，避免多实例读到最长一个 TTL 的旧值。Redis 不可用时静默降级为原行为。
- 内存与 Redis 的前缀匹配语义统一为 `matchesPrefix`（此前 `prefix:` vs `prefix*` 不一致）。

### 4.2 新增索引（`prisma/schema.prisma`）

| 集合            | 索引                                     | 支撑的查询                  |
| --------------- | ---------------------------------------- | --------------------------- |
| Submission      | `[assignmentSubmissionId]`               | 作业提交反查 / `updateMany` |
| Submission      | `[status, submittedAt]`                  | 全站状态统计 + 时间排序     |
| Submission      | `[contestId, userId, submittedAt]`       | 封榜期只看本人              |
| ContestProblem  | `[contestId, problemId]`、`[problemId]`  | 竞赛内题目反查、题目清理    |
| ClassAssignment | `[classId, createdAt]`                   | 作业列表默认排序            |
| Problem         | `[visibility, createdAt]`                | 题库导出/列表排序           |
| User            | `[isBanned, solvedCount]`、`[createdAt]` | 排行榜、后台统计            |

### 4.3 关系过滤（P1-5）已修复

Prisma 的 MongoDB 连接器不支持 relation filter（官方文档明确「On MongoDB, relation filters are not available」），但代码里还有两处：

| 位置                         | 原写法                                           | 现写法                                                                         |
| ---------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------ |
| `lib/contest/submissions.ts` | `where: { user: { role: { notIn: [...] } } }`    | 先查管理员 id（`role` 有索引，最多 500 条）再 `userId: { notIn }`              |
| `lib/user/public-info.ts`    | `where: { problem: { is: { isPublic: true } } }` | 先取最近 50 条提交，再按题目 `isPublic` 批量查一次并内存过滤（过滤后取 10 条） |

这两处此前一旦被请求链路命中就会抛错，并可能经熔断放大；修复后不再依赖 relation filter。

### 4.4 未做（需要单独评审）

- **计数器原子性**：`incrementProblemAcceptedCount` + `isFirstAccepted` 仍是两步非原子操作。修法是新增 `UserSolved(userId, problemId)` 唯一索引模型并把「首次 AC」改为插入冲突判定——这会引入新的集合与数据回填，**不适合与索引变更混在一批上线**。
- **双写事务**：作业提交与主提交的双写补偿未改。
- **迁移体系**：仍只有 `db push`，未引入 `scripts/migrations/*`。
- **缺失索引未全补**：`ClassAssignment.problemIds` / `objectiveQuestionIds` 等数组索引未加（Mongo 多键索引需评估基数）。

---

## 五、工程与运维（P2-8 ~ P2-12）

| 项         | 改动                                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CI 门禁    | `npm run lint` → **`npm run lint:ci`（`--max-warnings=0`）**；新增 `docker compose config -q` 校验；新增仅 push 触发的 `docker-build` job（buildx + gha 缓存）                       |
| compose    | `init: true`、`cap_drop: ALL`、`no-new-privileges`、`stop_grace_period: 30s`、`ulimits.nofile`、`pids_limit 512 → 1024`、`tmpfs 512m → 384m`、Redis 显式 `maxmemory` + `allkeys-lru` |
| Dockerfile | 新增镜像级 `HEALTHCHECK`（`/healthcheck-static`）；在 standalone COPY 处注明双份 `node_modules` 的成因与 esbuild 替代路径                                                            |
| 备份脚本   | `set -euo pipefail`、`BACKUP_DIR` 前缀白名单、`flock` 防重入、**追加 uploads + .env 打包**、`SHA256SUMS` 校验和                                                                      |
| README     | 修正与实现不符的三处声明：BullMQ（并未引入）、多实例加固（实际单实例）、drop capabilities/只读挂载（实际 `cap_drop: ALL`，未启用只读根文件系统）                                     |

**未做**：`read_only: true`（运行期写 `.next/cache` 与临时目录，未在真实镜像验证，贸然开启会导致启动失败）；Dockerfile 的 standalone 双份依赖清理（同上，需真实 build 验证）。

---

## 六、数据一致性（P0-5：首次 AC 原子化 + 迁移体系）

| 改动         | 文件                                                               | 说明                                                                                                                 |
| ------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| 唯一事实     | `prisma/schema.prisma` 新增 `UserSolved`                           | `@@unique([userId, problemId])`，把「首次通过」变成一次原子插入                                                      |
| 注册表       | `lib/user/solved-registry.ts`（新增）                              | `markUserSolved`（插入成功才 +1 solvedCount；11000 冲突即已通过）、`unmarkUserSolved`（重测回滚）、`countUserSolved` |
| 评测 AC 路径 | `lib/judge/worker.ts`                                              | 去掉「先 `$inc` 再 `isFirstAccepted`」两步，改 `markUserSolved`；并发 AC 只 +1                                       |
| 重测回滚     | `lib/submission/service.ts`                                        | 先用 `isFirstAccepted` 判断「是否唯一 AC」，是才 `unmarkUserSolved`（保留「用户还有别的 AC」语义）                   |
| 迁移执行器   | `lib/migrations/{types,registry,runner}.ts` + `migrate.ts`（新增） | `_migrations` 记录已执行条目；`--status` / `--dry-run` / `--only` / `--reconcile`                                    |
| 首个迁移     | `lib/migrations/2026-12-05-user-solved-backfill.ts`                | 聚合 AC 提交 → 按 (user, problem) 去重 → `$setOnInsert` 批量 upsert → 用 UserSolved 重算 `solvedCount`；幂等         |
| 对账         | `migrate.ts --reconcile`                                           | 只读输出：`solvedCount` vs UserSolved、`totalSubmit` vs 提交数、`totalAccepted` vs AC 提交数                         |
| 部署联动     | `scripts/bt-deploy.sh`、`Dockerfile`                               | db push 后自动跑 `migrate.ts`；镜像 COPY `migrate.ts`                                                                |

## 七、评测沙箱（P0-1）

| 改动           | 文件                                                        | 说明                                                                                                                                                                                       |
| -------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 沙箱封装       | `lib/judge/sandbox.ts`（新增）                              | bwrap 构造空 root：`/usr,/etc` 只读、`/proc`/`/dev`/`/tmp`、按原路径 bind `runner.sh`/`dsoj-watch`/工作目录/测点目录；`--unshare-all` + `--cap-drop ALL`；`--clearenv` + 白名单 setenv     |
| 执行器接入     | `lib/judge/executor-core.ts`                                | 命令组装交给沙箱层；沙箱不可用时行为与改造前**完全一致**（仅多一条一次性告警）                                                                                                             |
| 编译期也进沙箱 | `lib/judge/compiler.ts`                                     | 之前只有运行期隔离：选手源码可用 `#include "/app/.env"` 把密钥内容编进编译错误里带出来。现在 g++ 也在 bwrap 里（只读写工作目录），`__has_include` 探针实测：沙箱内看不到 → AC，关闭后 → CE |
| 启动自检       | `lib/judge/init.ts`                                         | 启动时解析一次（探测 + 用与真实执行同一套参数跑 `/bin/true`），模式写入日志                                                                                                                |
| 开关           | `JUDGE_SANDBOX=auto                                         | required                                                                                                                                                                                   | none`、`JUDGE_SANDBOX_BIN` | `required` fail-closed；`auto` 失败降级并告警 |
| 指标           | `/api/metrics`                                              | `judge_sandbox_enabled`（0/1）                                                                                                                                                             |
| 镜像/编排      | `Dockerfile`、`docker-compose.yml`                          | 安装 `bubblewrap`；**worker** 服务加 `seccomp=unconfined`（默认 seccomp 会拦掉创建 userns）                                                                                                |
| 文档/脚本      | `docs/JUDGE_SANDBOX.md`、`scripts/verify/sandbox-smoke.mjs` | 设计说明 + 对照实验验收脚本                                                                                                                                                                |

## 八、评测队列拆分（P0-2 第一步）

| 改动              | 文件                                | 说明                                                                                |
| ----------------- | ----------------------------------- | ----------------------------------------------------------------------------------- |
| 驱动判定          | `lib/judge/queue-driver.ts`（新增） | `JUDGE_QUEUE_DRIVER=memory                                                          | redis`+`JUDGE_WORKER_ENABLED`；默认 memory，行为不变 |
| Redis Stream 队列 | `lib/judge/stream-queue.ts`（新增） | XADD / XREADGROUP / XACK / XAUTOCLAIM；`judge:queued:<id>` 去重标记；`MAXLEN ~100k` |
| 投递分流          | `lib/judge/queue.ts`                | `addJudgeJob()` 在 redis 驱动下 XADD；worker 取到后调本地 `add()`，不会回环         |
| 队列就绪判定      | `lib/judge/queue.ts`                | `hasPending()` 兼顾本地队列与 Stream 标记，PENDING 重投不重复                       |
| worker 消费桥接   | `lib/judge/worker.ts`               | Stream → 本地队列；**执行完成才 ACK**；接管消息打日志                               |
| 独立进程入口      | `judge-worker.ts`（新增）           | 无 HTTP/WS，只做消费 + 恢复巡检；SIGTERM 优雅关闭                                   |
| 启动开关          | `server.ts`                         | `JUDGE_WORKER_ENABLED=false` 时 API 不启动 worker，并打印拓扑校验结果               |
| compose           | `docker-compose.yml`                | 新增 `worker` 服务（`profiles: ['split']`，默认不启动）；健康检查用 pgrep           |
| 指标/探针         | `/api/metrics`、`/api/health/ready` | redis 驱动下额外暴露 `judge_stream_length/pending/consumers`                        |
| 文档              | `docs/JUDGE_QUEUE.md`（新增）       | 两种拓扑对比、切换步骤、失败模式排查表                                              |

**设计取舍**：只把「可靠投递」交给 Stream，执行链路（并发控制 / 内存门控 / 逐测点进度 / 终态写库 / 首次 AC / WS 推送）原样复用——这是能在真实环境快速验证、且不破坏既有行为的关键。

## 九、第二批：可观测性 / 审计 / 校验 / 前端

### 6.1 可观测性

| 新增                          | 说明                                                                                                                                                                                                     |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health/ready`       | 就绪探针：真实 ping MongoDB / Redis，回报评测队列深度；DB 不可用 → 503，Redis 异常 → 200 + `degraded`。**不包 withApi**，避免熔断打开时探针也拿不到细节                                                  |
| `GET /api/metrics`            | Prometheus 文本格式（零依赖）：uptime / RSS / heap / 队列 waiting+active / L1 缓存条目数 / 构建信息。`METRICS_TOKEN` Bearer 或 SYSTEM_ADMIN 才可访问，否则返回 **404**（不暴露端点存在）                 |
| `lib/redis-ready.ts`          | 冷启动统一等待连接就绪，供探针/限流/缓存共用，消除「正在连接被当成挂了」                                                                                                                                 |
| `lib/observability/alerts.ts` | **告警 webhook**（默认关闭）：每分钟巡检「沙箱未启用 / 数据库不可用或变慢 / Redis 不可用 / 队列积压 / PEL 长期未 ACK」，同规则 15 分钟冷却，payload 带 `text` 兼容飞书/Slack；发送失败只记日志不影响业务 |

### 6.2 审计日志

`lib/audit.ts` 提供 `writeAuditLog` / `auditAdminWrite`，并在 `withApi.admin` / `withApi.systemAdmin` 的**写方法**上自动埋点：

- 记录 `action=ADMIN_<METHOD>`、`resource=path`、`details.status`、`ip`、`ua`、`userId`；
- **越权尝试也留痕**：`actor` 在权限判定之前记录，403 也会落一条；
- 写失败只 `warn`，绝不阻断业务；UA 截断 512 字符。

**非管理入口的关键动作也补齐了**（此前只有管理端写操作有痕迹）：

| 动作                 | `action`                                   | 说明                                                                       |
| -------------------- | ------------------------------------------ | -------------------------------------------------------------------------- |
| 登录成功 / 失败      | `auth.login.success` / `auth.login.failed` | 失败记录用户名（截断 64）+ 错误码，**不记密码**；用于撞库/暴力破解事后排查 |
| 申请重置密码         | `auth.password.reset_requested`            | 记 `userId` + **脱敏邮箱**（`a***@example.com`），不落完整地址             |
| 重置密码完成         | `auth.password.reset`                      | 记 `userId` + IP/UA，`tokenVersion` 已递增（旧会话失效）                   |
| 整库恢复（管理员）   | `backup.restore`                           | 记操作人、包大小、是否允许覆盖、成功/失败与失败原因                        |
| 整库恢复（空库引导） | `backup.restore.setup`                     | 无登录态，记 IP/UA + 包大小                                                |

> 登录失败也写一条审计是否会放大写压力？登录本身有「IP 路由桶 10/min + 账号锁定」，且 `writeAuditLog` 内部吞错，实测 401/403 场景各落一条，不影响响应时间。

### 6.2.1 前端自动刷新（/submissions）

有未终态提交（`PENDING/JUDGING/RUNNING`）时每 5 秒**静默**刷新一次列表，终态后自动停：

- 仅页面可见时轮询（`document.visibilityState`），后台标签页不打扰；
- 静默模式不显示骨架、失败不清空列表（网络抖动不该把已渲染的行清掉）；
- 没有为此引入轮询库，也没订阅 socket——列表页只需「等结果」这一件事。

### 6.3 输入校验（zod）

| 接口                                              | schema                                                                |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| `POST /api/reports`                               | `lib/schemas/report.ts`（`detail` 传数字曾导致 TypeError → 全站熔断） |
| `POST /api/classes/[id]/notes`                    | `lib/schemas/class.ts`（标题 200 / 内容 50000 / 标签 ≤20）            |
| `POST /api/classes/[id]/requests`                 | 同上（申请说明 ≤500）                                                 |
| `POST /api/trainings`、`PUT /api/trainings/[id]`  | `lib/schemas/training.ts`（枚举/长度/ObjectId 数组）                  |
| `POST /api/admin/announcements`、`PATCH .../[id]` | `lib/schemas/announcement.ts`（含「时间格式必须可解析」）             |

统一走 `readJson(req, schema)`：类型不符直接 `400 VALIDATION`，不再穿透到 Prisma 变成 500。

### 6.4 前端

| 项         | 改动                                                                                                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 错误边界   | 新增 `app/admin/error.tsx`、`app/classes/[id]/error.tsx`、`app/problem/[id]/error.tsx`：局部失败只替换内容区，不再整站替换                                                              |
| 列表页 SSR | `/contests` 改为 server component（`app/contests/page.tsx` + `ContestsView.tsx`），服务端取首屏数据、客户端首屏不再发请求；顺带补上 `ListPublicContestsResult` 漏声明的 `duration` 字段 |
| 表单 a11y  | 设置页偏好（通知开关改成 `label[for]` 关联 + `aria-describedby`）、个人资料（昵称/简介/用户名）、创建竞赛弹窗（8 个字段）补齐 `htmlFor`/`id`                                            |

### 6.5 可复用验收脚本

`scripts/verify/runtime-smoke.mjs`（+ `run.sh`）把运行时验收固化为 **22 项断言**：健康/就绪、metrics 鉴权、登录会话、CSRF、缓存失效、评测 AC、心跳、缓存订阅、审计日志、**SSR HTML 直出**、**schema 负向**、**a11y 关联**。

## 十、列表页 SSR（P2-1 续）

`/contests` 的范式（服务端取首屏 → 序列化交给客户端视图 → 交互仍走客户端）已推广到 4 个列表页：

| 页面           | 改动                                                                                                                                                                                      | 首屏效果                                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `/training`    | `page.tsx` 改为 server component，调用 `listPublicTrainingsAdvanced(1, 24, { categoryType: 'official' })`；原页面拆成 `TrainingListView.tsx`（client），接收 `initial` 并跳过首屏重复请求 | 首屏 HTML 直接含真实题单卡片（56KB），不再先渲染骨架                                                                                        |
| `/rank`        | `page.tsx` 调用 `listRankingByPeriod('total', 1, 50)`；`RankView.tsx` 接收 `initial`，挂载时只补「我的排名」，不重复拉榜单                                                                | 首屏 HTML 直接含前 50 名（37KB）                                                                                                            |
| `/classes`     | `page.tsx` 调用 `listClasses(...)`；`ClassesView.tsx` 接收 `initial`（含 `showMyClasses`）并跳过首屏重复请求                                                                              | 首屏 HTML 直接含班级卡片（75KB）。**同时理顺筛选语义**：原来默认「我的班级」，未登录直接 401 只能显示空态；现在登录看我的、未登录看公开班级 |
| `/submissions` | `page.tsx` 服务端按登录态分流：未登录 `redirect` 到登录页、普通用户只取自己、管理员取全站；`SubmissionsView.tsx` 接收 `initial`                                                           | 管理员首屏 104KB（含「全站提交记录」与提交者）、普通用户 35KB；伪造 `?userId=` 不影响服务端口径                                             |

设计要点：

- **失败降级**：服务端取数异常时传 `loaded: false`，客户端照旧自己请求，页面不会白屏。
- **不改变交互语义**：筛选/翻页/无限滚动/socket 刷新仍在客户端，只是少了首屏那次往返。
- **`force-dynamic`**：三个页面都依赖登录态/实时数据，且必须避免 `next build` 预渲染时连库。
- **首屏筛选由服务端决定**：`/classes` 把 `showMyClasses` 作为初始值传下去，避免「服务端取的是我的班级、客户端默认是公开班级」这种 hydrate 后串数据的问题。

## 十一、剩余路线图（本次未做，按优先级）

1. **拆 worker 服务 + Redis Stream 持久队列**（已完成第一步）——驱动/独立进程/compose profile/指标/文档均已落地；剩余：取消语义跨进程、优先级队列、worker 级指标（见 docs/JUDGE_QUEUE.md §6）。
2. **评测真沙箱**（已完成 bwrap 版本）——命名空间 / 只读根 / 无网络 / 源码与测点不可见已落地并验证；剩余：编译期也进沙箱、seccomp 策略、cgroup 级配额（见 docs/JUDGE_SANDBOX.md §6）。
3. **计数器原子性 + 迁移体系**（已完成）——`UserSolved` 唯一索引替代「先 inc 再查」两步；迁移执行器 + 首个回填迁移 + 对账报告已落地；剩余：`totalAccepted` 在封榜场景下的重算口径（见 §10）。
4. **前端首屏**（已完成）——`/contests`、`/training`、`/rank`、`/classes`、`/submissions` 均已服务端取数（见 §10）；剩余为组件拆分与 a11y。
5. **可观测性**（已完成基础）——`/api/metrics`、`/api/health/ready`（含队列深度/沙箱标记/Stream 指标）已落地；剩余：告警 webhook（把 `judge_sandbox_enabled=0`、`judge_stream_lag` 持续增长等推出去）。
6. **审计日志全覆盖**（进行中）——`withApi` 已自动覆盖管理端写操作；还差「登录失败 / 密码重置 / 恢复操作」等非管理入口。
7. **zod 覆盖剩余高危写接口**（已完成主体）——`/api/reports`、`/api/trainings`、`/api/classes/[id]/notes`、`/api/classes/[id]/requests`、`/api/admin/announcements` 已接入；剩余 admin settings / 备份恢复参数。
8. **SSRF 模块接入**（评估后不适用）——服务端没有用户可控 URL 的 HTTP 出站请求；模块保留给未来出站能力（见 §12.7）。
9. **前端 a11y / 千行组件拆分 / 深色模式**（8d）——见审查报告 §六。

---

## 十二、验证记录

### 7.1 静态门禁（Windows + Linux 双跑）

| 检查                                  | 结果                                                         |
| ------------------------------------- | ------------------------------------------------------------ |
| `npm run typecheck`                   | ✅ 0 error（Windows / WSL 双平台）                           |
| `npm run lint:ci`（--max-warnings=0） | ✅ 0 error / 0 warning                                       |
| `npm test`                            | ✅ 27 files / 349 tests                                      |
| `prisma validate`                     | ✅ schema valid                                              |
| `npm run build`                       | ✅ Windows 与 WSL 均成功（101 静态页 + middleware 全部编译） |

### 7.2 运行时验证（WSL：原生 mongod 副本集 rs0 + redis + g++）

在 WSL 里跑起了完整链路（Linux 侧副本 + 独立库 `dsoj_verify3`），用 3 个脚本做了 5 轮验收（合计 48 项断言；合并进仓库后为 22 项）：

| 验收项                                                                                  | 结果                                   |
| --------------------------------------------------------------------------------------- | -------------------------------------- |
| `/api/health`、`/api/health/ready`（真实 ping DB/Redis）                                | ✅ 200，mongo.ok / redis.ok 均 true    |
| `/api/metrics` 无凭证 404 / Bearer 200 且含队列指标                                     | ✅                                     |
| 注册首用户 → `SYSTEM_ADMIN`、`/api/auth/me`                                             | ✅                                     |
| CSRF：写请求缺 token → 403 `CSRF_INVALID`                                               | ✅                                     |
| 题目创建 → 读取（写缓存）→ 更新 → 再读（**缓存立即失效**）                              | ✅ 标题立即可见，没有等 TTL            |
| 双桶限流：IP 桶=6/min 时第 7 个请求 429 且 `scope=global`                               | ✅                                     |
| 路由桶：登录连续失败 → 429 且 `scope=route`                                             | ✅（限流生效的副作用，也验证了路由桶） |
| **评测端到端**：建题 + 测点 → 提交 C++ → 轮询到 **AC 2/2**                              | ✅ time=1ms mem=92KB                   |
| **评测心跳**：Python 睡 4s 的任务，评测期间 `judge:active:<id>` 存在，结束后被清除      | ✅                                     |
| **崩溃恢复**：JUDGING+10min+无心跳 → SE；有心跳 → 保持 JUDGING；删心跳后 ≤60s 巡检判 SE | ✅ 三条用例全过                        |
| `/api/setup/restore` 在已初始化站点                                                     | ✅ 403 `ALREADY_BOOTSTRAPPED`          |
| 封禁账号登录：错误密码 → 401（不泄露）；正确密码 → 403 且提示封禁                       | ✅                                     |
| 班级笔记：`title` 传数字 → 400 `VALIDATION`；合法请求 → 201                             | ✅                                     |
| 审计日志：管理端 POST/PATCH 自动落 `AuditLog`（action/resource/status/ip）              | ✅ 已查到 `ADMIN_POST`、`ADMIN_PATCH`  |
| 索引：本次新增 10 个索引在库中全部存在                                                  | ✅ `INDEX_MISS=0`                      |
| 跨实例缓存失效订阅（`PUBSUB NUMSUB ≥ 1`）                                               | ✅                                     |
| **列表页 SSR**：`/contests` 的 HTML 里直接含新建竞赛标题（不依赖 JS）                   | ✅                                     |
| **schema 负向**：公告 `title=123`、非法时间、题单 `title=123` → 400 `VALIDATION`        | ✅                                     |
| **表单 a11y**：`/settings?tab=preferences` 的 HTML 含 `id="notif-*"`、`label[for=...]`  | ✅                                     |
| `scripts/verify/runtime-smoke.mjs` 合并后 22 项断言                                     | ✅ 22/22                               |

### 9.3 拆分拓扑验收（WSL 真实环境）

用 `scripts/verify/split-queue-smoke.mjs` 在 WSL 跑 `API(redis 驱动 + worker 关闭) + 独立 worker`：

| 验收项                                                                                                                         | 结果                                                   |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| API 启动日志出现「JUDGE_WORKER_ENABLED=false：本进程不启动评测 Worker」                                                        | ✅                                                     |
| 无 worker 时提交停在 `PENDING`（任务不丢）                                                                                     | ✅                                                     |
| 消息进入 Stream（`XLEN judge:queue ≥ 1`）+ 去重标记 `judge:queued:<id>` 存在                                                   | ✅                                                     |
| 拉起 worker 后任务被消费并 **AC**                                                                                              | ✅                                                     |
| 执行完成后 `XPENDING` 归零（已 ACK）、去重标记清理                                                                             | ✅                                                     |
| `/api/metrics` 暴露 `judge_stream_length` / `judge_queue_driver_redis`                                                         | ✅                                                     |
| **worker 崩溃接管**：`kill -9` 正在执行的 worker → 消息留在 PEL → 新 worker 用 `XAUTOCLAIM` 60s 后接管 → 任务仍到 AC，PEL 清空 | ✅ 8/8（w2 日志有「接管了其它 worker 未 ACK 的任务」） |
| 切回默认拓扑（memory + 内嵌 worker）后三套冒烟回归                                                                             | ✅ 21 + 13 + 14 全过                                   |

> 过程中踩到并修掉的两个**真问题**：
>
> 1. **ACK 丢失**：ACK 若是 fire-and-forget，进程在「任务完成 → 退出」窗口里可能来不及发送，消息留在 PEL 会被 60s 后重投并**重复评测**。现在 ACK 串成链，`disposeWorker()` 退出前 `await flushStreamAcks(2000)`；并且接管到已终态提交时只 ACK 不重跑。
> 2. **测试脚本的 kill 打不中**：`pkill -f 'tsx .*judge-worker'` 只杀到 `sh` 包装器（node 进程的 argv 里是 `tsx/dist/...`，没有空格），导致「接管」结论最初是假的；改用 `pkill -f '[j]udge-worker\.ts'`（方括号避免匹配到自身）后才真正验证到接管。

### 10.4 沙箱对照实验（WSL 真实环境）

用 `scripts/verify/sandbox-smoke.mjs` 做**对照实验**（同一个 Python 探针，在选手进程内检查 `<repo>/.env` 可读性、`127.0.0.1:27017` 连通性、`data/testdata` 可写性）：

| 阶段      | 服务配置                 | 探针输出                  | 结论                                                             |
| --------- | ------------------------ | ------------------------- | ---------------------------------------------------------------- |
| 对照      | `JUDGE_SANDBOX=none`     | `LEAK OPEN WROTE`         | 漏洞真实存在且可观测（读得到密钥、连得上 Mongo、写得进应用目录） |
| 实验      | `JUDGE_SANDBOX=required` | `SAFE BLOCKED RO`         | 源码/密钥不可读、网络不可达、只读根生效                          |
| 实验+判定 | `RUN_EXTRA=1`            | AC / TLE / MLE / RE 全对  | 沙箱不改变判定语义                                               |
| 回归      | `JUDGE_SANDBOX=auto`     | 21 + 13 + 14 全过         | 沙箱开启后无功能回归                                             |
| 指标      | `/api/metrics`           | `judge_sandbox_enabled 1` | 可观测                                                           |

> 沙箱实现过程中修掉的两个问题：`selfTest` 最初少 bind 了 `/lib`、`/lib64` 软链（`/bin/true` 找不到动态链接器）；沙箱状态原本是模块级变量，Next.js 的 server.ts 图与 route handler 图各有一份实例，导致 `/api/metrics` 读到 `none`——改为挂 `globalThis`。

### 11.5 首次 AC 原子性与迁移（WSL 真实环境）

| 验收项                                         | 结果                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `npm run db:migrate -- --status` / `--dry-run` | ✅ 正确显示「未执行」与预估（37 条 UserSolved），dry-run 不写 `_migrations`                |
| `npm run db:migrate`                           | ✅ 回填 37 条；**再跑一次为 0 条**（记录在 `_migrations`，幂等）                           |
| `npm run db:reconcile`                         | ✅ 0 漂移（solvedCount / totalSubmit / totalAccepted 全部一致）                            |
| **并发 4 条 AC**（同一用户同一题同时提交）     | ✅ `UserSolved` 只有 1 行，`solvedCount` 只 +1（旧实现是「先 inc 再查」，并发会漏计/双计） |
| **重测（rejudge）后再 AC**                     | ✅ `solvedCount` 不变、`UserSolved` 仍 1 行（不重复计数）                                  |
| 全量冒烟（含评测 AC 链路）                     | ✅ 21 + 13 + 14 全过                                                                       |

> 迁移链路上修掉的问题：dry-run 时 `UserSolved` 还是空集合，按它重算 `solvedCount` 会得到「所有用户都应为 0」的误导结论——改为 dry-run 跳过重算并说明预期；另外重测回滚必须保留「用户还有别的 AC 时不回滚」的旧语义，只把删除动作交给注册表。

### 12.6 列表页 SSR（WSL 实测）

| 页面        | HTTP | 首屏 HTML                                                 | 结论           |
| ----------- | ---- | --------------------------------------------------------- | -------------- |
| `/training` | 200  | 56,168 字节，含真实题单内容，**不含**骨架 `animate-pulse` | 首屏即真实数据 |
| `/rank`     | 200  | 37,866 字节，含用户名（`verifyadmin`）与「解题」字样      | 首屏即真实榜单 |

> 注意：这是 `curl`（不执行 JS）的结果，能证明数据在服务端已渲染；客户端 hydrate 后不再重复请求首屏数据由 `skipNextFetch` 逻辑保证。

### 12.7 编译期沙箱与告警 webhook（WSL 实测）

| 验收项                                                                      | 结果                                                                                                                                                                              |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 编译期沙箱（`JUDGE_SANDBOX=auto`）：`#if __has_include("<repo>/.env")` 探针 | ✅ AC —— 沙箱内看不到应用目录                                                                                                                                                     |
| 对照（`JUDGE_SANDBOX=none`）                                                | ✅ CE，且错误信息含 `COMPILE_SANDBOX_LEAK` —— 证明不隔离时确实能读到                                                                                                              |
| 沙箱开启后全量冒烟（编译仍走 sandbox）                                      | ✅ 21 + 13 + 14 全过（编译时间无可见变化）                                                                                                                                        |
| 告警 webhook：本地 9999 接收端 + `JUDGE_SANDBOX_BIN=/nonexistent` 制造降级  | ✅ 收到 POST，`text` 含「【大山OJ】[warning] 评测沙箱未启用」，`details.mode=none`                                                                                                |
| 告警冷却/开关/异常吞掉                                                      | ✅ `tests/alerting.test.ts` 7 项（未配置不发送、冷却期内只发一次、5xx 也进冷却、transport 抛错不外泄）                                                                            |
| `/classes` SSR                                                              | ✅ 首屏 HTML 含班级名（75KB），无骨架                                                                                                                                             |
| `/submissions` 三种首屏语义                                                 | ✅ 未登录 → 307 `/login?redirect=%2Fsubmissions`；管理员 → 200（104KB，含「全站提交记录」+ 提交者）；普通用户 → 200（35KB，无管理员标题），且伪造 `?userId=` 参数不改变服务端口径 |

### 12.8 两项「评估后不做」的结论（留档，避免以后重复讨论）

| 项                         | 结论         | 依据                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-8 SSRF 接入 `safeFetch` | **不适用**   | 全仓库服务端没有「目标 URL 由用户/管理员输入」的 HTTP 出站请求：客户端 `fetch()` 均为相对路径；COS 走 SDK、邮件走 nodemailer（都是管理员配置的 TCP 端点，且自建 MinIO/SMTP 用内网地址是合法场景，不能用「禁止私网 IP」一刀切）。`lib/security/safe-fetch.ts` 保留给未来新增的出站 HTTP 能力（如 webhook） |
| `totalAccepted` 封榜口径   | **已有回补** | 解冻封榜时 `app/api/admin/contests/[id]/unseal` 会调用 `applyDeferredGlobalStatsAfterSealUnlock` → `recountProblemSubmissionStats`，把封榜期间跳过的计数补回。因此 `migrate.ts --reconcile` 里「totalAccepted 与 AC 提交数不一致」只在**仍在封榜**的竞赛上出现，属预期差异                                |

### 7.3 运行时测试发现的 4 个真问题（已修）

这些问题**纯静态检查发现不了**，是这次搭起 WSL 环境后才暴露的：

1. **就绪探针把「正在连接」当成「挂了」**：ioredis 冷启动 `status=connecting`，探针直接返回 degraded，编排层会误摘流量。
   → `lib/redis-ready.ts` 统一「先 connect 再等 ≤800ms」，探针/限流/缓存三处共用。
2. **启动瞬间限流与缓存误降级**：首个请求早于 Redis 连接就绪 → 限流退回内存、缓存只写 L1、失效广播发不出。
   → 同上，冷启动不再假降级（日志里那条 `Redis 不可用，降级为内存存储` 已消失）。
3. **Pub/Sub 订阅从未建立**：`duplicate()` 拿到的新连接还没 ready 就 `subscribe()`，异常被 catch 吞掉——单机看不出，**多实例才暴露为「缓存永不失效」**。
   → 订阅前 `waitForRedisReady`，成功后打印「已订阅跨实例失效频道」。
4. **恢复逻辑的「不可判定 = 全部死亡」**（最严重）：Redis 未就绪时 `filterAliveSubmissions` 返回空集，等于判定「没有任何任务在跑」，会把**所有** JUDGING 提交误杀成 SE——恰好是这次想修的 bug。
   → 新增 `heartbeatAvailability()`：`ok` / `unconfigured`（单实例）/ `unavailable`（**跳过本轮，绝不默认没人活着**）。
   同时补了「启动后 5s 兜底巡检」：崩溃重启时旧进程恢复租约尚未过期（TTL 120s），启动恢复会被跳过，没有兜底就要干等 60s。

### 7.4 新增/修复的测试

- `tests/judge-recovery-policy.test.ts`（8 例）：心跳/宽限期/非法时间/顺序。
- `tests/report-schema.test.ts`（7 例）：`detail` 类型、长度、ObjectId、白名单、strict。
- `tests/route-pattern.test.ts`（6 例）：ObjectId/数字段归一、固定路径不误伤、不同 id 同桶。
- `tests/api.test.ts` 重写为「按 `API_TEST_BASE_URL` 启用、默认跳过」的真冒烟（原先硬编码 3000 且期待管理员接口匿名 200）。
- `scripts/verify/runtime-smoke.mjs` + `run.sh`：把上述运行时验收固化成可复用脚本（15 项断言，支持 `REDIS_CLI` / `MONGO_URI` 可选断言）。

---

## 十三、发布链路：GitHub Actions 构建镜像（2026-12 已投产）

### 13.1 为什么换掉「服务器构建」

服务器 4G 内存 / 40G 盘，`docker build` 不受 compose `mem_limit` 约束：

- `next build` 峰值数 GB → swap 抖动 → sshd / nginx / 宝塔面板全部无响应，且**不触发 OOM killer**，只能强制重启；
- BuildKit 缓存与悬空镜像持续吃盘，40G 很快告急，写满后 I/O 卡死（表现同样是假死）。

把构建移到 GitHub Actions 后，服务器只 `docker pull`：**没有构建内存峰值，也不产生构建缓存**。

### 13.2 验证结论（已投产）

| 项                                                     | 结果                                                    |
| ------------------------------------------------------ | ------------------------------------------------------- |
| GitHub `CI`（verify：typecheck / lint / test / build） | ✅ 通过                                                 |
| GitHub `Release Image #1`（构建并推送）                | ✅ 通过，构建+推送 4m21s（总计 4m59s）                  |
| 服务器 `bt-deploy.sh --image <ref>` 部署               | ✅ 成功（真实环境验证）                                 |
| 服务器构建缓存                                         | 不再产生，可 `docker builder prune -af` 一次性回收数 GB |
| 阿里云 ACR 推送（`Release Image #12`，2026-12）        | ✅ 成功；服务器从 ACR 拉取并部署                        |

### 13.3 组成

| 文件                                 | 作用                                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.github/workflows/release.yml`      | push `master/main`、`v*` tag、手动触发 → 构建并推送 `sha-<7位>` / `latest` / git tag；镜像带 label `dsoj.frontend-url`；GHA 缓存 `mode=min`                                                            |
| `scripts/bt-deploy.sh --image <ref>` | `docker pull` → `docker tag <ref> oj-platform:app` → 跳过源码构建与构建期资源预检；校验镜像 label 与 `.env` 是否一致                                                                                   |
| `.github/workflows/ci.yml`           | 删除与发布重复的 `docker-build` 任务（每次 push 省约 5 分钟额度）；action 升级到 Node 24 版本（checkout/cache v5、setup-node v5、github-script v8、docker login v4 / setup-buildx v4 / build-push v7） |

### 13.4 硬约束

1. `NEXT_PUBLIC_*` **构建期固化**：GitHub 变量 `FRONTEND_URL` 必须与服务器 `.env` 一致；改域名要重跑 Release Image，只改服务器 `.env` 无效（脚本会告警）。
2. 镜像只构建 `linux/amd64`；换 ARM 需在 workflow 加 `platforms`。
3. 私有仓库有 Actions 额度（免费 2000 分钟/月），公开仓库免费；同分支并发只保留最新一次。
4. 回滚必须用不可变的 `sha-<7位>` 标签，**不要用 `latest`**。
5. 镜像仓库需设保留策略（TCR/ACR 建议留最近 10 个 tag；GHCR 需手动清理）。

### 13.5 与源码构建的关系

两条路径并存、互不影响：日常升级用 `--image`；首次部署或 Actions 不可用时用 `bash scripts/bt-deploy.sh --yes`（源码构建，带资源守卫、构建前预检与垃圾回收，见《部署资源保护》）。

### 13.6 国内镜像仓库：阿里云 ACR 已投产（2026-12）

**背景**：GHCR 跨境拉取实测 **0.08 MB/s**（1GB 镜像约 3.5 小时），完全不可用；公共 GHCR 代理（nju 502 / DaoCloud token 403）也不稳定。

**结论**：改用阿里云 ACR 个人版（免费）作为主仓库，服务器从国内拉取；GHCR 可通过 `MIRROR_REGISTRY` 保留一份保底。

**最终配置**（GitHub → Settings → Secrets and variables → Actions）：

```
Variables: REGISTRY=crpi-xxxxxxxxxxxx.<region>.personal.cr.aliyuncs.com   # 只填域名
           IMAGE_NAMESPACE=dsoj
           IMAGE_NAME=dsoj                                               # 与 ACR 仓库名一致
           MIRROR_REGISTRY=ghcr.io                                       # 可选，双推保底
Secrets:   REGISTRY_USERNAME / REGISTRY_PASSWORD                         # 必须放 Secrets
           MIRROR_USERNAME / MIRROR_PASSWORD                             # 可选
```

**过程中修掉的四个问题**（都已加校验，不要回退）：

| 报错                                                           | 根因                                              | 修复                                |
| -------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------- |
| `push access denied, repository does not exist`                | 镜像名默认 `dashan-oj`，与 ACR 仓库 `dsoj` 不一致 | 新增 `IMAGE_NAME` 变量              |
| 路径重复成 `.../dsoj/dsoj/dsoj/dsoj`                           | `REGISTRY` 填了完整仓库地址                       | 工作流校验 `REGISTRY` 只能是域名    |
| `unknown manifest class for application/vnd.oci.empty.v1+json` | buildx 默认附加 provenance/SBOM 清单，ACR 不认    | `provenance: false` / `sbom: false` |
| 登录 Unauthorized 无细节                                       | 凭据缺失或放在 Variables                          | 新增「校验仓库凭据」fail-fast 步骤  |

**部署**：`sudo bash scripts/bt-deploy.sh --image <ACR host>/dsoj/dsoj:sha-xxxxxxx --yes`（服务器首次需 `docker login <ACR host>`）。

---

## 十四、API 响应压缩与首屏 JS 瘦身（2026-12）

### 14.1 API JSON 压缩（`lib/http/api-compression.ts`）

**问题**：自定义 `server.ts` 用 `app.getRequestHandler()` 接管请求，Next 的 `compress` 只覆盖它自己的页面响应。
生产实测：页面 HTML 是 `content-encoding: gzip`，但 `/api/*` 的 JSON **完全没有压缩**（每次 5–10KB 明文）。

**做法**：在请求进入 Next 之前给 `res` 装一层 gzip 钩子：

- 仅处理 `Content-Type: application/json`；`zip` / `ndjson` / `event-stream` / 带 `content-disposition` 的下载一律跳过；
- 客户端 `Accept-Encoding` 不含 `gzip`（或带 `no-gzip`）时不动；
- 已带 `Content-Encoding` 的不重复压缩；
- `content-length` 已知且 < 1KB 时不压（避免小响应白费 CPU）；
- 压缩失败时降级为原样输出；
- 关闭开关：`API_GZIP=off`。

实现上踩了两个 Node/Next 的坑（都已在代码注释里写明）：

1. **隐式响应头**：Next 有时先 `res.write()` 再自动写头，调用的是 `writeHead(statusCode)`（不带 headers），真实响应头在 `res.getHeaders()` 上——必须合并两者才能判定 `content-type`；
2. **`content-length` 残留**：Next 可能已用 `setHeader` 设置过长度，只删传入对象里的键不会覆盖它，客户端会按旧长度截断，body 只剩 10 字节 gzip 头——必须同时 `res.removeHeader('content-length')`；
3. **结束时机**：不能把 `rawEnd()` 放进 `gz.end(callback)`（回调可能早于最后一批 `'data'`），必须等 gzip 的 `'end'` 事件。

**实测**（生产模式）：

| 请求                                   | 未压缩  | gzip  | 降幅     |
| -------------------------------------- | ------- | ----- | -------- |
| `GET /api/problems?page=1&pageSize=20` | 5,292 B | 928 B | **−82%** |

解压后 JSON 与未压缩响应逐字节一致（脚本断言 `identical=true`），页面 HTML 压缩不受影响。

### 14.2 题面代码块高亮改为按需加载

**问题**：`ProblemDescription` 静态引入 `MarkdownRenderer` → `MarkdownContent`；后者又静态引入 `MarkdownCodeBlock`
→ `react-syntax-highlighter`（PrismLight + 8 种语言包）。题面在首屏，等于每打开一道题都要先下载整个高亮器
（构建产物里这一坨合成一个 600KB+ 的 chunk）。

**做法**：

- 新增 `components/common/MarkdownCodeHighlight.tsx`，只放高亮器与 **cpp / c / python** 三种语言（平台已移除 Java/JS/TS 评测）；
- `MarkdownCodeBlock` 改为外壳（语言标签 + 复制按钮 + 内容），通过 `next/dynamic(..., { ssr: false })` 懒加载高亮器；
- 客户端挂载前渲染纯文本 `<pre class="markdown-code-fallback">`，**SSR 内容不丢、SEO 正常**；
- 用 `useSyncExternalStore` 判断是否已到客户端（比 `useEffect + setState` 更符合并发语义，也避开 `react-hooks/set-state-in-effect`）。

**实测**：题目页 SSR HTML 仍包含代码正文与回退容器（`markdown-code-fallback` + `int main()`），高亮器不再进首屏包。

### 14.3 复核中确认「已经做得很好、无需再动」的点

| 项              | 结论                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------ |
| 列表查询        | `/api/submissions`、`/api/problems` 都是轻量 `select`，不返回 `code`/`testResults`/`description` |
| 头像            | 服务端 `sharp` 已把头像压成 400×400 WebP + 100×100 缩略图（约 30–50KB），**不是**原图直出        |
| 鉴权            | 用户信息 60s 进程缓存（LRU 1w）+ 多实例吊销戳                                                    |
| 限流            | 双桶合并为一次 Lua 调用（1 RTT）                                                                 |
| 缓存            | L1+Redis、inflight 去重、Pub/Sub 跨实例失效，排行榜 60s                                          |
| 首页 / 作业统计 | 均为批量/聚合查询，无 N+1                                                                        |
| 判题            | 测试点磁盘缓存 + 编译缓存（100 条）                                                              |
| 页面            | 5 个列表页 SSR；编辑器/提交列表/统计面板均已 `next/dynamic`                                      |

### 14.4 仍可做但本次未动

- `motion`（约 348KB raw）在多个首屏页面静态引入，只用于淡入动画，可换 CSS；
- 通知列表未 `select`，且 `count` 调了两次（total/unread），可并成一次；
- 题目搜索用 `contains insensitive`（无索引），万级题量后再考虑 Mongo text index；
- `/api/metrics` 缺 cache hit/miss 与判题耗时直方图。

---

## 十五、性能收尾：题库列表缓存 / 通知查询 / 缓存与判题指标（2026-12）

### 15.1 公共题库列表整页缓存（20s）

**问题**：分页分支除了 `findMany + count`，还要对本页 20 道题做**两次 `groupBy` 聚合**（提交数 / AC 数）
用于实时校准计数——这是列表接口最重的一段，而题库列表又是最高频页面。

**做法**：结果整体进 `cache.get('problem:list', [page, pageSize, search, difficulty, tag])`，TTL 20s；
`numbers` 分支（竞赛按题号加题）**不走缓存**，必须实时。

**失效**：`clearProblemCache()` 增加 `deleteByPrefix('problem:list')`，题目创建/更新/删除、测点变更后立即失效。

**实测**（WSL，3 次连续请求）：

| 指标                               | 结果                              |
| ---------------------------------- | --------------------------------- |
| `app_cache_misses_total`           | 0 → 1（首请求回源，后两次命中）   |
| `app_cache_hits_total{layer="l1"}` | 0 → 2                             |
| 新建题目后立即搜索                 | ✅ 立刻出现在列表里（缓存已失效） |

> 关于「给题目搜索加 text index」：**没有采纳**。MongoDB text index 对中文按空格/标点分词，
> 「二分」无法命中「二分查找」（整串是一个 token），加索引反而会让中文搜索变差。
> 保持 `contains` 语义 + 列表缓存是当前数据规模下的更优解；等题量到万级且需要真正的分词搜索时，
> 应该引入 Atlas Search / Elasticsearch，而不是 Mongo text index。

### 15.2 通知列表字段白名单

`listNotifications` 的 `findMany` 增加显式 `select`（id/type/title/content/link/isRead/createdAt），
避免未来模型新增字段时被自动带进列表响应；两个 `count`（total / unread）走 `(userId,isRead)` 与
`(userId,createdAt)` 索引，保留并行执行。

### 15.3 缓存命中与判题耗时指标

| 指标                                          | 类型      | 说明                           |
| --------------------------------------------- | --------- | ------------------------------ |
| `app_cache_hits_total{layer="l1"\|"l2"}`      | counter   | L1 内存命中 / Redis 命中       |
| `app_cache_misses_total`                      | counter   | 回源次数（配合 hits 算命中率） |
| `judge_job_duration_seconds_bucket/count/sum` | histogram | 判题总耗时（编译 + 运行）      |
| `judge_compile_duration_seconds_*`            | histogram | 编译阶段耗时                   |

实现要点：

- 计数器挂在 `globalThis`（Next 多模块实例共享一份），进程重启清零；
- 直方图只保留固定桶（0.1/0.25/0.5/1/2/3/5/10/20/30/60 + Inf），内存恒定为 O(桶数)，不保存单条样本；
- **Prometheus 的 `_bucket` 是累积语义**，内部只记「首个命中桶」，输出时做前缀和（否则分位会算错）；
- 超出 60s 的样本只计入 `count/sum` 与 `+Inf` 桶。

**实测**：跑完三套冒烟后 `judge_job_duration_seconds_count=2`、`sum=5.286s`，`judge_compile_duration_seconds_count=2`；
`tests/judge-metrics.test.ts` 5 例覆盖累积语义、+Inf、超最大桶、非法输入、桶单调性。

### 15.4 仍剩一项

`motion`（约 348KB raw）在 `/rank`、题目页、设置页与错误边界里静态引入，只用于淡入/列表动画。
替换成 CSS 动画需要逐页做视觉回归，本轮未动；建议在浏览器可用时用 Playwright 截图对比后再改。

---

## 十六、班级作业计时改为「墙钟」语义（2026-12）

### 16.1 问题

原实现把「页面是否可见」当成「是否在做题」：

- `ProblemTimer` 在 `visibilitychange → hidden` 时 `POST pause`，`pagehide` 时也会 keepalive pause；
- 服务端还有一条「90 秒没有心跳就按最后活跃时间截断」的防漏计逻辑。

结果是学生最常见的用法——**在 Dev-C++ 里写代码、把浏览器放到后台/最小化**——时间直接停止累计，
统计出的「做题用时」严重偏低。而且浏览器后台标签页会把定时器节流到分钟级，心跳本身也靠不住。

### 16.2 新语义

| 事件                                 | 计时行为                                                               |
| ------------------------------------ | ---------------------------------------------------------------------- |
| 打开题目 / 刷新 / 切回该题           | 从当前时刻继续累计（`startOrResumeTiming` 幂等）                       |
| 浏览器切到后台、最小化、切到本地 IDE | **照常累计**（不再 pause）                                             |
| 关掉页面 / 浏览器崩溃                | 照常累计（心跳只记录活跃时间，不参与计时判断）                         |
| 切到同页另一道题                     | **暂停当前题**（`active=false`），避免同时给多道题计时                 |
| 作业结束                             | 服务端把累计时间截到 `endTime` 并暂停                                  |
| 首次 AC                              | `finalizeTiming` 冻结 `finalTimeMs`，若已过 `endTime` 则截到 `endTime` |

实现上：

- `lib/gamification/timing.ts` 删除 stale 截断逻辑（`isStaleRunning` / `cutoffFor`），
  心跳只刷新 `updatedAt`；`getProgress` 支持传入 `endMs`，结束后返回截断后的暂停态；
- `finalizeTiming` 会查作业 `endTime`，把「结束后才 AC」的最终用时截到结束时刻；
- `components/class/ProblemTimer.tsx` 删除 visibility/pagehide 的 pause 与 resume，
  心跳与 1 秒 tick 不再随可见性启停。

### 16.3 修掉的两个显示 bug

1. **双计**：服务端 `getProgress` 返回的 `timeElapsedMs` 对运行中的记录**已经包含**到响应时刻的增量，
   但客户端 `applyProgress` 又用 `lastResumedAt` 加了一次 → 每次 GET/心跳就跳两倍时间。
   现在客户端统一用「服务端值 + 本地经过时间（`syncedAt` 基准）」推进显示。
2. **回跳**：`start` / `heartbeat` 这类写操作返回的是**落库值**（`timeElapsedMs` 只在上次暂停时结算，
   不含本次运行增量）。前端拿到后会把显示重置成偏小的值，表现为「切后台再回来，计时先倒退，
   然后才重新涨」；切到题目 B 时 A 再结算一次，看起来就像「突然加上了后台时间」。
   修复：`startOrResumeTiming` / `heartbeatTiming` 统一返回**实时累计值**（与 `getProgress` 同口径），
   并给客户端加请求序号，只接受最新一次响应，避免心跳与暂停并发时旧响应覆盖新状态。

### 16.4 验证

| 用例                                                        | 结果                                                                                      |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| WSL：`start` 后 6 秒                                        | ✅ `timeElapsedMs=6058ms`，仍为运行态                                                     |
| WSL：把 `updatedAt` 改到 10 分钟前（模拟关浏览器/心跳停摆） | ✅ 仍为运行态，时间继续增长（`6058 → 7632ms`），未被截断                                  |
| WSL：`pause` 后 2.5 秒                                      | ✅ 时间冻结在 `7655ms`，`isPaused=true`                                                   |
| 单测 `tests/assignment-timing.test.ts`                      | ✅ 9 例：无心跳不截断、暂停恢复、幂等 start、切题暂停、结束截断、AC 冻结/幂等、结束前限制 |
| 三套运行时冒烟                                              | ✅ 21 + 13 + 14                                                                           |

> 语义变化提醒：现在「打开过题目但一直没 AC」的时间会持续累计，直到作业结束（`endTime`）。
> 这是「实际投入时间」的应有语义，也让"挂机刷时长"变得没有意义（时间只会更多，不会更少）。

### 16.5 在线会话 + 显式暂停（socket 兜底，已被 16.7 取代）

> 本节是中间方案：断线由 socket 兜底暂停。最终改为「前端计时、服务端记账」，见 16.7。

在 16.1–16.4 的基础上，按「只在这些事件暂停」的最终规则补齐了**异常断开**的兜底：

| 事件                               | 暂停方式                                         | 延迟 |
| ---------------------------------- | ------------------------------------------------ | ---- |
| 切到同页另一道题（`active=false`） | 客户端显式 `pause` + `timing:unbind`             | 无   |
| 关闭标签 / 关闭浏览器              | `pagehide` → `timing:unbind` + keepalive `pause` | 无   |
| 离开作业题目页（SPA 卸载）         | 组件卸载 → `timing:unbind` + `pause`             | 无   |
| 作业结束                           | 服务端截到 `endTime`                             | 无   |
| 首次 AC                            | `finalizeTiming` 冻结                            | 无   |
| **断网 / 休眠 / 崩溃 / 强杀**      | **不停表**：socket 断开只清理绑定，计时继续      | —    |

实现要点：

- `lib/class/timing-sessions.ts`：维护 `socketId ⇄ (userId, assignmentId, problemId)` 绑定；
  - `timing:bind`：登记绑定，并**暂停同一作业里其它正在计时的题**（多标签也只允许一道题在计时）；
  - `timing:unbind`：只有当**最后一个**绑定该题的 socket 消失时才 `pauseTiming`
    （同一道题开两个标签时，关一个不会误停）；
  - `disconnect` 只清理绑定、**不暂停计时**（见下方取舍）；
  - 纯内存注册表，进程重启后由客户端重新 bind 恢复，不影响正确性。
- `lib/websocket/server.ts`：新增 `timing:bind` / `timing:unbind` 事件（JWT 认证 + ObjectId 校验），
  断线时调用 `unbindAllForSocket` 清理绑定。
- `components/class/ProblemTimer.tsx`：
  - 正常操作走显式暂停（`pagehide` + 组件卸载 + 切题），**无延迟**；
  - `pageshow`（bfcache 返回）与 socket 重连后自动 `start` + `bind`；
  - 持有 **Web Lock**（`navigator.locks`）防止后台标签被浏览器冻结/丢弃，
    保证「后台写代码」时 socket 一直在线；
  - 心跳保留但只做诊断，不参与计时判断。

**明确取舍（2026-12 调整，按实际使用反馈）**：断网期间**继续计时**（页面仍开着，前端显示也在走），
重连后服务端返回连续累计值，**不会回退到断开时刻**；只有正常关闭/切题/离页才显式暂停。
代价是「无 `pagehide` 的强制退出（断电、强杀）」会一直算到下次打开或 AC——这与「不考虑忘记关、如实计时」的定稿一致。

> 为什么改：之前断网时服务端 `pause`、前端仍在走秒，重连后服务端只给断开时刻的值，
> 显示会「先走一段、再退回去、再重新走」——体验上像计时被吞掉。
> 现在让「服务端计时」与「前端显示」保持同一口径：页面开着就算时间。

### 16.6 验证（socket 断线后计时连续）

| 用例                                   | 结果                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------- |
| 单测 `tests/assignment-timing.test.ts` | ✅ 11 例（墙钟累计、暂停恢复、结束截断、AC 冻结/幂等、写操作返回实时值）    |
| 单测 `tests/timing-sessions.test.ts`   | ✅ 5 例（切题暂停、同题双标签不误停、显式解绑、断线不暂停、重绑不重复暂停） |
| WSL 真实 socket：bind → 断开           | ✅ `isPaused=false`，时间继续累计（2559ms → 5100ms）                        |
| WSL 真实 socket：重连 + start + bind   | ✅ 不回退，累计 5100ms → 7697ms                                             |
| 三套运行时冒烟                         | ✅ 21 + 13 + 14                                                             |

### 16.7 定稿：前端计时、服务端只记账（2026-12）

**为什么再改**：socket 兜底仍有「服务端与页面时钟不一致」的问题——断网时服务端暂停、页面还在走秒，
重连后显示会回退；而「断网期间页面是否还开着」只有浏览器知道。

**最终模型**：

| 角色           | 职责                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 浏览器（前端） | 唯一计时方：本地墙钟累计；每 5s 写 `localStorage`（仅保留最近一条）；每 15s 上报快照；`pagehide`/切题时立即上报最终值（keepalive）               |
| 服务端         | 只保存上报值：`syncTiming` 做 **只增不减 + 墙钟封顶**（`elapsed ≤ min(now,end) - timeStarted + 10s 容差`）；首次 AC 用已记录值冻结 `finalTimeMs` |

**同步规则**：

- 打开题目：`GET` 服务端值 + 读取本地快照，**取较大值**作为基准；快照有 `closedAt` 时不再叠加间隔（离线关闭），否则补上间隔（异常中断）；
- 联网恢复：`online` 事件立即补报；服务端取 `max(已存, 上报)`；
- 关闭页面/切题：写 `closedAt` + keepalive 上报 `isPaused: true`；
- AC：服务端立即冻结，不再接收增长。

**收益**：断网期间页面开着的时间不丢、重连不回退；离线关闭（哪怕之后不再打开）服务端停在上次快照，不会一路涨到 AC；崩溃最多丢 5 秒。  
**代价**：时间由浏览器上报，只做常规校验（不防作弊，符合「练习参考」定位）。

**验证**：`tests/assignment-timing.test.ts` 5 例（创建保存、只增不减、墙钟封顶、完成幂等、AC 结束截断）；`typecheck / lint / build` 通过。
