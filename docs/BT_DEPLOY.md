# 宝塔面板部署指南

## 架构

```
浏览器 → Nginx :80/:443（宝塔）
              ↓ 反代
       127.0.0.1:3000（Docker app）
              ↓
        Docker 网络 172.28.0.0/16
           ├── mongo:27017（副本集 rs0）
           └── redis:6379
```

- **宝塔 Nginx**：SSL、域名、反向代理（含 WebSocket）
- **Docker Compose**：应用 + MongoDB + Redis
- 宝塔自带 Redis **不要占用**；本项目用容器内 Redis

---

## 一键流程（首次部署 / 源码构建）

> **日常升级不要走本节**：生产发布请用 [《生产发布：GitHub Actions 构建 + 服务器只拉取（已验证，推荐）》](#生产发布github-actions-构建--服务器只拉取已验证推荐)。
> 本节保留给**首次部署**、或没有 GitHub / Actions 不可用时的**源码构建**路径（已带构建资源守卫与垃圾回收）。

### 1. 安装 Docker

宝塔 → 软件商店 → **Docker管理器** → 安装。

### 2. 克隆代码

```bash
cd /www/wwwroot
git clone https://gitee.com/carefree-old-man/dashan-oj.git
cd dashan-oj
```

### 3. 执行部署脚本

**已备案 / 已有 HTTPS 域名：**

```bash
sudo bash scripts/bt-deploy.sh https://dsoj.run
```

**备案中，先用 IP 的 HTTP 测试：**

```bash
sudo bash scripts/bt-deploy.sh http://你的服务器IP
```

脚本会自动：

1. 检查 Docker / Compose / 磁盘（至少约 4GB 可用）
2. **宿主内存加固**：幂等配置 swap（按内存自动定量）并为 sshd / nginx / 宝塔面板设置 OOM 免疫
3. 配置国内镜像加速（**幂等合并**已有 `daemon.json`：保留原配置，追加缺失的镜像源；仅实际变更时重启 Docker）
4. 生成 `.env`（含 JWT / ENCRYPTION_KEY / Redis·Mongo 密码）
5. 按 URL 协议设置 `FORCE_SECURE_COOKIE`（HTTP→false，HTTPS→true）
6. 生成 `mongo-keyfile`
7. 拉取基础镜像并构建应用（首次约 5–10 分钟；**按宿主内存自动限制 Node 堆上限，4G 宿主自动跳过构建期类型检查**，见下文《构建期内存保护》）
8. 先拉起 mongo/redis，并在启动 app 前执行 `prisma db push` 同步集合/索引
9. 再启动 app 并做健康检查
10. 安装内存/磁盘看门狗 cron（每 3 分钟自愈；`--skip-watchdog` 可跳过）
11. 写出 Nginx 片段：`nginx/baota-proxy.conf`（端口与 `APP_HOST_PORT` 一致）

> **数据库同步注意**：`prisma db push` 在 app 启动前执行，新增字段/集合会在新版本接流量前就绪。若历史数据违反唯一索引（例如重复的计时记录）或存在破坏性 schema 变更，脚本会告警但继续启动，**不会自动执行 `--accept-data-loss`**；请先备份数据、清理重复记录后手动重试。

> **说明**：HTTP 临时站可在 `NODE_ENV=production` 下运行（脚本已兼容）。  
> 切勿在 HTTPS 站点关闭 Secure Cookie。

常用可选参数：

```bash
sudo bash scripts/bt-deploy.sh --no-build          # 仅重启，不重建镜像
sudo bash scripts/bt-deploy.sh --prune             # 升级时顺带清理 7 天前 BuildKit 缓存
sudo bash scripts/bt-deploy.sh --skip-mirror       # 不改 /etc/docker/daemon.json
sudo bash scripts/bt-deploy.sh --skip-swap         # 不自动配置 swap（低配机器不建议跳过）
sudo bash scripts/bt-deploy.sh --skip-watchdog     # 不安装看门狗 cron
sudo bash scripts/bt-deploy.sh --type-check        # 强制构建期类型检查（低配机器有 OOM 风险）
sudo bash scripts/bt-deploy.sh --yes               # 跳过交互确认（宝塔终端推荐）
```

> 如果只是升级且当前镜像加速可用，建议加 `--skip-mirror`：脚本不会修改 `daemon.json`，也就不会在升级时重启 Docker、打断正在运行的容器和评测。

单独的加固脚本（可随时手动执行，均幂等）：

```bash
sudo bash scripts/setup-swap.sh                 # 配置 swap（--dry-run 可预览）
sudo bash scripts/setup-oom-protection.sh       # 关键服务 OOM 免疫（--status 查看）
sudo bash scripts/oj-watchdog.sh --status       # 查看看门狗与内存/磁盘指标
sudo bash scripts/oj-watchdog.sh --install      # 手动安装看门狗 cron
```

> **低配服务器（≤4G）强烈建议后台构建**，避免宝塔终端断连/无法中断：
>
> ```bash
> nohup sudo bash scripts/bt-deploy.sh --yes > /tmp/deploy.log 2>&1 & tail -f /tmp/deploy.log
> ```

> **宝塔终端用户注意**：宝塔 Web 终端是 TTY，脚本中的 `read` 交互提示会阻塞终端。
> 当升级时恰好有进行中的评测，脚本会弹出 `确认继续重启？(y/N)` 等待输入，
> 若不注意会导致终端"卡死"。**推荐在宝塔终端中始终加 `--yes`** 跳过交互确认。
> 不加 `--yes` 时，`read` 已设 60s 超时自动取消，不会永久阻塞。

### 4. 配置宝塔网站

1. 网站 → 添加站点 → 域名填脚本提示的域名（或 IP）
2. HTTPS 站：SSL → Let's Encrypt → 申请证书
3. 设置 → 配置文件 → 粘贴 `nginx/baota-proxy.conf` 内容并保存
   （该片段已含 `client_max_body_size 50g;`，供大备份包恢复使用；**存量站点升级**时不会被自动应用，见《升级后需要手工改的配置》）

### 5. 验证

浏览器打开站点 → **注册首个账号**（自动成为系统管理员）。

本机探针（默认端口 3000；如改过 `.env` 的 `APP_HOST_PORT`，请替换为实际端口）：

```bash
curl -sf http://127.0.0.1:3000/healthcheck-static && echo OK
curl -sf http://127.0.0.1:3000/api/health/db && echo DB_OK
```

---

## 升级 / 切域名

> 升级前建议先在后台「备份与恢复」创建一次备份（或运行 `scripts/backup-oj.sh`），再执行 `git pull`。部署脚本会先同步数据库结构，但不会自动执行 `--accept-data-loss`。

**日常升级（推荐，服务器零构建）**：

```bash
cd /www/wwwroot/dashan-oj
sudo git pull --ff-only
# 从 GitHub Release Image 的 Summary 里复制镜像地址
sudo bash scripts/bt-deploy.sh --image <registry>/<ns>/dashan-oj:sha-xxxxxxx --yes
```

**源码构建（保底路径）**：

```bash
cd /www/wwwroot/dashan-oj
git pull
sudo bash scripts/bt-deploy.sh --yes
```

切到正式 HTTPS 域名（会更新 `.env` 并**强制重建**镜像，因 `NEXT_PUBLIC_*` 构建期固化）：

```bash
sudo bash scripts/bt-deploy.sh https://dsoj.run
```

仅重启、不重建镜像：

```bash
sudo bash scripts/bt-deploy.sh --no-build
```

磁盘紧张时升级并清理旧构建缓存：

```bash
sudo bash scripts/bt-deploy.sh --prune
```

### 升级后需要手工改的配置（检查清单）

升级只更新代码与镜像，**宿主机的反向代理配置不会被脚本自动修改**。逐项对照：

| 项目                                                  | 是否必改                     | 说明                                                                                         |
| ----------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------- |
| 宿主 Nginx `client_max_body_size`                     | **仅当要用「大备份包恢复」** | 脚本只生成模板，正在运行的 Nginx 不受影响（见下）                                            |
| `.env` `BACKUP_MAX_SIZE_MB`                           | 可选                         | 不写即默认 `4096`（硬上限 `51200`）；仅当你在 `.env` 里**显式写过**旧值（如 `1000`）才需调整 |
| `.env` 新增可选项（COS / 自动备份）                   | 可选                         | 升级时脚本会在 `.env` 末尾**自动追加带注释的模板**；需要时取消注释并填写，不填不影响启动     |
| 其余（头像上传开关、SPJ 部分分、matcher、判题口径等） | 不用                         | 均为代码 / 编译期生效，无对应环境变量                                                        |

> 本版本**没有新增必填环境变量**，不会出现「缺变量导致容器起不来」；新增的 `MONGO_WIREDTIGER_CACHE_GB` 为可选项，脚本会按默认 `0.5` 自动补齐。
>
> 腾讯云 COS（`COS_*`）与自动备份（`BACKUP_AUTO_*`）均为可选：**推荐直接在后台「系统设置 → 存储与备份」配置**（保存即时生效，数据库优先）；`.env` 中的同名配置仅作为回退。升级脚本检测到 `.env` 中尚无相关字段时，会自动追加注释模板。参考 `.env.example` 中的对应段落。
>
> 宿主内存加固（swap / OOM 免疫 / 看门狗 cron）在升级时**由脚本自动完成**，无需手动操作；若此前用 `--skip-*` 跳过了，可手动补齐：`scripts/setup-swap.sh`、`scripts/setup-oom-protection.sh`、`scripts/oj-watchdog.sh --install`（均可重复执行）。

#### 1) 反向代理上传上限（唯一必改项，且只在用大备份包恢复时）

只影响备份包恢复的两条上传路由（`/api/admin/restore/upload`、`/api/setup/restore`）。

```bash
# ① 先查当前值，再决定是否需要改
grep -rn "client_max_body_size" /www/server/panel/vhost/nginx/ 2>/dev/null

# ② 改：宝塔面板 → 网站 → 你的站点 → 设置 → 配置文件
#    在对应 server {} 块内加/改这一行（HTTPS 站点改 443 那个块，并用 https 域名访问上传页）：
#      client_max_body_size 50g;

# ③ 生效 + 验证
nginx -t && nginx -s reload                            # 面板「保存」一般会自动 reload
nginx -T 2>/dev/null | grep -n client_max_body_size    # 确认已生效
```

- 该值必须 **≥** `BACKUP_MAX_SIZE_MB`，否则超限的大包会先在 Nginx 层被 **413** 拒掉，进不到应用层。
- 也可以把脚本新生成的 `nginx/baota-proxy.conf` **整体粘贴**覆盖，但该文件含证书路径等，**推荐只改上面那一行**，避免覆盖你自己的自定义配置。
- 慢网络上传数 GB 备份包中途断开时，可一并调大 `client_body_timeout` / `proxy_read_timeout`（非必须）。

#### 2) 可选：调整备份包体积上限

```bash
sed -i 's/^BACKUP_MAX_SIZE_MB=.*/BACKUP_MAX_SIZE_MB=10240/' .env   # 例：放宽到 10GB
sudo bash scripts/bt-deploy.sh --no-build                          # 仅重启使 .env 生效
```

#### 3) 升级后建议执行（非配置项）

- **判题口径变更** — `_pc(points)` 部分分映射、多字节字符跨读取缓冲区、`ignore-spaces` 行结构（PE）、`default` 模式多输出（OLE）等已调整；若希望历史提交与新口径一致，请对相关题目执行**重测（rejudge）**。
- **头像上传** — 默认**关闭自定义头像上传**，改用内置头像库。开关已移到后台「系统设置 → 权限设置 → 允许自定义头像上传」，保存后即时生效，无需重建镜像。

---

## 日常运维

```bash
cd /www/wwwroot/dashan-oj

# 有 compose 插件用 docker compose；仅有独立程序则用 docker-compose
docker compose ps 2>/dev/null || docker-compose ps
docker compose logs -f app 2>/dev/null || docker-compose logs -f app
docker compose restart app 2>/dev/null || docker-compose restart app

# 停止 / 启动（数据在 volume，不会丢）
docker compose down 2>/dev/null || docker-compose down
docker compose up -d 2>/dev/null || docker-compose up -d
```

### 清理构建垃圾

推荐使用脚本（默认只保留最近一次构建使用过的缓存，≤4GB、24h 内）：

```bash
sudo bash scripts/cleanup-disk.sh          # 安全清理（日常用）
sudo bash scripts/cleanup-disk.sh --all    # 清空全部构建缓存 + 未使用镜像（下次构建较慢）
```

手动等价命令：

```bash
docker system df
docker image prune -f
# 构建缓存按“最近使用时间 + 总大小”双限制裁剪
docker builder prune -f --filter "until=24h" --keep-storage=4GB
```

`bt-deploy.sh` 每次部署后也会自动执行同样的缓存裁剪，无需手动处理。

⚠️ **禁止**：`docker system prune -af --volumes`（会删掉 mongo/redis 数据卷）。

---

## 常见问题

| 问题                                                            | 处理                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 宝塔终端卡死 / 无响应                                           | 脚本在检测到进行中评测时会 `read` 等待确认，宝塔 Web 终端是 TTY 会阻塞。已加 60s 超时自动取消；**推荐加 `--yes` 跳过交互**：`sudo bash scripts/bt-deploy.sh --yes`。若已卡死，Ctrl+C 中断后加 `--yes` 重跑。                                                                                                                                                                                                                                                                        |
| 构建报 `libasan` / `libubsan` no such package                   | 旧版 Alpine/musl 构建会出现；当前 Dockerfile 已改为 debian trixie-slim，并安装 `libasan8` / `libubsan1`。请确认已 `git pull` 到最新代码；评测默认仍关闭 ASan/UBSan。                                                                                                                                                                                                                                                                                                                |
| 构建卡在 apt / `Temporary failure resolving mirrors.aliyun.com` | 脚本会清理 `daemon.json` 中被反引号/引号包住的镜像地址，并在未配置 Docker DNS 时补充 `223.5.5.5 / 119.29.29.29`。构建默认走常规 `compose build`（apt 默认阿里云源，多源回退 + 强制 IPv4 + 10s 超时）；失败时自动改用 `buildx + 宿主机网络`（显式 `--allow=network.host`）兜底。腾讯云内网源 `mirrors.tencentyun.com` 仍保留在回退列表中，但不再默认优先（部分机器上 169.254.0.3 下载会挂起）；如需强制使用：`APT_MIRROR=mirrors.tencentyun.com sudo -E bash scripts/bt-deploy.sh`。 |
| 未检测到 docker compose 插件                                    | OpenCloudOS/宝塔常只有独立 `docker-compose`。新脚本会自动检测并尝试安装。也可先手动：`curl -fsSL https://get.daocloud.io/docker/compose/releases/download/v2.29.7/docker-compose-linux-x86_64 -o /usr/local/bin/docker-compose && chmod +x /usr/local/bin/docker-compose && docker-compose version`                                                                                                                                                                                 |
| 首次部署 app 起不来 / Cookie 登不上                             | HTTP 必须用 `http://IP` 部署；脚本会设 `FORCE_SECURE_COOKIE=false`。HTTPS 必须为 `true`。                                                                                                                                                                                                                                                                                                                                                                                           |
| `FORCE_SECURE_COOKIE=false` 启动失败                            | 旧版会在生产直接拒绝。请 `git pull` 后重跑脚本；HTTPS 站不要关 Secure。                                                                                                                                                                                                                                                                                                                                                                                                             |
| mongo 一直 unhealthy，app 起不来                                | 已改为要求 **PRIMARY** 的 healthcheck；看 `docker compose logs mongo`，确认存在非空 `mongo-keyfile`。若日志有 `NotYetInitialized`，执行下方「修复副本集」。                                                                                                                                                                                                                                                                                                                         |
| API 全站 503 `SERVICE_UNAVAILABLE`                              | 多为 Mongo 副本集未 PRIMARY，Prisma 连续失败触发熔断。先修副本集（见下），再 `docker compose restart app`；或等约 60s 熔断窗口结束。探针：`curl -sf http://127.0.0.1:3000/api/health/db`（需管理员）/ 看 `docker compose logs app`。                                                                                                                                                                                                                                                |
| 登录页无注册入口                                                | 查 `curl -s https://你的域名/api/settings/public`：`needsBootstrap=true` 应显示「创建管理员」；二者皆 false 表示库中已有用户且关闭了开放注册。管理员登录后在后台打开「开放注册」，或见下方 mongosh 开启。                                                                                                                                                                                                                                                                           |
| `mongo-keyfile: no such file`                                   | `sudo bash scripts/bt-deploy.sh` 会生成；或：`openssl rand -base64 512 \| tr -d '\\n' > mongo-keyfile && chmod 600 mongo-keyfile`                                                                                                                                                                                                                                                                                                                                                   |
| 构建 ENOSPC / 磁盘满                                            | 先 `docker image prune -f`；脚本预检可用空间 < 4GB 会直接退出。                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 镜像拉取失败 / 下载慢                                           | 检查 `/etc/docker/daemon.json` 的 `registry-mirrors`，`systemctl restart docker`。脚本默认多源 fallback（`mirror.ccs.tencentyun.com` / `docker.1panel.live` / `docker.1ms.run` / `docker.xuanyuan.me` / `docker.m.daocloud.io`；腾讯云内网源在 CVM 上最快），不覆盖已有自定义 daemon。手动配置示例见下方「配置镜像加速」。                                                                                                                                                          |
| 改域名后前端仍请求旧地址                                        | 必须重建：`sudo bash scripts/bt-deploy.sh https://新域名`（不要用 `--no-build`）                                                                                                                                                                                                                                                                                                                                                                                                    |
| 升级后新功能报集合不存在 / 唯一约束不生效                       | 部署脚本会在启动 app 前自动执行 `prisma db push`。若失败（常见于历史重复数据阻塞唯一索引，或破坏性变更），脚本只告警并继续启动；手动排查/重试：`docker compose run --rm --no-deps app /opt/prisma-cli/node_modules/.bin/prisma db push`（确认无数据风险后再考虑 `--accept-data-loss`，执行前务必备份）。                                                                                                                                                                            |
| API 502                                                         | `docker compose ps`；等健康检查通过；看 `docker compose logs -f app`                                                                                                                                                                                                                                                                                                                                                                                                                |
| 80/443 冲突                                                     | `lsof -i :80` / 宝塔里关掉占用站点                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 3000 端口被占用                                                 | 脚本会提示；可改 `.env` 的 `APP_HOST_PORT` 后重跑，并重新粘贴 `nginx/baota-proxy.conf`（端口已写入片段）                                                                                                                                                                                                                                                                                                                                                                            |
| 粘贴 Nginx 后 WebSocket 断线                                    | 确认存在 `location /socket.io/`，且 `X-Forwarded-Proto` 与站点协议一致                                                                                                                                                                                                                                                                                                                                                                                                              |

### 服务器整机假死（网站 + 宝塔面板 + SSH 全部打不开）

**现象**：网站打不开、宝塔面板打不开、SSH 连不上，但腾讯云控制台显示「运行中」；重启服务器后恢复正常，过一段时间又复现。

**原因**：这是**内存耗尽**，不是「死机」。控制台的「运行中」只代表虚拟机电源开着。内存耗尽时内核 OOM killer 会把 nginx / 宝塔面板 / sshd 一起杀掉，或整机在 swap 抖动中 I/O 打满，于是所有入口都无响应。常见触发点就是**构建**：`docker build` 不受 `docker-compose.yml` 的 `mem_limit` 约束，会直接吃宿主机内存，而 `next build` 的类型检查阶段实测需要数 GB 内存。

**先确认（重启后仍可查）**：

```bash
journalctl -k -b -1 | grep -i -E 'oom|killed process' | tail -20   # 上一个开机周期的内核日志
grep -i -E 'oom|killed process' /var/log/messages /var/log/syslog 2>/dev/null | tail
free -h; swapon --show        # swapon 为空 = 无 swap，最危险
nproc; df -h; docker system df
```

若看到 `Out of memory: Killed process ... (node|nginx|BT-Panel)` 即实锤。SSH/面板都进不去时，用云控制台的 **VNC 登录**进去查看（比强制重启安全）。

**预防（本项目已内置，部署脚本自动执行）**：

```bash
sudo bash scripts/setup-swap.sh                 # ① swap 兜底内存峰值（4G 机器 → 4G swap）
sudo bash scripts/setup-oom-protection.sh       # ② 让内核优先杀构建进程，保住 sshd/nginx/面板
sudo bash scripts/oj-watchdog.sh --install      # ③ 看门狗：内存/磁盘超阈值自动清理，防患于未然
```

**构建期内存保护**（`Dockerfile` / `bt-deploy.sh` 自动生效）：

| 机制                      | 说明                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `NODE_MAX_OLD_SPACE_MB`   | 限制 Node 堆上限（默认宿主内存 − 1.5G），让构建「受控变慢」而不是拖垮整机                                             |
| `SKIP_TYPE_CHECK`         | 宿主 ≤4G 时自动跳过构建期类型检查（已由 `npm run typecheck` / CI 完整覆盖），显著降低内存峰值                         |
| `NEXT_TELEMETRY_DISABLED` | 构建阶段也关闭 Next 遥测，避免受限网络下的额外等待                                                                    |
| MongoDB 缓存上限          | `--wiredTigerCacheSizeGB 0.5`（`MONGO_WIREDTIGER_CACHE_GB` 可调），避免 mongod 按宿主内存算出 ~1.5GB 缓存与构建抢内存 |
| 后台构建                  | 低配机器建议 `nohup sudo bash scripts/bt-deploy.sh --yes > /tmp/deploy.log 2>&1 &`，避免终端断连/无法中断             |

**4G 宿主的实际内存预算**（构建期是峰值时刻）：

| 阶段       | 占用情况                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------- |
| 运行时常驻 | app ≈ 0.3–0.8G + mongo ≤ 0.5G（已限制缓存）+ redis ≈ 30M ≈ **1–1.4G**                     |
| 构建期峰值 | 上述常驻 + `next build`（跳过类型检查后约 1–1.5G），Node 堆上限约 2.2–2.5G                |
| 兜底       | swap 4G（`setup-swap.sh`）+ OOM 免疫（内存极限时优先杀构建进程，sshd / nginx / 面板保留） |

**可调参数**（按数据量与内存微调）：

| 参数                        | 位置                                | 默认            | 何时调整                                           |
| --------------------------- | ----------------------------------- | --------------- | -------------------------------------------------- |
| `MONGO_WIREDTIGER_CACHE_GB` | `.env`                              | `0.5`           | 题库/提交量到百万级可调到 1                        |
| `NODE_MAX_OLD_SPACE_MB`     | `.env`（可选）或 bt-deploy 自动计算 | 宿主内存 − 1.5G | 构建报 heap OOM 时调大；想更省内存可调小           |
| `SKIP_TYPE_CHECK`           | `.env` 或 `--type-check`            | ≤4G 自动 `true` | 想强制类型检查用 `--type-check`（低配有 OOM 风险） |
| `JUDGE_MAX_CONCURRENT`      | `.env`                              | `1`             | 4 核保持 1；内存吃紧时不要再上调                   |

**构建仍然吃紧时的兜底**（临时腾出约 1G，代价是构建期间站点不可用）：

```bash
cd /项目目录
docker compose stop app                          # 只停 app，mongo/redis 继续跑
sudo bash scripts/bt-deploy.sh --yes             # 末尾的 up -d 会自动把 app 拉起来
# 若构建失败导致 app 未启动: docker compose up -d app
```

> 说明：`docker-compose.yml` 里的 `mem_limit` 是**上限而非预留**，运行时实际占用取决于业务量；另有两层日志轮转（daemon.json + 服务级 `logging`，10m×5）。**假死只发生在构建期**——因为 `docker build` 不吃 compose 的限制。

脚本首次部署会自动写入多源 `registry-mirrors`（见 `bt-deploy.sh` 的 `ensure_docker_mirrors`）。若你的服务器已配置过 `daemon.json` 或镜像仍慢，可手动配置：

```bash
# 1a. 若 /etc/docker/daemon.json 不存在或为空，直接写入加速源（多源 fallback，按可用性顺序）：
sudo tee /etc/docker/daemon.json >/dev/null <<'JSON'
{
  "registry-mirrors": [
    "https://docker.1panel.live",
    "https://docker.1ms.run",
    "https://docker.xuanyuan.me",
    "https://docker.m.daocloud.io"
  ]
}
JSON

# 1b. 若已存在自定义 daemon.json，请先备份再合并（勿用 tee 整文件覆盖，会丢原有配置）：
sudo cp /etc/docker/daemon.json /etc/docker/daemon.json.bak
# 将上方 "registry-mirrors" 数组合并进现有 JSON 后保存

# 2. 重启 Docker 使其生效
sudo systemctl restart docker

# 3. 验证：拉取 mongo:7 应显著提速
sudo docker pull mongo:7
```

> 说明：公共加速源可能随政策/维护动态变化；若某个源失效，Docker 会自动尝试下一个（多源 fallback）。也可只保留当前最快的源。`--skip-mirror` 可跳过脚本的加速配置逻辑（适合已有自建加速的服务器）。

### 修复 Mongo 副本集（API 503 / NotYetInitialized）

`DATABASE_URL` 带 `replicaSet=rs0`。若数据卷在首次 `rs.initiate` 失败后已落盘，官方 `initdb` 不会再跑，节点会一直无 PRIMARY，Prisma 连续失败 → 熔断 → 全站 API 503。

在项目目录执行（密码取自 `.env` 的 `MONGO_ROOT_PASSWORD`）：

```bash
# 查看是否 PRIMARY（应输出 true）
docker compose exec -T mongo mongosh --quiet \
  -u admin -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  --eval 'db.hello().isWritablePrimary'

# 若为 false / 报 NotYetInitialized，手动初始化：
docker compose exec -T mongo mongosh --quiet \
  -u admin -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  --eval 'try { rs.status() } catch (e) { rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "mongo:27017" }] }) }'

# 等 PRIMARY 后再重启应用并清熔断缓存
docker compose restart app
docker compose exec -T redis sh -c 'REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli KEYS "error-block:*" | xargs -r redis-cli DEL'
```

新版 `scripts/mongo-init.sh` 会在**每次**启动时尝试 initiate / 修正 host；`git pull` 后执行 `docker compose up -d mongo`（或整站 `bt-deploy`）即可自愈。

### 确认是否真有用户（空库应无注册用户）

公开接口 `needsBootstrap=false` 表示当时 `User.count()>0`。全新部署按设计应为空库；若你确认不该有用户，先查：

```bash
docker compose exec -T mongo mongosh --quiet \
  -u admin -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  --eval 'db.getSiblingDB("oj_platform").User.find({}, {username:1,email:1,role:1,createdAt:1}).toArray()'
```

- **有文档**：多半是此前短暂注册成功残留（mongo volume 会保留）。要重新走「首个管理员」可删用户（慎用）：
  `db.getSiblingDB("oj_platform").User.deleteMany({})`
- **无文档**仍显示「暂不开放」：旧版在读库/计数失败时会把 `needsBootstrap` 错写成 `false`；升级后失败时改为 `true`，仍展示「创建管理员账号」。

### 开启开放注册（库中已有用户）

```bash
# 确认当前公开设置（默认端口 3000，改过 APP_HOST_PORT 请替换）
curl -s http://127.0.0.1:3000/api/settings/public

# 在 Mongo 中打开 allowRegistration（集合名以 Prisma @@map 为准，一般为 SystemConfig）
docker compose exec -T mongo mongosh --quiet \
  -u admin -p "$MONGO_ROOT_PASSWORD" --authenticationDatabase admin \
  --eval '
    const app = db.getSiblingDB("oj_platform");
    const doc = app.SystemConfig.findOne({ key: "system_settings" });
    if (!doc) { print("no system_settings row"); quit(1); }
    const v = doc.value || {};
    v.allowRegistration = true;
    app.SystemConfig.updateOne({ _id: doc._id }, { $set: { value: v } });
    printjson(v.allowRegistration);
  '

docker compose restart app
```

---

## 部署注意（踩坑摘要）

1. **`NEXT_PUBLIC_*` 构建期固化** — 改 `FRONTEND_URL` 必须重建 app 镜像。
2. **Cookie Secure** — HTTP 关、HTTPS 开；与 `FRONTEND_URL` 协议保持一致（脚本会自动纠正）。
3. **CSP 勿加 `upgrade-insecure-requests`**（HTTP 站静态资源会挂）。
4. **监听 `0.0.0.0`** — Dockerfile 已设 `HOSTNAME=0.0.0.0`；compose 默认只把端口绑到 `127.0.0.1:3000` 给 Nginx。
5. **runner 阶段必须 `npm ci --omit=dev`** — standalone 追不全自定义 `server.ts` 依赖；勿删。
6. **`.prisma` 必须在 `npm ci` 之后回拷** — `npm ci` 会清空 `node_modules`；若先 COPY 再 ci，生成客户端丢失，app 会以 `Prisma` named export 报错崩溃重启。
7. **`tsx` 必须带 `--conditions=react-server`** — 与本地 `npm start` 一致；否则 `server-only` 在自定义 server 里直接抛错。
8. **须显式 COPY `server.ts` / `lib` / `prisma` / `tsconfig.json` / `tsconfig.server.json`** — 不要用 tracing 冒充；`tsx` 在运行时依赖 `tsconfig.json` 的 `@/*` 路径别名。
9. **健康检查用 `/healthcheck-static`** — 不要改回依赖动态路由的 `/api/health` 作容器探活。
10. **`.env` 值不要包反引号**。
11. **prisma CLI 独立装在 `/opt/prisma-cli` 并须显式 COPY 到 runner** — runner 的 `npm ci --omit=dev` 不含 devDependencies（prisma CLI 在其中）；部署脚本依赖容器内 `prisma db push` 做幂等集合/索引同步，勿删该目录。
12. **大备份包恢复依赖反向代理上传上限** — 备份/恢复支持数 GB 级备份包（`BACKUP_MAX_SIZE_MB`，默认 4096MB、硬上限 50GB），Nginx 的 `client_max_body_size` 需 ≥ 该值（脚本生成的模板已设为 `50g`），否则超限上传会先被 413 拒掉，进不到应用层。注意：**改的是部署脚本的模板，不影响已在运行的 Nginx**——存量部署请按上文《升级 / 切域名 → 升级后需要手工改的配置》一节手工调整并 `nginx -s reload`。
13. **备份/恢复是管理员与空库引导专用** — 上传恢复接口仅系统管理员（`/api/admin/restore/upload`）或空库部署引导（`/api/setup/restore`）可用，大体积请求受 JWT + CSRF + 限流防护，普通接口不受影响。
14. **两个大包上传路由已从 Next 中间件 matcher 排除** — Next 在 `/middleware`（proxy）会克隆请求体，默认只在内存保留前 `10MB`，会把大备份包截断。故 `api/admin/restore/upload` 与 `api/setup/restore` 被排除在 matcher 之外，保持请求体真流式（`lib/backup/restore-upload.ts` 边收边写临时文件，内存恒定）。这两条路由的 CSRF（同源 + 双提交 Cookie）与限流不再由全局中间件处理，改为在路由内显式调用 `guardLargeUploadRequest`（`lib/security/csrf.ts`）和 `restoreRateLimiter`（`lib/rate-limit.ts`，按 IP 每小时 10 次）执行，行为与全局中间件等价。其余接口仍走全局中间件，不受影响。

15. **构建期内存与「整机假死」** — `docker build` 不受 `docker-compose.yml` 的 `mem_limit` 约束，会直接吃宿主机内存；`next build` 的类型检查阶段实测需数 GB 内存，4G 宿主 + 无 swap 时会触发整机 OOM（网站/宝塔面板/SSH 全部打不开，云控制台仍显示「运行中」）。部署脚本已自动处理：幂等配置 swap、为 sshd/nginx/面板设置 OOM 免疫、按宿主内存限制 Node 堆上限并在 ≤4G 时跳过构建期类型检查、安装看门狗 cron；并在构建期间启用**资源守卫**（内存/磁盘触阈值即中止构建，必要时重启 docker 终止构建）与**构建前后垃圾回收**，详见《部署资源保护（防「构建卡住 → 整机假死」）》。

> 16. **评测拓扑（2026-12 新增）** — `.env` 里 `JUDGE_QUEUE_DRIVER` 决定评测在哪跑：
>     `memory`（默认）= app 容器内跑；`redis` = 拆出独立 worker（compose 的 `worker` 服务，属 `split` profile）。
>     部署脚本会自动按该值决定是否带 `--profile split` 启动，并在启动后检查 worker 容器状态。
>     切换步骤：改 `.env` 为 `JUDGE_QUEUE_DRIVER=redis` + `JUDGE_WORKER_ENABLED=false`，重跑部署脚本（或 `docker compose --profile split up -d --build`）。
>     详见 [JUDGE_QUEUE.md](JUDGE_QUEUE.md)。
>
> 17. **评测沙箱（2026-12 新增）** — `.env` 里 `JUDGE_SANDBOX` 控制 bwrap 沙箱：`auto`（默认，探测不到就降级并告警）/`required`（不可用即报错）/`none`。
>     **单容器拓扑下沙箱通常无法启用**（app 容器默认 seccomp 会拦掉创建 user namespace）；要用沙箱请切到拆分拓扑（worker 服务已放开 seccomp 并装了 bubblewrap）。
>     部署后验证：`/api/metrics` 的 `judge_sandbox_enabled` 应为 1，否则看 worker 日志里的 `[sandbox]` 告警。详见 [JUDGE_SANDBOX.md](JUDGE_SANDBOX.md)。
>
> 18. **数据迁移（2026-12 新增）** — `prisma db push` 只同步集合/索引、**不回填数据**。部署脚本在 db push 之后会自动执行 `migrate.ts`（记录在 `_migrations` 集合、幂等）。
>     手工执行：`docker compose run --rm --no-deps app npx tsx --conditions=react-server migrate.ts`；`--status` 看状态、`--dry-run` 预估、`--reconcile` 出计数器对账报告。
>     首个迁移是 `user-solved-backfill`（回填首次 AC 事实并重算 `solvedCount`），线上存量库首次升级**必须让它跑完**。
>
> 19. **告警 webhook（2026-12 新增，可选）** — 在 `.env` 里设 `ALERT_WEBHOOK_URL` 即可启用（部署脚本会追加注释模板，不会自动开启）。
>     每分钟巡检一次，规则：评测沙箱未启用 / 数据库不可用（ping 失败为 critical）/ 数据库响应慢（`ALERT_DB_PING_MS` 默认 3000ms）/ Redis 不可用 / 队列积压超过 `ALERT_LAG_THRESHOLD`（默认 50）/ PEL 未 ACK 超过 `ALERT_PENDING_THRESHOLD`（默认 20）；同规则 15 分钟冷却（`ALERT_COOLDOWN_MS`）。
>     payload 形如 `{"text":"【大山OJ】[warning] ...","title":...,"severity":...,"details":{...}}`，可直接接飞书/Slack 自定义机器人，也允许内网自建接收端。改完重启 app 生效。

更细的编译 / 评测相关说明见仓库历史注释与 `Dockerfile`。

---

## 部署资源保护（防「构建卡住 → 整机假死」）

### 为什么会在构建时假死

`docker build` **不受** `docker-compose.yml` 里 `mem_limit` 的约束，它直接吃宿主机内存。
在 4G 内存的机器上，`next build`（尤其是类型检查/SWC）峰值可达数 GB：

- 内核开始大量换页 → **swap 抖动**：CPU 全在等 I/O，sshd / nginx / 宝塔面板全部无响应；
- 这种状态**不触发 OOM killer**，所以「OOM 免疫」救不了它，只能强制重启；
- 同样，40G 小盘被 BuildKit 缓存/悬空镜像写满后，磁盘 I/O 也会卡死，表现一样是整机假死。

### 现有三层保护

| 层          | 位置                                                        | 行为                                                                                                                                                                                                                                                                                                                                         |
| ----------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 预检     | `bt-deploy.sh --check` / 构建前 `preflight_build_resources` | 磁盘需 ≥ `BUILD_MIN_FREE_GB`（默认 8G）、内存+swap ≥ `BUILD_MIN_AVAIL_MB`（默认 1024M）、部署互斥锁（`/var/lock/oj-deploy.lock`）。不满足**直接中止**，不开始构建                                                                                                                                                                            |
| 2. 构建守卫 | `scripts/deploy/build-guard.sh`                             | 每 2s 采样 `MemAvailable` 与磁盘。连续 3 次低于 `BUILD_GUARD_MIN_MEM_MB`（默认 256M）→ 先丢页缓存，再**中止构建**（退出码 90，旧镜像保留、站点不受影响）；低于 96M 连续 2 次且 `BUILD_GUARD_RESTART_DOCKER=1` → 重启 docker 终止构建（退出码 91，容器 `restart: always` 自动恢复）。构建以 `nice/ionice` 低优先级运行，面板/SSH 更容易被调度 |
| 3. 垃圾治理 | `scripts/deploy/disk-hygiene.sh`                            | 构建**前后各回收一次**：悬空镜像、已退出容器、BuildKit 缓存（保留最近 24h 且总量 ≤ `BUILD_CACHE_KEEP_MB`，默认 1536MB）。**不碰数据卷**                                                                                                                                                                                                      |

### 常用命令

```bash
# 部署前体检（只读，不部署）
sudo bash scripts/bt-deploy.sh --check

# 单独回收磁盘（40G 小盘建议每周一次）
sudo bash scripts/deploy/disk-hygiene.sh
sudo bash scripts/deploy/disk-hygiene.sh --dry-run      # 只看看会删什么
sudo bash scripts/deploy/disk-hygiene.sh --keep-cache-mb 1024

# 正常升级（默认带守卫 + 自动回收）
sudo bash scripts/bt-deploy.sh --yes

# 这次想保留完整构建缓存（下次构建更快，但更占磁盘）
sudo bash scripts/bt-deploy.sh --yes --keep-cache

# 只想重启/改 .env，不重建
sudo bash scripts/bt-deploy.sh --yes --no-build
```

### 参数（临时覆盖：`sudo BUILD_MIN_FREE_GB=10 bash scripts/bt-deploy.sh --yes`）

| 变量                         | 默认                      | 作用                                                       |
| ---------------------------- | ------------------------- | ---------------------------------------------------------- |
| `BUILD_MIN_FREE_GB`          | 8                         | 构建前最小磁盘可用空间（低于此值直接中止）                 |
| `BUILD_MIN_AVAIL_MB`         | 1024                      | 构建前最小「可用内存 + swap」                              |
| `BUILD_GUARD_MIN_MEM_MB`     | 256                       | 构建中可用内存低于此值 → 中止构建                          |
| `BUILD_GUARD_MIN_DISK_MB`    | 1024                      | 构建中磁盘低于此值 → 中止构建                              |
| `BUILD_GUARD_MAX_SECONDS`    | 3600                      | 构建超过该时长视为卡住并中止                               |
| `BUILD_GUARD_RESTART_DOCKER` | 1                         | 内存进入临界区时是否重启 docker 终止构建（0 = 只杀客户端） |
| `BUILD_CACHE_KEEP_MB`        | 1536                      | BuildKit 缓存保留上限（40G 盘建议 1024~2048）              |
| `BUILD_GUARD_LOG`            | `/tmp/oj-build-guard.log` | 守卫日志                                                   |

### 40G 小盘的额外建议

1. 每次部署后看一眼 `docker system df`（脚本已自动打印）。
2. 备份保留天数别设太大：`BACKUP_KEEP_DAYS`（默认 7）与 `BACKUP_KEEP_COUNT`（默认 7）。
3. `scripts/oj-watchdog.sh` 已在内存/磁盘告急时自愈清理，可与本机制共存；它管「事后清理」，本机制管「事前拦截」。
4. **已落地**：构建搬到 GitHub Actions，服务器只 `docker pull`（不承担构建内存与缓存开销，假死风险从根上消失）。这是当前推荐的生产发布方式，见下一节。

---

## 生产发布：GitHub Actions 构建 + 服务器只拉取（已验证，推荐）

> **结论（2026-12 实测，已投产）**：这条链路可行且是当前推荐路径。
> 证据：GitHub 上 `CI`（verify）与 `Release Image #1` 全部通过（构建+推送 4m21s），
> 服务器执行 `bt-deploy.sh --image <ref>` 部署成功；**此后服务器不再执行 `docker build`**。
> 镜像仓库已切到**阿里云 ACR 个人版**（`Release Image #12` 推送成功、服务器拉取部署成功）：
> 实测 GHCR 跨境拉取只有 **0.08 MB/s**（1GB 镜像约 3.5 小时），ACR 走国内节点通常快一个数量级，详见下方「阿里云 ACR 个人版」。
>
> 为什么必须这样：`docker build` 不受 compose `mem_limit` 约束，4G 内存机器跑 `next build`
> 时峰值可达数 GB，reclaim 不动就进入 swap 抖动——sshd / nginx / 宝塔面板全部无响应，
> 且不触发 OOM killer，只能强制重启（详见《部署资源保护》）。把构建移到 GitHub 后，
> 服务器只 `docker pull`，没有构建内存峰值，也不产生 BuildKit 缓存（40G 小盘友好）。

### 日常发布 SOP（三步）

```bash
# 1) 本地推到 gitee（仓库镜像会自动同步到 GitHub，触发 Release Image）
git push

# 2) GitHub → Actions → Release Image：等它变绿
#    Summary 页面最底部「镜像已推送」代码块里是可直接复制的第 3 步命令

# 3) 服务器执行（把 <ref> 换成上一行复制的镜像地址）
cd /www/wwwroot/dashan-oj
sudo git pull --ff-only
sudo bash scripts/bt-deploy.sh --image <ref> --yes
```

服务器侧依次做：`docker pull` → `docker tag <ref> oj-platform:app` → `up -d` → `db push` + 数据迁移 → 健康检查。
**不跑 docker build、不跑构建期资源预检、不产生 BuildKit 缓存。**

### 回滚 SOP

| 场景                    | 操作                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------- |
| 镜像有问题              | 用上一个 `sha-<7位>` 重跑：`bt-deploy.sh --image <上一个 sha tag> --yes`（几十秒，无需重建） |
| 镜像拉不下来 / 仓库故障 | 回退源码构建：`sudo bash scripts/bt-deploy.sh --yes`（带资源守卫，行为与历史版本一致）       |
| 数据库迁移导致的问题    | 迁移是幂等的；先回滚镜像，再用备份恢复数据（**升级前务必 `scripts/backup-oj.sh`**）          |

> 建议在服务器上维护 `deploy-history.txt`：每次记录「时间 / 镜像 sha tag / 操作人」，回滚时直接抄上一条。
> **不要用 `latest` 回滚**——`latest` 每次发布都会覆盖，回滚必须用不可变的 `sha-<7位>`。

### 一次性配置（GitHub → Settings → Secrets and variables → Actions）

| 类型     | 名称                | 必填 | 说明                                                                                                                       |
| -------- | ------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------- |
| Variable | `FRONTEND_URL`      | ✅   | 线上真实地址，如 `https://dsoj.run`。**`NEXT_PUBLIC_*` 构建期固化进前端 JS，必须与服务器 `.env` 完全一致**                 |
| Variable | `REGISTRY`          |      | 默认 `ghcr.io`；阿里云 ACR 填 `registry.cn-guangzhou.aliyuncs.com`（按控制台地域）；腾讯云 TCR 填 `ccr.ccs.tencentyun.com` |
| Variable | `IMAGE_NAMESPACE`   |      | 默认 GitHub 用户名（小写）；ACR/TCR 填你的命名空间（如 `dsoj`）                                                            |
| Variable | `IMAGE_NAME`        |      | 默认 `dashan-oj`；ACR/TCR 里仓库叫什么就填什么（如 `dsoj`）                                                                |
| Secret   | `REGISTRY_USERNAME` |      | GHCR 可留空（用 `github.actor`）；ACR 填阿里云账号；TCR 填账号 ID / 子账号                                                 |
| Secret   | `REGISTRY_PASSWORD` |      | GHCR 可留空（用 `GITHUB_TOKEN`）；ACR 填「访问凭证」的固定密码；TCR 填镜像仓库密码                                         |
| Variable | `MIRROR_REGISTRY`   |      | 选填，双推的第二个仓库（推荐 `ghcr.io` 作保底）；不填则只推主仓库                                                          |
| Variable | `MIRROR_NAMESPACE`  |      | 选填，第二个仓库的命名空间，默认同 `IMAGE_NAMESPACE`                                                                       |
| Secret   | `MIRROR_USERNAME`   |      | 选填，第二个仓库的用户名（GHCR 用 GitHub 用户名）                                                                          |
| Secret   | `MIRROR_PASSWORD`   |      | 选填，第二个仓库的密码（GHCR 用 PAT，需 `write:packages`）                                                                 |

- **GHCR**：零额外配置，但包默认私有 → 服务器首次需 `docker login ghcr.io`（PAT 带 `read:packages`）。
- **腾讯云 TCR / 阿里云 ACR（国内推荐）**：拉取快且稳定；只改上表两个 Variable + 两个 Secret，工作流不用动。
- **双推（推荐组合）**：`REGISTRY` 填国内仓库、`MIRROR_REGISTRY` 填 `ghcr.io`——日常从国内仓库拉（快），GHCR 保留一份作回滚/应急。工作流自动把同一批 tag 推到两个仓库。

### 阿里云 ACR 个人版（免费，实测最省事）

1. 控制台 → 容器镜像服务 → 个人版实例 → **命名空间**（如 `dsoj`）→ **镜像仓库**（如 `dsoj`）；
2. 「代码源」选 **本地仓库**（不需要 ACR 再去 GitHub 构建，镜像由 GitHub Actions 产出）；
3. 「访问凭证」设置**固定密码**（不是阿里云登录密码）；
4. **Registry Host 以控制台仓库详情页的「仓库地址」为准**，个人版现在有两种域名格式：

   | 类型                   | 示例                                                      | 说明                                           |
   | ---------------------- | --------------------------------------------------------- | ---------------------------------------------- |
   | 新版个人版（实例域名） | `crpi-xxxxxxxxxxxx.cn-guangzhou.personal.cr.aliyuncs.com` | 带 `crpi-` 实例 ID，**直接复制控制台里的地址** |
   | 旧版 / 通用域名        | `registry.cn-guangzhou.aliyuncs.com`                      | 部分老实例仍可用                               |

   仓库地址形如 `<Registry Host>/<命名空间>/<仓库名>`，拆成三个变量填写：

   ```
   REGISTRY          = crpi-xxxxxxxxxxxx.cn-guangzhou.personal.cr.aliyuncs.com
   IMAGE_NAMESPACE   = dsoj
   IMAGE_NAME        = dsoj
   ```

5. GitHub 配置（Settings → Secrets and variables → Actions）：

   ```
   Variables: REGISTRY=crpi-xxxxxxxxxxxx.cn-guangzhou.personal.cr.aliyuncs.com
              IMAGE_NAMESPACE=dsoj
              IMAGE_NAME=dsoj
              MIRROR_REGISTRY=ghcr.io          # 可选，保底
   Secrets:   REGISTRY_USERNAME=<阿里云账号>
              REGISTRY_PASSWORD=<ACR 固定密码>
              MIRROR_USERNAME=<GitHub 用户名>   # 可选
              MIRROR_PASSWORD=<带 write:packages 的 PAT>
   ```

   > `REGISTRY_*` 必须建在 **Secrets** 里，不能建在 Variables（Variables 是明文，且工作流读 `secrets.*`）。

6. 服务器**一次性登录**（私有仓库需要，之后凭证持久化在 `/root/.docker/config.json`）：

   ```bash
   docker login crpi-xxxxxxxxxxxx.cn-guangzhou.personal.cr.aliyuncs.com -u <阿里云账号>
   ```

7. 部署（把 `sha-xxxxxxx` 换成 Release Image 输出的那个）：

   ```bash
   sudo bash scripts/bt-deploy.sh --image crpi-xxxxxxxxxxxx.cn-guangzhou.personal.cr.aliyuncs.com/dsoj/dsoj:sha-xxxxxxx --yes
   ```

> 个人版免费但有限额（仓库数 / 拉取次数，以控制台「概览」为准）；建议在 ACR 设置「保留最近 N 个 tag」的清理规则，释放空间。

#### 已跑通记录（2026-12，`Release Image #12`）

- 配置：`REGISTRY=crpi-xxxxxxxxxxxx.cn-guangzhou.personal.cr.aliyuncs.com`、`IMAGE_NAMESPACE=dsoj`、`IMAGE_NAME=dsoj`；
- 结果：`docker/build-push-action` 推送成功，ACR 出现 `sha-<7位>` 与 `latest` 标签；
- 服务器 `bt-deploy.sh --image <host>/dsoj/dsoj:sha-xxxxxxx --yes` 拉取并部署成功。

落地过程中踩到三个坑，均已修复并加了校验（后人不要回退）：

| 报错                                                           | 根因                                                     | 修复                                                    |
| -------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------- |
| `push access denied, repository does not exist`                | 镜像名默认 `dashan-oj`，与 ACR 仓库 `dsoj` 不一致        | 新增 `IMAGE_NAME` 变量（默认 `dashan-oj`）              |
| 路径出现 `.../dsoj/dsoj/dsoj/dsoj`                             | `REGISTRY` 填了完整仓库地址（带命名空间/仓库名）         | 工作流校验 `REGISTRY` 只能是域名，带 `/` 直接 fail-fast |
| `unknown manifest class for application/vnd.oci.empty.v1+json` | buildx 默认附加 provenance/SBOM 证明清单，ACR 个人版不认 | `release.yml` 设 `provenance: false` / `sbom: false`    |
| 登录报 Unauthorized（没有具体原因）                            | 凭据缺失或放错位置（Variables 而非 Secrets）             | 新增「校验仓库凭据」步骤，直接指出缺哪个 Secret         |

### 工作流行为（`.github/workflows/release.yml`）

- 触发：push 到 `master/main`、打 `v*` tag、或手动 `workflow_dispatch`；同分支并发只保留最新一次（不会排队堆积）。
- 产出标签：`sha-<7位>`、`latest`、以及 git tag（打 tag 时）。
- 镜像 label `dsoj.frontend-url` 记录构建时固化的前端地址，部署脚本会与服务器 `.env` 比对并告警。
- 构建缓存用 GitHub Actions Cache（`mode=min`，避免顶满 10G 配额）。
- `ci.yml` 只做校验（typecheck / lint / test / build / compose config），**不再重复构建镜像**；Dockerfile 变更由本工作流在 master 上验证。

### 硬约束（必须记住）

1. **`FRONTEND_URL` 三处一致**：GitHub Variable、服务器 `.env`、镜像构建参数。只改服务器 `.env` 时，浏览器端仍会请求旧域名（脚本会告警，但改不了已构建的镜像）——必须重新跑 Release Image。
2. **镜像只构建 `linux/amd64`**：服务器是 x86_64；换 ARM 机器需在 workflow 里加 `platforms`。
3. **私有仓库有 Actions 额度**：免费 2000 分钟/月；一次镜像构建约 5–25 分钟（有缓存时更快），公开仓库免费。
4. **镜像仓库要设保留策略**：TCR/ACR 建议只保留最近 10 个 tag；GHCR 无自动清理，需偶尔手动删旧 package。
5. **服务器不再需要构建缓存**：切到镜像发布后可一次性 `docker builder prune -af` 释放几个 G。

### 故障排查

| 现象                                                                  | 原因                                                     | 处理                                                                        |
| --------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------- |
| `镜像拉取失败`                                                        | 私有包未登录 / 国内拉 ghcr.io 超时                       | `docker login` 对应仓库；或切 ACR/TCR（改 Variable + Secret）               |
| `镜像拉取 401/403`（ACR）                                             | 未登录、固定密码错、或命名空间/仓库名拼错                | 服务器 `docker login <控制台仓库地址的 host>` 后重试                        |
| 推送报 `unknown manifest class for application/vnd.oci.empty.v1+json` | buildx 默认附加 provenance/SBOM 证明清单，ACR 个人版不认 | 已在 `release.yml` 设 `provenance: false` / `sbom: false`，勿删             |
| 推送报 `repository does not exist`                                    | `IMAGE_NAME` 与 ACR 仓库名不一致                         | 设 `IMAGE_NAME=<仓库名>`，或改 ACR 仓库名                                   |
| 推送报 `.../dsoj/dsoj/dsoj/dsoj` 路径重复                             | `REGISTRY` 里带了命名空间/仓库名                         | `REGISTRY` 只填域名，命名空间/仓库名分别用 `IMAGE_NAMESPACE` / `IMAGE_NAME` |
| 部署脚本告警「镜像前端地址与 .env 不一致」                            | CI 的 `FRONTEND_URL` 与服务器不同                        | 改 GitHub Variable → 重跑 Release Image → 再部署                            |
| Release Image 在「计算镜像名与标签」就红                              | 未配置 `FRONTEND_URL` 变量（脚本 fail-fast）             | 补上 Variable 后手动 Run workflow                                           |
| 容器起不来 / 健康检查失败                                             | 镜像架构不符、或迁移失败                                 | 看 `docker compose logs app`；回滚到上一个 sha tag                          |

### 与源码构建的关系

`--image` 与源码构建是**两条并行路径**，互不影响：

- **日常升级**：`--image`（推荐，服务器零构建）；
- **首次部署 / 没有 GitHub 或 Actions 不可用**：`sudo bash scripts/bt-deploy.sh --yes`（源码构建，已带资源守卫、构建前预检与垃圾回收）。

## 评测系统架构

### 评测路径

```
judger.ts → executor-core.ts → [bwrap 沙箱] → runner.sh → dsoj-watch（C 同步监视器）→ 选手进程
```

沙箱是可选层（`JUDGE_SANDBOX=auto|required|none`）：启用时选手进程在独立 user/pid/net/mount 命名空间内，根文件系统只读、无网络、应用源码与其它题目测点不可见（见 [JUDGE_SANDBOX.md](JUDGE_SANDBOX.md)）。未启用时行为与旧版一致。

| 组件         | 职责                                                                               |
| ------------ | ---------------------------------------------------------------------------------- |
| `bwrap`      | 可选：构造空 root + 命名空间隔离（文件/网络/进程）                                 |
| `dsoj-watch` | C 同步进程，100µs 采样 RssAnon 内存 + wait4 rusage CPU 时间 + CLOCK_MONOTONIC 墙钟 |
| `runner.sh`  | 设置 ulimit（栈/CPU/进程数/FD/文件大小），调用 dsoj-watch 执行选手程序             |
| `ulimit`     | 系统级软限制：`-t` CPU 秒、`-s` 栈大小、`-u` 进程数、`-n` FD、`-f` 文件大小        |

### 资源限制机制

| 资源     | 限制方式                                            | 说明                                          |
| -------- | --------------------------------------------------- | --------------------------------------------- |
| CPU 时间 | `dsoj-watch` wait4 rusage + `ulimit -t`             | TLE 判定用真实 CPU（realCpuMs），不受并发影响 |
| 墙钟时间 | `dsoj-watch` CLOCK_MONOTONIC + Node setTimeout 硬杀 | 防 sleep 型死循环                             |
| 内存     | `dsoj-watch` RssAnon 采样                           | 不含共享库，精确                              |
| 输出大小 | `dsoj-watch` 实时检测 + runner.sh 退出后 stat       | OLE 触发 SIGKILL，退出码 153                  |
| 栈大小   | `ulimit -s`                                         | 默认 8MB                                      |
| 进程数   | `ulimit -u`                                         | 默认 4096                                     |

### 临时文件

评测临时文件（编译产物、stdin/stdout/answer）写入 `/app/temp/judge/`，挂载为 **tmpfs（内存盘）**：

```yaml
# docker-compose.yml
tmpfs:
  - /app/temp:rw,exec,size=512m,uid=1001,gid=1001
```

- `exec`：允许执行编译产物（缺省 tmpfs 带 noexec，会导致全部 RE）
- `uid/gid=1001`：挂载即属 nextjs 用户（缺省 root，导致 EACCES）
- 容器重启自动清空

### 关键配置项

| 环境变量 / 设置                | 默认值                                        | 说明                                    |
| ------------------------------ | --------------------------------------------- | --------------------------------------- |
| `JUDGE_MAX_CONCURRENT`         | 2（代码默认；部署脚本生成 `.env` 时保守设 1） | 同时评测的提交数（建议 = CPU 核数 - 1） |
| `JUDGE_CASE_CONCURRENCY`       | 3（4核）                                      | 单提交内测点并发数                      |
| `JUDGE_LARGE_CASE_CONCURRENCY` | 同 caseConcurrency                            | 大测点（>2MB）并发数                    |
| `JUDGE_ENABLE_ASAN`            | false                                         | AddressSanitizer，开启需 2-3x 内存      |
| `JUDGE_ENABLE_UBSAN`           | false                                         | UndefinedBehaviorSanitizer              |

查看当前运行时配置：

```bash
docker compose logs app | grep "评测运行时配置"
```

---

## 评测性能优化

### 已实施优化

| 优化项           | 效果                                     | 实施方式                                                                   |
| ---------------- | ---------------------------------------- | -------------------------------------------------------------------------- |
| glibc 替代 musl  | 消除 7x printf/scanf/math 慢             | Dockerfile 基础镜像由旧版 alpine/musl 改为当前 debian trixie-slim（glibc） |
| tmpfs 替代磁盘卷 | 消除百万行 I/O 磁盘延迟                  | docker-compose.yml `app_temp` volume → tmpfs                               |
| `-march=native`  | 利用 CPU AVX2/AVX-512 自动向量化，10-20% | compiler.ts 编译参数                                                       |
| 统一评测路径     | 无分支探测失败、无回退开销               | 删除 Docker 沙箱 / bwrap 分支                                              |
| 测点磁盘缓存     | 避免每次回源 Mongo 拉百万行字符串        | init.ts 启动自检 data/testdata 可写                                        |

### 服务器 CPU 调优

腾讯云 S5 实例为 KVM 虚拟机，CPU 频率由 hypervisor 管理，guest 内核不暴露 `cpufreq` sysfs，无法在容器内或宿主机内调整 governor。此优化路径不适用。

### 性能基准

| 环境                 | 耗时  | 说明                                     |
| -------------------- | ----- | ---------------------------------------- |
| 本地 WSL（高频 CPU） | ~1.6s | 基准参照                                 |
| 云端优化前           | ~3.4s | alpine + musl + 磁盘 + bwrap             |
| 云端优化后           | ~2.9s | glibc + tmpfs + -march=native + 统一路径 |

### 剩余瓶颈

云端 2.5GHz 单核 vs 本地更高频率 CPU，差距约 40%，只能通过硬件升级消除。软件层面已无优化空间。

---

## 评测故障排查

### 全部 RE（time=0）

**原因**：tmpfs 缺少 `exec` 标志，编译产物无法执行。

**检查**：

```bash
docker compose exec app mount | grep /app/temp
# 应包含 exec，若显示 noexec 则有问题
```

**修复**：确认 docker-compose.yml 中 tmpfs 选项包含 `exec`。

### EACCES: permission denied, mkdir '/app/temp/judge'

**原因**：tmpfs 缺少 `uid/gid`，默认属 root。

**修复**：确认 docker-compose.yml 中 tmpfs 选项包含 `uid=1001,gid=1001`。

### 评测 SE（系统错误）

**检查日志**：

```bash
docker compose logs app --tail 50 | grep -E "评测|EACCES|error"
```

常见原因：

- `/app/data/testdata` 不可写 → `docker compose exec -u root app chown -R 1001:1001 /app/data`
- MongoDB 连接失败 → 见上方「修复 Mongo 副本集」
- dsoj-watch 未编译 → `docker compose exec app ls -la /app/lib/judge/dsoj-watch`

### 评测性能异常（比本地慢很多）

**检查清单**：

```bash
# 1. 确认镜像基于 debian-slim（非 alpine）
docker compose exec app cat /etc/os-release | grep PRETTY_NAME

# 2. 确认 tmpfs 生效
docker compose exec app mount | grep /app/temp

# 3. 确认 CPU 频率（腾讯云 KVM 不暴露 cpufreq，跳过）
cat /proc/cpuinfo | grep "model name" | head -1

# 4. 确认 -march=native 生效（编译日志）
docker compose logs app | grep "march"
```
