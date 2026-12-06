# 大山OJ (Dashan OJ)

一个功能完整的在线编程平台 (Online Judge)，支持多语言代码提交、自动评测、实时反馈、班级协作、训练题单与竞赛等功能。

[![Next.js](https://img.shields.io/badge/Next.js-16.0.0-black)](https://nextjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0-blue)](https://www.typescriptlang.org/)
[![MongoDB](https://img.shields.io/badge/MongoDB-7.0-green)](https://www.mongodb.com/)
[![Prisma](https://img.shields.io/badge/Prisma-6.17-blue)](https://www.prisma.io/)
[![Security](https://img.shields.io/badge/Security-Hardened-success)](#安全架构)

## 功能特性

### 核心功能

- **用户认证系统** — JWT + httpOnly Cookie（不落 localStorage）；CSRF 双提交；tokenVersion 吊销；跨标签登录态同步
- **题目管理** — 题目列表、详情展示（KaTeX 数学公式渲染）、统计分析
- **题库筛选** — 内嵌搜索栏；难度下拉多选；标签弹窗多选（OR 匹配）
- **代码提交** — 支持 C++ (C++17)、C (C11)、Java (Java 17)、Python (Python 3.10)、JavaScript (Node.js 18)
- **自动评测** — 实时编译执行判定，WebSocket 推送评测进度，支持时间/内存限制
- **评测结果** — AC/WA/TLE/MLE/RE/CE 全状态支持，详细测试点结果

### 首页与公告

- **学习仪表盘** — 今日解题、累计 AC、本周通过率等统计
- **系统公告** — 首页 6 列卡片展示，置顶与过期时间；详情页 `/announcements/[id]`；后台「运营管理 → 系统公告」

### 班级系统

- **班级管理** — 创建/加入班级，用户名直邀机制（邀请码已废除），成员角色权限（班主任/助教/学生）
- **班级作业** — 标签页式作业详情，题目切换与代码编辑提交一体
- **作业三态模型** — `upcoming`（未开始）/ `active`（进行中）/ `ended`（已结束）统一判定，前后端一致；`allowLateSubmission` 开关控制 ended 状态是否仍接受逾期提交
- **作业计时** — 作业维度首次 AC 触发 `finalizeTiming`，记录每题做题用时（`timeElapsedMs`）；与全局题库 AC 解耦（`isFirstAcInAssignment` vs `isFirstAcGlobal`）
- **完成度追踪** — 学生完成情况矩阵（AC 显示"用时 mm:ss 通过"）、总用时列（可排序）、平均用时统计；提交记录与代码查看
- **状态守卫** — 未开始/已结束（不允许逾期）时提交按钮禁用，ProblemTimer 作业结束后不启动
- **笔记系统** — 班级知识库
- **班级排行榜** — 基于解题与表现的班级内排名（非积分商城）

### 列表与导航（卡片布局）

- 竞赛、训练题单、班级列表、首页「近期作业 / 即将开始竞赛 / 系统公告」等大屏均为 **6 列卡片网格**（`grid-cols-2 sm:grid-cols-3 lg:grid-cols-6`）

### 其他功能

- **代码编辑器** — 基于 CodeMirror 6，支持 C++/C/Java/Python/JavaScript 等多语言高亮与自动补全
- **题目预测试** — 提交前自定义测试用例快速验证（`/api/problems/[id]/pretest` + `PretestPanel`）
- **题目统计** — 提交分布、AC 率、难度通过率等多维统计（`/api/problems/[id]/stats` + `ProblemStatsPanel`）
- **随机一题** — 训练模式推荐题目（`/api/problems/random`）
- **竞赛模式** — ACM/OI 赛制，实时榜单，赛题管理、解封、倒计时面板
- **训练题单** — 官方 / 竞赛真题 / 我的收藏分类（个人创建已移除，仅管理员可创建）；独立 `/training/[id]/problems` 题单工作区
- **题目导入导出** — 支持 DSOJ / FPS / Hydro / SYZOJ / CSV / Codeforces 同步格式
- **题目标准程序验证** — 后台使用 std 答案对题目进行回归测试（`/api/admin/problems/[id]/verify` + `verify-std`）
- **Linux 评测沙箱** — `runner.sh`（ulimit + CPU/墙钟/OLE 监视）；Windows 宿主请用 WSL / Docker（见 [docs/WSL_DEV.md](docs/WSL_DEV.md)）
- **用户热力图** — 用户主页展示一年提交活跃度（`SubmissionHeatmap`）
- **帮助中心** — `app/help/` 提供平台使用说明
- **响应式设计** — 移动端 Drawer 抽屉菜单适配
- **Docker 部署** — 一键部署，MongoDB 副本集 + Redis 缓存 + Nginx 反代
- **手动备份 / 一键恢复** — 后台备份并下载 `.dsoj.gz` 备份包；本地上传流式恢复（落盘临时文件，兼容数 GB 大包，`BACKUP_MAX_SIZE_MB` 默认 4096MB / 上限 50GB）；新站空库时自动进入 `/setup` 部署引导（恢复现存备份或注册系统管理员）
- **备份保护** — 管理系统密钥可加密进备份包（AES-256-GCM + 恢复口令），恢复前自动生成当前状态快照；反向代理上传上限需对齐备份体积（见 [docs/BT_DEPLOY.md](docs/BT_DEPLOY.md) 部署注意第 12 条）

> **说明**：班级积分账户、积分商城、积分流水及邀请码机制已移除；历史 MongoDB 集合需自行清理（见更新日志）。

## 快速开始

> **推荐开发方式（Linux / WSL + Docker）**：在 WSL 内用 `docker compose up -d --build` 跑完整栈；或编辑在 Windows、运行在 WSL：`.\scripts\wsl-dev.ps1`（见 [docs/WSL_DEV.md](docs/WSL_DEV.md)）。**不支持 Windows 宿主本地评测。**

### 环境要求

- Node.js 20+（Docker 镜像与 CI 固定 Node 24，推荐本地使用 Node 24）
- MongoDB 7+ (Replica Set 模式)
- Redis 7+（**生产强制**；本地开发强烈建议配置，用于缓存 / 限流 / 头像分片 / 登录锁 / 多实例鉴权吊销）
- g++/gcc（C/C++ 编译器，Linux / WSL / 容器内）

### 安装步骤

```bash
# 克隆项目
git clone https://gitee.com/carefree-old-man/dashan-oj.git
cd dashan-oj

# 安装依赖
npm install

# 配置环境变量
cp .env.example .env

# 初始化数据库（含 SystemAnnouncement 等新模型）
npx prisma db push
npx prisma generate

# 启动开发服务器（自定义 server + Socket.IO；tsx 带 react-server 条件以兼容 server-only）
npm run dev
```

访问 http://localhost:3000

### 环境变量

```env
# 必需
DATABASE_URL=mongodb://localhost:27017/oj_platform
JWT_SECRET=your-secret-key-at-least-32-chars
NODE_ENV=development
PORT=3000
FRONTEND_URL=http://localhost:3000

# 生产强制；本地强烈建议（缓存 / 限流 / 头像上传 / 登录锁 / 跨实例会话吊销）
REDIS_URL=redis://localhost:6379

# 生产强制（SMTP 等密文）；开发未配置时加密写入会失败
# 生成: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
ENCRYPTION_KEY=

# 可选：非生产但已上 HTTPS 时强制 Cookie Secure
# FORCE_SECURE_COOKIE=true
```

> ⚠️ **重要**：本项目**无任何默认账户**（包括管理员/测试用户）。
> 部署后首个通过 `/api/auth/register` 注册的用户将自动成为 `SYSTEM_ADMIN`，
> 可在后台管理题目、竞赛、班级等。
> 详见 `app/api/auth/register/route.ts` 的 `isFirstUser` 判定逻辑。

> ⚠️ **生产环境强制校验**（`lib/env.ts` 启动时检查）：`JWT_SECRET`（≥32）、`REDIS_URL`、`ENCRYPTION_KEY`；HTTPS 生产站禁止 `FORCE_SECURE_COOKIE=false`（HTTP 临时测试站允许关闭）。生产评测统一走 `docker compose`（应用容器内 runner.sh + dsoj-watch 沙箱隔离）。**请勿在 Windows 宿主上直接跑评测。**

## Docker 部署

**推荐（按环境选择脚本）：**

| 场景        | 命令                                                                                                                                                                                                                                    |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 生产发布    | **GitHub Actions 构建镜像（阿里云 ACR 已投产）→ 服务器只拉取**：`sudo bash scripts/bt-deploy.sh --image <registry>/<ns>/<name>:sha-xxxxxxx --yes`（服务器零构建，推荐；详见 [docs/BT_DEPLOY.md](docs/BT_DEPLOY.md) 的「生产发布」一节） |
| WSL / Linux | `docker compose up -d --build`（已有数据库）；首次部署请按下方手动流程先同步数据库                                                                                                                                                      |
| 宝塔面板    | `sudo bash scripts/bt-deploy.sh https://你的域名`（自动构建、启动前同步数据库、健康检查，详见 [docs/BT_DEPLOY.md](docs/BT_DEPLOY.md)）                                                                                                  |

手动部署：

```bash
cp .env.example .env
# 编辑 .env：填写 JWT_SECRET / ENCRYPTION_KEY / MONGO_*_PASSWORD / REDIS_PASSWORD / FRONTEND_URL
# 首次还需：openssl rand -base64 512 | tr -d '\n' > mongo-keyfile && chmod 600 mongo-keyfile

docker compose build app
docker compose up -d mongo redis
# 启动应用前先同步集合/索引（等待 mongo healthy 后执行）
docker compose run --rm --no-deps app /opt/prisma-cli/node_modules/.bin/prisma db push --skip-generate
docker compose up -d
docker compose logs -f app
```

> 4G 等低配宿主的**日常升级请用镜像发布**（服务器不构建，彻底避开 `next build` 内存峰值）。只有在首次部署或 GitHub Actions 不可用时才回退源码构建：`scripts/bt-deploy.sh` 会自动配置 swap、限制 Node 堆、在宿主 ≤4.5G 时跳过构建期类型检查，并在构建期启用资源守卫；手动 `docker compose build` 不包含这些内存保护。

| 服务  | 端口 | 说明                                      |
| ----- | ---- | ----------------------------------------- |
| app   | 3000 | Next.js 应用（自定义 server + Socket.IO） |
| mongo | 内部 | MongoDB 7 副本集（默认不映射宿主端口）    |
| redis | 内部 | Redis 缓存（默认不映射宿主端口）          |

> 反向代理（80/443）由**宿主机 Nginx / 宝塔**承担，compose 内不含 nginx 服务。
>
> ⚠️ 若要使用「大备份包恢复」，宿主机反向代理的 `client_max_body_size` 需 ≥ `BACKUP_MAX_SIZE_MB`（默认 4096MB）；**部署脚本不会自动修改正在运行的 Nginx**，存量站点升级后请按 [docs/BT_DEPLOY.md](docs/BT_DEPLOY.md) 的《升级后需要手工改的配置》手工调整并 `nginx -s reload`。

## 技术架构

### 前端

- **框架**: Next.js 16 App Router + React 19
- **语言**: TypeScript（严格模式，无 `as any` 类型绕过）
- **样式**: Tailwind CSS
- **状态管理**: React Context (UserContext / SettingsContext) + SWR 数据缓存
- **通信**: WebSocket (Socket.IO) 实时推送；HTTP 写请求经 `apiClient` / `fetchWithCookie` 自动带 CSRF

### 后端

- **API**: Next.js API Routes，`withApi` 统一封装鉴权 + CSRF + JSON 解析 + 异常处理（5 种模式：public / auth / admin / systemAdmin / classRole）
- **数据库**: MongoDB Replica Set + Prisma ORM（MongoDB 用 `db push` 同步 schema，无 SQL 式 migrate）
- **认证**: JWT + httpOnly Cookie（token 不落 localStorage）；tokenVersion 吊销；跨标签 `BroadcastChannel` 同步登录态
- **缓存**: 鉴权 L1（进程内 60s）+ 业务层（Redis 优先 + 内存 L1 + singleflight）；失效时摘除 inflight，避免脏回写
- **配置**: 系统设置 Zod schema（`lib/settings-schema.ts`）；敏感项 `ENCRYPTION_KEY` 加解密
- **安全**: 4 级 RBAC、CSRF 双提交 Cookie、SSRF（`safe-fetch`）、上传魔数校验、限流（Redis 时跨实例原子）、评测子进程环境白名单

### 评测系统

- **两种队列拓扑**（详见 [docs/JUDGE_QUEUE.md](docs/JUDGE_QUEUE.md)）：
  - 默认：进程内队列（EventEmitter）+ 单实例 Worker，开箱即用；
  - 生产推荐：`JUDGE_QUEUE_DRIVER=redis` + 独立 `judge-worker.ts`（Redis Stream 持久队列，ACK 前不丢任务，崩溃任务 60s 后被其它 worker 接管，可 `--scale worker=N`）。
- 任务存活心跳 + 恢复租约：只把「无心跳且超过宽限期」的中间态判 SE，滚动更新不会误杀正在跑的评测
- 容器内 `runner.sh` + `dsoj-watch` 资源限制（Linux only；不支持 Windows 宿主评测）
- **评测沙箱（bwrap，可选/默认自动探测）**：独立 user/pid/net/mount 命名空间、根文件系统只读、**无网络**、源码与 `.env` 不可见、其它题目的测点不可见；`JUDGE_SANDBOX=required` 可在不可用时 fail-closed。详见 [docs/JUDGE_SANDBOX.md](docs/JUDGE_SANDBOX.md)
  > 未启用沙箱（内核禁止非特权 user namespace / 未装 bubblewrap）时会降级为「仅 ulimit」，启动日志会明确告警，可用 `/api/metrics` 的 `judge_sandbox_enabled` 监控。
- 标准输出比对 + Special Judge（testlib / 自定义 checker；子进程 env 白名单，不继承 `JWT_SECRET` 等）
- 静态危险模式告警（最终安全边界由沙箱决定）
- 默认跑完全部测点（OI 全量）；不因 TLE 跳过剩余点

## 安全架构

认证、上传、CSRF 与限流按生产场景加固；**部署形态目前是单实例**（评测队列与 Socket.IO 都在进程内）。
多实例需要先把队列换成 Redis 持久队列、并给 Socket.IO 加 Redis adapter。细节见下方与 [docs/ROLE_SYSTEM.md](docs/ROLE_SYSTEM.md)。

### 角色体系（4 级）

| 角色       | 标识           | 权限                                 |
| ---------- | -------------- | ------------------------------------ |
| 系统管理员 | `SYSTEM_ADMIN` | 全部权限，唯一可分配 `ADMIN` 的角色  |
| 管理员     | `ADMIN`        | 内容与用户管理，不可管理其他 `ADMIN` |
| 教师       | `TEACHER`      | 出题、建班、建赛                     |
| 学生       | `STUDENT`      | 默认角色，答题与参与                 |

> 角色判断统一使用 `canAccessAdmin(user)` / `canManageContent(user)`（见 `lib/permissions.ts`），禁止直接 `role === 'ADMIN'` 比较。详见 [docs/ROLE_SYSTEM.md](docs/ROLE_SYSTEM.md)。

### 关键安全措施

- **JWT / Cookie** — httpOnly + Secure（生产 / `__Host-`）+ SameSite；tokenVersion 吊销；payload 含 userId / tokenVersion / role 等最小字段
- **CSRF** — 双提交 Cookie（`csrf` / `__Host-csrf`）+ `X-CSRF-Token`；`withApi` 对所有写方法强制校验；`GET /api/auth/csrf` 签发；前端 `fetchWithCookie` / `apiClient` 自动携带，跨标签登出清缓存
- **会话缓存** — `getCachedUser` 进程内 TTL 60s；封禁 / 改密等 `clearAuthUserCache` 时写 Redis 吊销戳，其它实例 L1 命中即失效
- **文件上传** — 头像分片 Redis 会话 + 魔数校验 + 合并失败清理分片；班级头像拒绝 `javascript:` 等危险 URL
- **评测隔离** — 选手程序与 SPJ checker 使用白名单 `spawnEnv`（不继承 `JWT_SECRET` 等）、`ulimit` 资源上限、编译产物与 IO 落在容器内 tmpfs；应用容器 `cap_drop: ALL` + `no-new-privileges`
- **业务缓存** — `lib/cache.ts` L1 + Redis；删除/清空时经 Redis Pub/Sub 广播失效，避免多实例读到旧值
- **日志** — `logger` 请求上下文走 AsyncLocalStorage，避免并发请求 `requestId` 串扰
- **加密** — `crypto.randomBytes` / `randomInt`；生产禁止关闭 Secure Cookie

## 项目结构

```
dashan-oj/
├── app/                          # Next.js App Router
│   ├── api/                      # API 路由（100 个 route.ts，150 个方法）
│   │   ├── admin/                # 管理后台 API（含 classes/contests/problems/users）
│   │   ├── auth/                 # login/logout/register/me/forgot-password/csrf
│   │   ├── classes/[id]/         # 班级（成员/作业/笔记/题目/直邀）
│   │   ├── problems/             # 题目列表与详情
│   │   ├── submissions/          # 提交与评测
│   │   ├── contests/             # 竞赛
│   │   ├── trainings/            # 训练题单
│   │   ├── solutions/            # 题解
│   │   ├── home/dashboard        # 登录用户首页聚合
│   │   └── notifications/        # 通知
│   ├── admin/                    # 管理后台页面
│   ├── classes/[id]/             # 班级工作区
│   ├── problems/、contests/、training/  # 列表与详情页
│   └── profile/、settings/       # 用户中心
├── components/
│   ├── common/                   # EducationalPageShell、MarkdownRenderer、Modal/Dialog/CreateModalShell 等
│   ├── layout/                   # PageContainer 等通用布局
│   ├── entity/                   # 实体卡片组件（EntityDetailHeader / InfoCard / OverviewLayout）
│   ├── class/、contest/、training/、problem/、solution/
│   └── admin/                    # 后台组件
├── lib/
│   ├── api/                      # withApi、errors、handler（鉴权缓存）、response、validation
│   ├── auth/                     # JWT、httpOnly Cookie、tokenVersion、server-session、login-service
│   ├── permissions.ts            # 4 级角色权限单一来源（canAccessAdmin 等）
│   ├── judge/                    # compiler/executor-core/docker/spj/pretest/runner.sh/dsoj-watch（Linux only）
│   ├── class/、problem/、submission/、contest/、training/、solution/
│   ├── mongodb/                  # MongoDB 直接访问层（client/contest-direct/submission-direct/assignment-direct）
│   ├── security/                 # csrf（双提交）、safe-fetch（SSRF）、csrf-constants
│   ├── settings.ts / settings-schema.ts / settings-defaults.ts
│   ├── cache.ts                  # 业务层缓存（Redis + L1 + singleflight；delete 清 inflight）
│   ├── crypto.ts                 # 通用加密（SMTP 授权码等敏感配置）
│   ├── upload.ts                 # 文件上传 + 魔数校验
│   ├── logger.ts                 # AsyncLocalStorage 请求上下文
│   ├── node-als-polyfill.ts      # 自定义 server 启动前注入 ALS（Node 24）
│   └── prisma.ts                 # server-only；仅服务端导入
├── prisma/schema.prisma          # 已移除 Points* 与 ClassInvite
├── hooks/                        # socket-client、SubmissionSocket、ContestCountdown、WallClock 等
├── contexts/                     # UserContext（跨标签同步）、Settings、Contest/Training 工作区
├── tests/                        # vitest（含 mocks/server-only.ts stub）
├── scripts/                      # 部署、WSL 同步、迁移与维护脚本
└── docs/                         # WSL_DEV / BT_DEPLOY / ROLE_SYSTEM / NAMING_CONVENTION
```

### 业务层调用链

```
Route → withApi.public|auth|admin|systemAdmin|classRole
       → assertCsrf（写方法）+ getCachedUser（tokenVersion / 吊销戳）
       → lib/<domain>/*.ts → prisma
                            ↓
                     lib/cache.ts（TTL + singleflight）
```

### 缓存分层

- **鉴权层** — `lib/api/handler.ts` 的 `userCache`（60s TTL，LRU 10000）；`clearAuthUserCache` 清本机并写 Redis `auth:userinv:*` 吊销戳
- **业务层** — `lib/cache.ts`（`REDIS_URL` 时 Redis 优先 + 内存 L1 + singleflight）；`delete` / `deleteByPrefix` 同步摘除 inflight，防止失效后脏回写
- **清理入口** — `lib/user/profile.ts` 的 `clearUserCache` 联动鉴权层 + 业务缓存（可选清排行榜）

### 开发与测试注意

- `npm run dev` / `start` 使用 `tsx --conditions=react-server`，使 `import 'server-only'` 在自定义 Node server 下可用
- Vitest 将 `server-only` 别名到 `tests/mocks/server-only.ts`；纯解析器应从 `lib/api/errors` 导入 `ApiError`，勿拉整包 `withApi`
- 前端写操作统一走 `apiClient` / `fetchWithCookie`（自动 CSRF）；跨标签登出会 `clearCsrfTokenCache` + `forceResetAppSocket`
- **提交规范** — 本环境固定按「WSL 写对象 → Windows 推送」执行，且 WSL 侧 `git add` / `commit` **必须**带 `-c core.autocrlf=true -c core.filemode=false`（否则换行被误判，整个仓库都会被算成改动）；完整命令、原因与自检见 [docs/WSL_DEV.md](docs/WSL_DEV.md)

## 更新日志

### 2026/12（评测隔离 / 持久队列 / 计数器一致性）

- **评测沙箱（bwrap）** — 可选沙箱层：独立 user/pid/net/mount 命名空间、根文件系统只读、**无网络**、应用源码与 `.env` 不可见、其它题目测点不可见。`JUDGE_SANDBOX=auto|required|none`，默认 `auto`（探测不到就降级为「仅 ulimit」并告警）。详见 [docs/JUDGE_SANDBOX.md](docs/JUDGE_SANDBOX.md)
- **评测队列拆分** — 新增 Redis Stream 驱动（`JUDGE_QUEUE_DRIVER=redis`）与独立 `judge-worker.ts` 进程、compose `worker` 服务（`--profile split`）。默认仍是内存驱动，行为不变；拆分后任务持久化、worker 崩溃 60s 后被接管。详见 [docs/JUDGE_QUEUE.md](docs/JUDGE_QUEUE.md)
- **首次 AC 原子化** — 新增 `UserSolved` 唯一索引集合，替代「先 `$inc` 再查是否首次」的两步；并发 AC 只 +1，重测回滚幂等
- **数据迁移体系** — `migrate.ts`（`_migrations` 记录、幂等、`--status/--dry-run/--reconcile`）+ 首个回填迁移；部署脚本在 `prisma db push` 后自动执行
- **部署脚本** — `.env` 模板新增 `JUDGE_QUEUE_DRIVER` / `JUDGE_WORKER_ENABLED` / `JUDGE_SANDBOX`；按驱动自动带 `--profile split` 启动；启动后校验 worker 状态；db push 后自动迁移（详见 [docs/BT_DEPLOY.md](docs/BT_DEPLOY.md) 第 16–18 条）
- **可观测性 / 审计 / 校验** — `/api/health/ready`、`/api/metrics`（含 `judge_sandbox_enabled`、`judge_stream_*`）、`withApi` 管理写操作自动落 `AuditLog`，并补齐登录成败/重置密码/整库恢复等非管理入口；举报/班级/题单/公告接入 zod
- **列表页 SSR** — `/contests`、`/training`、`/rank`、`/classes`、`/submissions` 首屏改为服务端取数（客户端视图接收 `initial` 并跳过首屏重复请求），首屏不再先出骨架；筛选/翻页/无限滚动/socket 刷新语义不变
- **告警 webhook（可选）** — `ALERT_WEBHOOK_URL` 配置后每分钟巡检「沙箱未启用 / Redis 不可用 / 队列积压 / 任务长期未 ACK」，同规则 15 分钟冷却，payload 带 `text` 兼容飞书/Slack
- **编译期沙箱** — g++ 编译同样在 bwrap 内执行，堵住 `#include "/app/.env"` 把密钥编进编译错误回显的旁路
- **GitHub Actions 构建镜像** — `.github/workflows/release.yml` 在 GitHub 构建并推送镜像（默认 GHCR；阿里云 ACR 个人版已实测投产，GHCR 跨境拉取仅 0.08MB/s），服务器用 `bt-deploy.sh --image <ref>` 只拉取，彻底避开 `next build` 的内存峰值；支持 `IMAGE_NAME` 与双推（`MIRROR_REGISTRY`），CI 只跑校验
- **API 响应压缩** — 自定义 server 下 `/api/*` JSON 此前是明文传输，现已按 `Accept-Encoding` 做 gzip（实测 5,292B → 928B，−82%），`API_GZIP=off` 可关闭
- **题面首屏瘦身** — Markdown 代码高亮器（react-syntax-highlighter + Prism）改为按需加载且只保留 cpp/c/python，SSR 输出纯文本回退，首屏不再下载高亮器
- **计时显示修复** — `start`/`heartbeat` 改为返回实时累计值（此前回落库值，切后台再回来会先倒退、切题时突然跳增），并给客户端加请求序号避免并发响应覆盖
- **作业计时定稿** — 切后台/本地 IDE 写代码照常计入；切题、关标签、关浏览器、离页走显式暂停（无延迟）；断网/休眠/崩溃由 socket 断开兜底（约 20–45s），恢复后继续；Web Lock 防后台冻结；同作业只允许一道题在计时
- **题库列表缓存 + 指标补全** — 公共题库列表整页缓存 20s（含两次 groupBy 聚合）并在题目变更时失效；`/api/metrics` 新增缓存命中率（L1/L2）与判题/编译耗时直方图
- **部署抗假死** — 构建期资源守卫（内存/磁盘低于阈值即中止构建，必要时重启 docker 终止）+ 部署前资源预检（`--check`）+ 构建前后 Docker 垃圾回收（`scripts/deploy/disk-hygiene.sh`），面向 4G 内存 / 40G 小盘服务器\n- **回归脚本** — `scripts/verify/`：`runtime-smoke.mjs`（22 项）、`split-queue-smoke.mjs`（13 项）、`sandbox-smoke.mjs`（9 项）

### 2026/10（部署流程复核）

- **统一部署入口** — 废弃旧版 `scripts/deploy.sh`（停止执行并提示迁移），WSL/Linux 使用 `docker compose`，宝塔使用 `scripts/bt-deploy.sh`
- **数据库同步前移** — `prisma db push` 改到 app 启动前执行，避免新版本先接流量、后补集合/索引；失败时明确提示重复数据/破坏性变更
- **运行时配置补齐** — Dockerfile 显式复制 `tsconfig.json`（tsx 解析 `@/*` 别名所需）；`.env.example` 补充构建期内存参数
- **备份脚本加固** — `backup-oj.sh` 支持 `APP_DIR` / `BACKUP_DIR` 覆盖，数据库连接串不再出现在宿主机进程参数中
- **计时可靠性** — 作业计时改用可携带 CSRF 的 keepalive pause，后台标签页不启动；增加心跳与失联截断，重复记录一并暂停
- **文档校准** — 更新 Node 24、数据库名、部署端口、镜像/ASan 历史说明与宝塔手工检查项

### 2026/09（手动备份 / 一键恢复 + 部署引导）

- **手动备份 / 下载 / 删除** — `/admin/backup` 后台手动备份（异步任务 + 进度轮询）、备份列表、下载到本地、按保留策略自动清理；可选恢复口令加密打包系统密钥
- **本地上传恢复（流式）** — `lib/backup/restore-upload.ts` 边收边写临时文件（内存恒定），从临时文件流式恢复，**兼容数 GB 大备份包**；恢复前自动生成当前状态快照；`BACKUP_MAX_SIZE_MB` 默认 `1000 → 4096`、硬上限 `51200`（50GB）
- **部署引导页 `/setup`** — 空库访问自动重定向；支持上传备份恢复或全新注册系统管理员；恢复完成/注册后引导缓存自动失效
- **安全** — 备份含密钥用 AES-256-GCM（JWT_SECRET / ENCRYPTION_KEY）；恢复路径穿越防护；管理员 / 空库门控 + CSRF + 限流
- **部署** — Nginx `client_max_body_size` 与宝塔部署脚本上调至 `50g`，对齐备份包上限；两条大包上传路由已移出 Next 中间件 matcher 以避开其 10MB 请求体克隆截断，并在路由内以 `guardLargeUploadRequest`（同源 + 双提交 Cookie）与 `restoreRateLimiter` 显式补齐 CSRF 与限流（见 [docs/BT_DEPLOY.md](docs/BT_DEPLOY.md) 注意事项第 12、14 条）

### 2026/07（安全硬化回归修复）

- **CSRF 全链路** — `withApi` 写方法强制双提交校验；`GET /api/auth/csrf`；客户端 Cookie 缺失不复用内存 token；跨标签 logout 清 CSRF / Socket
- **多实例会话吊销** — 封禁 / 改密 / 批量角色变更后 Redis 吊销戳，其它实例鉴权 L1 立即失效
- **缓存正确性** — `cache.delete*` 清理 inflight；singleflight 仅在仍为当前 Promise 时写回
- **评测 env 隔离** — SPJ / g++ 非 runner 路径不再继承 `process.env`
- **日志隔离** — `logger` 使用 AsyncLocalStorage，修复 `withApi.finally(clearContext)` 串扰
- **server-only** — prisma / redis / cache / withApi 等标 `server-only`；Vitest stub；业务异常下沉 `lib/api/errors.ts`
- **生产 env 校验** — 强制 `REDIS_URL` / `ENCRYPTION_KEY`；禁止生产关闭 Secure Cookie
- **其它** — 头像合并失败清理分片；班级头像 URL 白名单；系统设置 Zod schema

### 2026/07（评测与工作区重构 + 题目全链路增强）

- **评测系统模块化** — `lib/judge` 拆分为 `compiler` / `executor-core` / `docker` / `spj` / `pretest` / `process-stats` / `types` / `runner.sh` 等（Linux only）
- **题目标准程序验证** — `lib/problem/verify-std.ts` 与 `/api/admin/problems/[id]/verify`，后台可用 std 答案回归测试
- **题目测试点管理** — `app/admin/problems/[id]/testcases/_components`（TestCaseCard / LogsModal / VerifyModal / ZipUploadPanel）
- **题库工作区上下文** — `contexts/ContestProblemWorkspaceContext.tsx`、`TrainingProblemWorkspaceContext.tsx`
- **独立题单路由** — `app/training/[id]/problems/page.tsx`
- **竞赛倒计时** — `hooks/useContestCountdown.ts`（配合 `ContestCard` / `ContestHeader` 展示）
- **实体卡片组件** — `components/entity/`（EntityDetailHeader / InfoCard / DescriptionCard / OverviewLayout）
- **通用 hook** — useWallClock / useUnreadNotifications / useSubmissionResultFlow / useContestCountdown；`hooks/socket-client.ts`
- **批量注册 CSV** — `public/templates/users-template.csv`、`tests/batch-register-csv.test.ts`
- **历史难度迁移** — `scripts/migrate-legacy-difficulty.cjs`
- **帮助中心** — `app/help/page.tsx`
- **Redis 配置与单测** — `lib/redis.ts`、`tests/redis-config.test.ts`
- **题目工作台** — `ProblemLetterRail` / `TrainingProblemWorkspace`
- **WSL / 宝塔文档** — `docs/WSL_DEV.md`、`docs/BT_DEPLOY.md`

### 2026/07（题目功能扩展 + AI 模块下线）

- **代码编辑器** — `components/code-editor/CodeEditor.tsx`（CodeMirror 6）
- **题目预测试** — `/api/problems/[id]/pretest` + `PretestPanel`
- **题目统计** — `/api/problems/[id]/stats` + `ProblemStatsPanel`
- **随机一题** — `/api/problems/random`
- **竞赛解封** — `/api/admin/contests/[id]/unseal`
- **题目导入** — `lib/problem/import/`（仅 DSOJ 标准题包，NDJSON 流式进度：meta → 逐题 item → done）
- **题目导出** — `lib/problem/export/dsoj-exporter.ts`
- **用户热力图** — `components/user/SubmissionHeatmap.tsx`
- **SSRF 防护** — `lib/security/safe-fetch.ts`
- **大规模模块拆分** — class / contest / problem / training / user / judge / mongodb 按职责拆分
- **AI 模块下线** — 移除全部 AI 生成相关模块与管理页/API

### 2026/07（班级作业审查优化 + UI 规范化）

- **班级作业三态模型** — 统一 `upcoming`/`active`/`ended` 状态判定（`getAssignmentStatus`），前后端一致；`allowLateSubmission` 字段控制 ended 状态是否接受逾期提交
- **作业计时解耦** — `isFirstAcInAssignment`（查 `ClassAssignmentSubmission` 表）替代 `isFirstAcGlobal` 触发 `finalizeTiming`；学生先在题库 AC 后在作业中 AC 仍可正确记录用时
- **状态机修复** — `PENDING`/`JUDGING`/`RUNNING` → 任意状态（含 `AC`）的 recover 路径，归一化后比较兼容历史大驼峰写法
- **用时统计** — 提交弹窗 AC 时展示"做题用时"指标卡；完成情况统计表 AC 显示"用时 mm:ss 通过"、新增"总用时"列（可排序）与平均用时
- **作业级联清理** — `deleteClassAssignmentDirect` 事务清理 `ClassAssignmentProblemProgress` / `ClassAssignmentProblem` / `AssignmentCompletionRewardLog`，并置空 `Submission.assignmentSubmissionId`
- **isLate 自动重算** — 修改 `endTime` 后自动调用 `recalculateLateFlags` 重算所有提交的 isLate 标记
- **API 守卫** — 提交频率限制（10s/429）、语言白名单（cpp/c/python）、代码长度校验、`/submissions` 权限漏洞修复（非管理员强制 userId=self）
- **前端状态守卫** — 未开始/已结束（不允许逾期）时提交按钮禁用 + 状态横幅；ProblemTimer `assignmentEndedRef` 边界控制
- **难度系统统一** — 全站对齐洛谷 8 级标准（入门/普及-/普及/普及+/提高/提高+/省选/NOI），`getDifficultyColor` 单一来源
- **题单功能调整** — 移除个人题单创建（仅管理员可创建），恢复"我的收藏"分类（`joinedOnly` 过滤）
- **后台 UI 规范化** — 移除重复页面标题（H1）；统一操作工具栏（左描述右按钮）；FilterBar 合并搜索框与操作按钮
- **REMOVED 提交状态** — 作业移除题目时孤儿提交标记为 `removed`（终态，不再计入统计但保留记录）

### 2026/07（安全加固与冗余清理）

- **邀请码废除** — 移除 `ClassInvite`；班级加入改用用户名直邀
- **认证统一** — JWT 全部走 httpOnly Cookie；前端不再读写 localStorage token
- **4 级角色体系** — `SYSTEM_ADMIN` / `ADMIN` / `TEACHER` / `STUDENT`；`lib/permissions.ts` 为单一来源
- **文件上传安全** — `detectImageMime()` 魔数校验（JPEG/PNG/GIF/WebP）
- **缓存一致性** — `clearUserCache`（`lib/user/profile.ts`）联动 `clearAuthUserCache`
- **死代码清理** — `handler.ts` 移除已被 `withApi` 取代的旧高阶函数
- **命名分离** — `clearAuthUserCache`（鉴权层）vs `clearUserCache`（业务统一入口）
- **组件去重** — `MarkdownRenderer` 合并到 `components/common/`

### 2026/06（近期）

- **系统公告**：`SystemAnnouncement` 模型；公开 API + 后台 CRUD；首页与 `/announcements` 6 列卡片 + 详情页
- **首页仪表盘**：移除「推荐训练」「继续学习」「班级动态」；近期作业 / 即将竞赛 / 公告均为 6 列布局
- **列表页卡片化**：竞赛、训练题单、班级列表改为 6 列卡片网格
- **题库筛选**：难度下拉多选、标签弹窗多选；搜索与筛选项单行内嵌；移除排序筛选
- **移除班级积分**：删除 `lib/points`、`PointsAccount` / `PointsHistory` / `PointsShopItem` / `PointsExchange` 及班级积分页面与 API；`ClassWorkspaceShell` 去掉积分导航
- **成员活动**：`getClassMemberActivity` 不再包含积分流水与 `totalPoints`

### 2026/06（架构）

- **API 中间件**：`lib/api/withApi.ts`、`withPermission`；统一 `ok()` / 错误码
- **业务层抽离**：auth / user / contest / problem / submission / notification / class / training 等
- **团队 → 班级重构**：模型与路由统一为 Class；`scripts/migrate-team-to-class.ts`
- **稳定性**：错误边界、logger、Prisma 调用收敛至 service 层

### 2026/05

- 作业详情页标签页 + 字母切换式布局；完成情况矩阵与提交记录弹窗
- 导航栏移动端 Drawer；KaTeX 修复；`fetchWithAuth` 统一封装

### 2026/02

- Docker 部署；MongoDB 副本集；WebSocket 评测推送；安全头与 XSS 防护

## 许可证

MIT License
