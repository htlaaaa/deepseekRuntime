# 容器模式：仿照本地 OpenSandbox 栈的 DeepSeek Harness 部署

目标：把「网关 + 每用户独立沙箱容器」的形态复刻到 DeepSeek Harness 上。
参照你本地的 ria 栈：

| 你本地的容器 | 作用 | 本栈对应 |
| --- | --- | --- |
| `ria-runtime`（8787） | 网关：接收请求、管理沙箱、持有 `docker.sock` | `dsrt-runtime`（8787，持有 `docker.sock`） |
| `ria-opensandbox`（8080） | 沙箱管理器：创建/回收沙箱容器 | **不需要独立进程**：运行时内置 `runtime/engine/docker-bin.mjs` 直接 `docker run` 每用户引擎（OpenSandbox 的"管理器"角色被并入网关） |
| `sandbox-<uuid>` | 每会话执行体（codex-app-server） | `dsrt-engine-<userKey>`：每用户一个 Node 24 容器跑 `dsh --profile sdk` |
| `sandbox-egress-<uuid>` | 出网策略边车 | 暂用普通 bridge 网络（与参考栈默认 `{"defaultAction":"allow"}` 一致）；需要收紧时加白名单代理 |
| 外部网络 `ria-net` | 网关↔沙箱 | `dsrt-control`（网关）、`dsrt-sandbox`（引擎，独立网络，不接 docker.sock） |
| 数据卷 `opensandbox-runtime-<uuid>` | 沙箱工作区 | 宿主目录 bind mount，只挂该用户的 `workspaces/<key>` 与 `sessions/<key>` |

与参考栈的一个关键差异：ria 的运行时通过 OpenSandbox API 远程操作沙箱；
dsh 的 SDK 是 stdio JSON-RPC，所以这里用 **stdio 桥**（`docker-bin.mjs`）
把 `node <dshBin>` 换成 `docker run -i <engine image>`，协议不变。

## 目录

| 文件 | 作用 |
| --- | --- |
| `deploy/docker-compose.yml` | **已实测**的形态：stock `node:24-bookworm-slim` + 只读挂载已构建 repo；`dsrt-runtime` + 两个网络 |
| `deploy/vendor/docker-cli` | 静态 docker CLI（40 MB），网关容器启动时装到 `/usr/local/bin/docker` |
| `deploy/Dockerfile` | 自包含镜像 `dsrt:local` 的构建定义（容器内 pnpm + tsc + tsdown）；本机因 Docker Desktop 不稳定未产出，见文末 |
| `deploy/.env` | 宿主机路径（必须是**绝对路径**）、可选默认中转站、内存上限 |
| `runtime/engine/docker-bin.mjs` | stdio→`docker run -i` 桥；负责挂载、环境变量白名单、信号转发、容器清理 |
| `runtime/engine/adapter.mjs` | `RUNTIME_ENGINE=docker` 时把每个用户的引擎指向桥 |

## 启动

```bash
cd D:/trae/deepseekRuntime/deploy
docker compose up -d
curl -s http://127.0.0.1:8787/healthz
```

`deploy/.env` 的四行必须是**宿主机绝对路径**（Docker daemon 只认宿主路径）：

```ini
DSRT_DATA=D:/trae/deepseekRuntime/deploy/state/data
DSRT_DSH_HOME=D:/trae/deepseekRuntime/deploy/state/dsh-home
DSRT_PROJECT=D:/trae/deepseekRuntime/repo      # 已构建的 checkout（apps/cli/lib + node_modules）
DSRT_RUNTIME=D:/trae/deepseekRuntime/runtime    # runtime 代码 + runtime.patch.yml
```

打开 `http://127.0.0.1:8787/`。页面里的「中转站 URL / API Key / 模型」照常填，
它们只进入该用户的引擎容器环境变量，不落盘、不写日志。

确认引擎模式与容器：

```bash
curl http://127.0.0.1:8787/healthz
# {"ok":true,"engine":"docker","engineImage":"node:24-bookworm-slim",...}
docker ps --format '{{.Names}}  {{.Image}}  {{.Status}}'
# dsrt-runtime        node:24-bookworm-slim   Up ...
# dsrt-engine-<key>   node:24-bookworm-slim   Up ...   ← 只在该用户有活跃进程时存在
```

预热阶段会短暂出现 `dsrt-engine-workspace` 探针容器（`dump-config` 通道，
验证 patch 组合能挂载全部插件），结束即退出。

## 一次请求在容器里怎么走

```
浏览器 / 你的后端
      │ HTTP + X-User-Id
      ▼
dsrt-runtime（监听 8787，持有 docker.sock）
      │ 每用户一个 SDK 客户端；spawn node /app/runtime/engine/docker-bin.mjs
      ▼
docker run -i --read-only --tmpfs /tmp:exec --cap-drop ALL --network dsrt-sandbox \
  -v <宿主>/repo:/app/repo:ro \
  -v <宿主>/runtime/runtime.patch.yml:/app/runtime/runtime.patch.yml:ro \
  -v <宿主>/data/workspaces/<key>:/app/runtime/data/workspaces/<key> \
  -v <宿主>/data/sessions/<key>:/app/runtime/data/sessions/<key> \
  -v <宿主>/dsh-home:/app/runtime/dsh-home \
  node:24-bookworm-slim node /app/repo/apps/cli/lib/bin.js --profile sdk --patch /app/runtime/runtime.patch.yml
      │ stdio JSON-RPC（与本地模式同一个 SDK 协议）
      ▼
引擎容器：agent 循环、工具、Skills、MCP、会话 JSONL（全部在该用户目录内）
```

隔离边界（每用户）：

- 独立容器、独立 PID/网络/挂载命名空间；**不挂 docker.sock**。
- 只挂自己的 `workspaces/<key>`、`sessions/<key>`；别的用户的数据在容器里不存在。
- `--read-only` 根文件系统 + 可执行 `/tmp` tmpfs（native 加载器要在 `/tmp` mmap `.node`）；
  `--cap-drop ALL`、`no-new-privileges`、`--pids-limit 512`。
- 同用户的多个会话共享工作区（与本地模式一致），但会话日志目录各自独立。

## 与本地进程模式的能力差异

| 项 | 本地模式（默认） | 容器模式 |
| --- | --- | --- |
| 隔离粒度 | 进程 + Windows ACL 部分执行 | 容器命名空间 + 只挂自身数据 |
| 工具 shell | win32 用 `pwsh` | Linux 用 `bash`（`tool-bash`） |
| 沙箱策略 | `workspace-write`（windows-acl 部分执行） | `DSH_PERMISSION_MODE=danger-full-access`：容器即边界，进程内 fence 不再拦截 |
| 中断 | 杀子进程 | 停容器（`docker rm -f dsrt-engine-<key>`，日志已落盘） |
| 会话恢复 | 从磁盘 resume | 同（会话目录是宿主 bind mount，容器重建后仍在；已实测网关重启后 resume） |
| 中转站 key 所在 | 网关子进程环境 | 引擎容器环境（`docker inspect` 可见，日志/磁盘不可见） |
| 引擎冷启动 | 无 | 首次 `docker run` 约 60–90s（经 Windows 共享挂载读 repo）；之后复用常驻进程 |

## 注意与残余风险

1. **repo 以只读挂载进容器**：本形态不是自包含镜像，宿主路径必须存在且已构建。
   迁移到别的机器要重新安装/构建 repo（`runtime/README.zh.md` 的安装步骤）。
2. **key 进容器环境**：`docker run -e LLM_API_KEY=...` 会让本机 `docker inspect`
   看到明文；与任何"子进程环境变量"同级，且不会写入会话日志/磁盘。要更严可换成
   只传一次性凭据或容器内代理。
3. **引擎以 root 运行**：镜像默认用户；由于根文件系统只读、无 capabilities、
   无 docker.sock，逃逸面主要是内核；仍建议在不可信场景换成非 root + userns。
4. **出网默认放开**：与参考栈 egress 默认 allow 一致。要收紧时，把
   `dsrt-sandbox` 换成 `internal: true`，加一个白名单代理（squid/自研），引擎侧
   设置 `HTTP(S)_PROXY` 或改用透明代理。
5. **dump-config 也在容器里跑**：启动探针验证 patch 组合，坏补丁会在启动阶段就报错，
   而不是等用户第一条消息。

## 可选：自包含镜像 `dsrt:local`

`deploy/Dockerfile` 在 Linux 容器里 `pnpm install` + `tsc -b` + `tsdown`，产出
`/app/repo`（lib + node_modules）与 `/app/runtime`，并内置 docker CLI。构建：

```bash
docker build -f deploy/Dockerfile -t dsrt:local .
```

本机（Windows + Docker Desktop + 受限网络）未能稳定完成：BuildKit 在下载依赖时会
整体重启 Docker Desktop（连带你本地的 ria 栈一起重启），长驻容器方案也在
tar 复制/安装阶段遇到同样的重启。**这不是配置问题，是构建机的稳定性问题**；
换一台网络/内存正常的 Linux 构建机即可。产出镜像后，把 compose 里
`image: node:24-bookworm-slim` 换成 `dsrt:local`、删掉 `repo`/`runtime` 的宿主挂载，
并把 `RUNTIME_ENGINE_IMAGE` 改为 `dsrt:local` 即可，其余行为一致。

## 切回本地模式

```bash
cd D:/trae/deepseekRuntime/deploy && docker compose down
```
然后直接用 `start.bat` / `node runtime/server.mjs`；`RUNTIME_ENGINE` 不设置即为
`local`，行为与之前完全一致。
