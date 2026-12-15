# deepseekRuntime

把 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的官方
SDK 运行时（`dsh --profile sdk`，JSON-RPC over stdio）包成一个 HTTP 服务，
供你的 Web AI 助手在“用户需要 agent 执行任务”时调用。

- **不重写 agent 循环**：直接复用 harness 的 `sdk` profile（工具、技能、MCP、
  沙箱、审批、会话持久化、压缩全都在里面）。
- **每用户一个运行时进程 + 独立工作区**：不同登录用户互不干扰。
- **技能、MCP 开箱可用**：见下文。

```
浏览器/Web 后端  ──HTTP──▶  runtime/server.mjs  ──stdio JSON-RPC──▶  dsh（每个用户一个子进程）
                                   │
                                   ├─ repo/  （克隆的 deepseek-harness 源码，已构建 lib）
                                   ├─ runtime.patch.yml（覆盖：relay 模型 / 不审批 / 每用户会话目录 / MCP）
                                   ├─ dsh-home/（共享：profile、skills）
                                   └─ data/（每用户 workspace 与 sessions）
```

## 目录

| 路径 | 作用 |
| --- | --- |
| `repo/` | deepseek-harness 源码（tag `dsh-v0.2.1-rc.5`）。只有 `apps/cli/lib/bin.js` 和 `packages/sdk/client/lib/index.js` 是运行必需产物。 |
| `runtime/runtime.patch.yml` | 叠加在 `sdk` profile 之上的补丁层（模型中转站、免审批、每用户会话目录、技能目录、MCP）。 |
| `runtime/server.mjs` | 零依赖 `node:http` HTTP 层（版本化 `/v1/sessions` + 兼容 `/v1/runs`）。 |
| `runtime/engine/adapter.mjs` | Agent Engine Adapter：唯一接触 Harness 的地方（每用户进程池、会话、取消、恢复）。 |
| `runtime/tools/session-dump.mjs` | 调试工具：把 `session.v4.jsonl.zstd` 解成逐事件的可读轨迹（turn / 工具调用 / 重试 / 错误）。 |
| `runtime/tests/` | mock 中转站 + 端到端验收（`e2e.mjs`，18 项）。 |
| `docs/` | 架构、源码研究、API、测试报告、部署、OpenSandbox 方案、插件预留设计。 |
| `start.bat` | Windows 一键启动（选 Node 24 + 就绪后自动开网页）。 |
| `deploy/` | 容器栈：Dockerfile、docker-compose、每用户引擎容器的对照说明（仿本地 ria/OpenSandbox）。 |
| `runtime/web/` | 内置聊天页（`index.html` + `styles.css` + `app.js` + `favicon.svg`），`GET /` 直接打开。 |
| `runtime/.env.example` | 配置样例，复制成 `runtime/.env` 使用。 |
| `runtime/shared-skills/` | 所有用户共享的技能根目录（默认已加入扫描）。 |
| `runtime/dsh-home/` | 运行时自动创建：`profiles/sdk`、`skills/`。 |
| `runtime/data/` | 运行时自动创建：`workspaces/<用户key>/`、`sessions/<用户key>/`。 |

## 一、准备源码（仅一次）

需要 **Node ≥ 24.21**（或 `^22.19`）和 **pnpm 11.28.5**。项目里已用 Node 24.21
构建过一次；若换机器，按下面重做：

```bash
# 在 repo/ 目录内
export PATH=/path/to/node24/bin:$PATH          # Windows Git Bash 示例：/d/nvm/v24.21.0
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# 依赖（国内建议走镜像）
corepack pnpm install \
  --registry https://registry.npmmirror.com \
  --fetch-retries 6 --fetch-timeout 180000

# 构建 host lib（不要跑整条 build:lib:host，它会额外打包桌面端）
node --max-old-space-size=4096 ./node_modules/typescript/bin/tsc -b tsconfig.host.json
./node_modules/.bin/tsdown --config-loader native --env.DSH_BUILD_FACE host
```

构建成功的标志：

```bash
ls repo/apps/cli/lib/bin.js
ls repo/packages/sdk/client/lib/index.js
```

## 二、配置

```bash
cp runtime/.env.example runtime/.env
```

至少填三项：

```ini
LLM_BASE_URL=https://你的中转站/v1      # 注意要带 /v1
LLM_API_KEY=sk-xxx
LLM_MODEL=deepseek-chat
```

建议也设置 `RUNTIME_TOKEN`（Web 后端调用时带 `Authorization: Bearer ...`）。

> 中转站走 OpenAI 兼容协议（`/chat/completions`）。如果你的网关是 DeepSeek
> 原始方言导致思考内容异常，可在 `.env` 里加 `LLM_THINKING_FORMAT=deepseek`。

## 三、启动

Windows 一键启动：双击项目根目录的 **`start.bat`**（自动选 Node 24，就绪后自动打开网页）。

或手动：

```bash
node runtime/server.mjs
```

> Windows 默认 `node` 可能是旧版；本项目需要 Node 20+（推荐 24）。`start.bat` 已处理。
> 想关掉“自动打开浏览器”：运行前 `set RUNTIME_OPEN_BROWSER=0`。

启动时会先做两件事（失败会直接退出，不会带病上线）：

1. `--dump-config` 组合 profile + 补丁，初始化 `dsh-home/profiles/sdk` 并检查补丁语法/目标 id。
2. 真正拉起一个探针运行时做 `initialize` 握手，确认所有插件都能挂载。

> 冷启动要挂载全部插件，可能超过 SDK 默认的 10s。桥里已把这一步放宽到
> `RUNTIME_INIT_TIMEOUT_MS`（默认 90000ms），机器慢可再调大。

成功日志：

```
deepseekRuntime listening on http://127.0.0.1:8787
provider=relay model=deepseek-chat ...
```

### 直接用浏览器聊（内置网页）

启动后浏览器打开 `http://127.0.0.1:8787/` 就是聊天页（深色主题、移动端自适应）：

- **左侧会话列表**：自动列出当前用户的历史会话（标题、轮次数、时间），点击即可恢复
  完整对话——包括思考过程、工具调用卡片和 Markdown 回答；新会话、删除（带确认）都在这里。
- **右上角设置弹窗**：填中转站 `地址`（OpenAI 兼容，包含 `/v1`）、`API Key`、`模型`
  （可从 `/healthz` 自动带出候选），以及可选的「服务端地址」「用户」「Token」。
  页面每次请求把这份配置带给桥，桥把它注入到该用户的运行时子进程环境里，
  真实调用你的中转站——**不需要在 `.env` 里写死 key**。
- **对话区**：用户/助手气泡、Markdown（标题/列表/表格/引用/链接）、代码块（带复制按钮）、
  可折叠的「思考过程」、可展开的工具调用卡片（参数 + 输出 + 失败态）；运行中显示状态胶囊和
  「停止」按钮（调用 `/v1/sessions/:id/cancel`），输入框 Enter 发送、Shift+Enter 换行。
- **用户身份**：首次打开自动生成 `web-<hex>` 用户 id，可在设置里修改；「Token」填 `.env`
  里的 `RUNTIME_TOKEN`（没设就留空）。
- 页面和接口同源，走 `/v1/sessions` + `/v1/sessions/:id/messages/stream`；兼容接口
  `/v1/runs/stream` 保留给已有调用方。

> 改了中转站地址/Key/模型后，桥会把该用户当前的运行时进程淘汰并按新配置重启，
> 会话记录在磁盘上，下次请求会续上。中转站的模型需要支持工具调用（agent 要用工具）。
> 中转站/Key 只存在浏览器本地和桥的内存里，不落盘、不写日志。
> 当前 Harness 不通过 SSE 推送逐 token 增量，助手内容在每一步完成后才出现，所以等待期间
> 显示的是加载指示而不是逐字打字；被「停止」中断的那一轮也不会写入会话日志（之前完成的轮次保留）。

页面文件在 `runtime/web/`（无构建步骤，直接改即可，刷新生效），静态资源只开放白名单里的
`/`、`/styles.css`、`/app.js`、`/favicon.svg`。API 已开启 CORS
（`Access-Control-Allow-Origin: *`，鉴权走 Bearer 头而非 Cookie），所以你也能
在自己的前端里直接 `fetch` `/v1/runs/stream`，用法见下一节。

## 四、HTTP 接口

鉴权：每请求带 `X-User-Id`（Web 后端在用户登录后填入）；若设置了
`RUNTIME_TOKEN`，还要带 `Authorization: Bearer <token>`。

完整字段、错误码与 SSE 语义见 [docs/03-Runtime-API.md](../docs/03-Runtime-API.md)。
这里只列最常用的。

### `GET /healthz`
返回 `{ ok, provider, model, users, maxProcesses, uptimeMs }`。

### `POST /v1/sessions`（推荐）
```json
{ "llm": { "baseUrl": "https://你的中转站/v1", "apiKey": "sk-...", "model": "deepseek-chat" } }
```
返回 `201 { "sessionId": "u<指纹>-<uuid>" }`。只分配 id，首条消息时才落盘。

### `GET /v1/sessions`
列出当前用户的会话（磁盘扫描）：`{ "sessions": [{ "sessionId", "title", "createdAt", "updatedAt", "turns", "model", "state" }] }`，
时间戳为毫秒数，按 `updatedAt` 倒序；`state` 为 `idle|running|error`。

### `GET /v1/sessions/:id`
返回 `{ sessionId, state: "idle|running|error", loaded, model, lastError?, startedAt? }`。

### `GET /v1/sessions/:id/history`
从会话日志重建可读历史：`{ sessionId, title, createdAt, updatedAt, turns, model, items }`。
`items` 按轮次排列：用户消息 `{ role:"user", text, time }`，助手消息
`{ role:"assistant", turn, time, status, error?, parts:[...] }`，`parts` 为
`reasoning` / `text` / `tool`（含 `callId,name,arguments,result,isError`）。跨用户 `403`，不存在 `404`。

### `POST /v1/sessions/:id/messages`
```json
{ "input": "帮我把当前目录下的 csv 汇总成 xlsx" }
```
返回 `{ "sessionId": "...", "finalResponse": "..." }`。

### `POST /v1/sessions/:id/messages/stream`
同上请求体，返回 SSE：

```
event: notification   data: {...一条 session 通知/事件...}
event: result         data: {"sessionId":"...","finalResponse":"..."}
event: cancelled      data: {"sessionId":"...","message":"..."}   # 被 /cancel 中断
event: error          data: {"code":"...","message":"..."}
```

### `POST /v1/sessions/:id/cancel`
无请求体。回收该用户运行进程以中断当前轮次（Harness SDK 没有 cancel RPC）。
会话已持久化，下一条消息会自动 resume；也可显式 `POST /v1/sessions/:id/resume`。

### `DELETE /v1/sessions/:id`
删除会话磁盘目录并回收进程，之后 `GET` 返回 404。

### `POST /v1/runs`（兼容接口，内置网页已改用 `/v1/sessions/*`）
请求 `{ "input": "...", "sessionId": "可选", "llm": {...} }`，不传 `sessionId`
就新建。返回 `{ sessionId, finalResponse }`。

### `POST /v1/runs/stream`（兼容接口）
同样的请求体，返回 SSE（事件同上，另有 `error`）。每 15 秒一行 `: ping` 心跳。

### 错误码
| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `MISSING_USER` / `BAD_REQUEST` / `BAD_SESSION_ID` | 缺 `X-User-Id`、请求体不合法、会话 id 格式错误 |
| 401 | `UNAUTHORIZED` | token 校验失败 |
| 403 | `SESSION_FORBIDDEN` | `sessionId` 不属于该用户 |
| 404 | `SESSION_NOT_FOUND` | 无装载、无磁盘日志或已删除 |
| 413 | `TOO_LARGE` | 请求体过大 |
| 429 | `BUSY` / `CAPACITY` | 该用户已有任务在跑 / 活跃用户达上限 |
| 499 | `CANCELLED` | 非流式请求被取消（流式表现为 `cancelled` 事件） |
| 500 | `RUN_FAILED` | 任务执行失败（看返回的 message） |
| 503 | `SHUTTING_DOWN` | 服务正在退出 |

### Web 后端调用示例（Node/浏览器均可）

```js
const res = await fetch('http://127.0.0.1:8787/v1/sessions', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-user-id': currentUser.id,
    'authorization': `Bearer ${process.env.RUNTIME_TOKEN}`,
  },
  body: JSON.stringify({ llm }),
})
const { sessionId } = await res.json()

const run = await fetch(`http://127.0.0.1:8787/v1/sessions/${sessionId}/messages`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-user-id': currentUser.id,
    'authorization': `Bearer ${process.env.RUNTIME_TOKEN}`,
  },
  body: JSON.stringify({ input: userMessage, llm }),
})
const { finalResponse } = await run.json()
```

前端要做打字机效果就用 `/messages/stream`，把 `notification` 透传给前端。

## 五、技能（Skills）

技能 = 一个目录里的 `SKILL.md`，frontmatter 需要 `name`（小写 kebab-case，**必须
和目录名一致**）和 `description`：

```markdown
---
name: my-report-helper
description: 当用户要生成周报时使用……
---
# 具体步骤……
```

放置位置（会自动扫描）：

| 位置 | 可见范围 |
| --- | --- |
| `runtime/shared-skills/<name>/` | 所有用户（默认已加入） |
| `runtime/dsh-home/skills/<name>/` | 所有用户 |
| `runtime/data/workspaces/<用户key>/.dsh/skills/<name>/` | 仅该用户 |
| `.env` 的 `DSH_SKILL_DIRS=["绝对路径", ...]` | 追加共享根目录 |

示例见 `runtime/shared-skills/example-skill/SKILL.md`。改完技能**无需重启**（文件
系统监听会热更新目录；模型下一次请求即可见）。

## 六、MCP

用 `.env` 开启（每个运行时进程都会挂载）：

```ini
# stdio 型
MCP_STDIO_NAME=github
MCP_STDIO_COMMAND=npx
MCP_STDIO_ARGS=["-y","@modelcontextprotocol/server-github"]
MCP_STDIO_ENV={"GITHUB_TOKEN":"ghp_xxx"}

# streamable-http 型
MCP_HTTP_NAME=webfetch
MCP_HTTP_URL=http://127.0.0.1:3000/mcp
MCP_HTTP_HEADERS={"Authorization":"Bearer xxx"}
```

挂载后工具以 `mcp__<serverName>__<tool>` 命名对本 agent 可见。

> 当前每进程挂一套 MCP。若将来要做“每用户不同 MCP / 每用户不同 token”，在
> `server.mjs` 的 `harnessOptions()` 里按用户改写 `env` 即可（进程环境是每用户独立的）。

## 七、多用户隔离（重要）

当前档位：**每用户一个运行时进程 + 每用户独立工作区/会话目录 + `workspace-write` 沙箱**。

“隔离”分三层，粒度不同：

| 对象 | 是否隔离 | 说明 |
| --- | --- | --- |
| 不同用户 | **完全隔离（进程级）** | 各自独立的子进程；工作区 `data/workspaces/<用户key>`；会话目录 `data/sessions/<用户key>`；`sessionId` 内嵌用户 key，跨用户读/写/删除一律 `403` |
| 不同用户的中转站配置 | **隔离** | 每用户子进程独立的 `LLM_*` 环境变量；A 用 MiniMax、B 用别的模型可以同时跑（e2e 用例 10） |
| 同一用户的不同会话 | **会话日志隔离，工作区共享** | 每个 `sessionId` 有独立历史；但同一用户的所有会话共用同一个工作区目录——A 会话里生成的 `hello.txt`，B 会话里 `cat` 得到。需要“每会话独立工作区”的话，改 `engine/adapter.mjs` 的 `spawnEntry()` 即可（当前有意共享，方便同用户跨会话接力） |
| 同一用户并发请求 | **串行** | 同一用户同一时刻只跑一轮，第二条返回 `429 BUSY`；不同用户并行，受 `RUNTIME_MAX_PROCESSES` 限制（LRU 回收空闲进程） |

- 模型`cwd`和进程`cwd`都锁定在该用户工作区，agent 不能随意跳出。
- 审批策略设为 `never`（无人值守）：越权操作会被沙箱**拒绝**，而不是挂起等人点同意。
- **凭据**：中转站 key 只存在于浏览器 `localStorage` 和该用户子进程的环境变量里；会话日志的 `request/header` 只记 `provider/model`，服务端日志只记 `userKey/model`，不落 key。
- **会话日志含用户内容**（提示词、工具输出、文件片段），按用户目录落在磁盘上，要注意宿主机的文件权限。

**残余风险（务必知晓）**：外部/不可信用户最终需要更强的隔离。

- Windows 上的 `sandbox-local`（受限令牌 ACL）只是**部分执行**，不是内核级隔离；
  对“完全不可信”的外部用户，建议改用 E2B 微虚拟机/容器，并控制出网。
- 本桥默认只监听 `127.0.0.1`；请放在你自己的 Web 后端之后，由后端做身份校验后
  再转发，不要让浏览器直连。
- 所有用户和宿主共用同一个 OS 账号：工具理论上能读到工作区之外的文件。真隔离请接
  容器沙箱（见 `docs/05-OpenSandbox接入方案.md`）。

### 可选：切换到 E2B（预置位，未默认启用）

`runtime.patch.yml` 只做“宿主进程 + 本地沙箱”。要用远程微虚拟机时，另写一个覆盖
补丁（用 `RUNTIME_PATCHES` 叠加），把 `sandbox-local`/`fs-sandbox`/`subprocess`
替换为 `dsh-e2b`/`fs-e2b`/`subprocess-e2b`，并配好 E2B key。这样即使宿主被攻破，
用户代码也限定在一次性 microVM 里。该项作为后续加固，不影响现在跑通。

### 可选：容器模式（RUNTIME_ENGINE=docker）

把“每用户一个子进程”换成“每用户一个容器”，复刻本地 ria 栈
（网关 + 每会话沙箱容器）。网关照旧监听 8787 并持有 `docker.sock`；
`engine/docker-bin.mjs` 把 SDK 的 `node <dshBin>` 换成
`docker run -i --read-only`，只挂该用户的工作区、会话目录和共享 `DSH_HOME`。
沙箱策略自动切到 `danger-full-access`（容器即边界）。

已实测形态：`deploy/docker-compose.yml`（stock `node:24-bookworm-slim` + 只读
挂载已构建 repo）。网关容器启动时安装 `deploy/vendor/docker-cli`，引擎容器
每次冷启动 60–90s。工具（bash）、Skills、两用户隔离、取消、删除、网关重启后
resume 均已实测；真实中转站 key 在浏览器里，容器模式复测命令见
[`docs/04-测试报告.md`](../docs/04-测试报告.md) 第 8–9 节。逐项对照、隔离边界、
`dsrt:local` 自包含镜像说明见 [deploy/README.zh.md](../deploy/README.zh.md)。

## 八、进程与会话生命周期

- 每个活跃用户一个子进程，空闲 `RUNTIME_IDLE_MS`（默认 15 分钟）后回收；
  活跃用户超过 `RUNTIME_MAX_PROCESSES` 时按 LRU 回收最久未用的空闲进程。
- 回收后进程内存里的会话会丢失，但 `sessions/<用户key>/` 的 JSONL 还在；同一个
  `sessionId` 下次请求会自动 `resume` 续跑历史。
- 同一用户同一时刻只允许一个任务（返回 `429 BUSY`），避免工作区并发写冲突。

## 九、调试 Harness 执行过程

三种粒度，从粗到细：

### 1) 看一次会话的完整轨迹（推荐）

```bash
# 列出所有会话（按修改时间，附带轮次数）
D:\nvm\v24.21.0\node.exe D:\trae\deepseekRuntime\runtime\tools\session-dump.mjs --list

# 按 sessionId 看全过程；--turn 只看某一轮；--json 输出原始事件
D:\nvm\v24.21.0\node.exe D:\trae\deepseekRuntime\runtime\tools\session-dump.mjs <sessionId> --turn 13

# 按用户（web 页面的用户 id）看
D:\nvm\v24.21.0\node.exe D:\trae\deepseekRuntime\runtime\tools\session-dump.mjs --user web-8c5ec187
```

输出就是 Harness 的 `session/event` 流：`turn/start` → `system/message` →
`request/header`（模型/工具数）→ `assistant/attempt`（每次请求的 chunk 统计与失败原因）
→ `assistant/message`（reasoning / text / tool-call）→ `tool/call` → `tool/result` →
`step/end` → `turn/end`。hello.txt 那一轮实际长这样：

```
15:01:50.043  user/message       生成一个txt给我
15:01:52.161  assistant/message  reasoning(378) | tool-call pwsh {...}
15:01:52.878  tool/result        2026-12-10 15:01:52
15:01:55.302  assistant/message  reasoning(24) | tool-call write {...hello.txt...}
15:01:55.380  tool/result        <path>...hello.txt</path> Created file
15:01:56.823  assistant/message  tool-call read {...hello.txt...}
15:01:58.804  step/end           {"turn":13,"step":4}
15:01:58.808  turn/end           turn 13 completed
```

> 会话日志是追加写的多帧 zstd；`session-dump` 会逐帧解码，活进程正在写的尾部撕裂帧也能容错。

### 2) 边跑边看事件流（SSE）

```bash
curl.exe -N -X POST http://127.0.0.1:8787/v1/sessions/<sessionId>/messages/stream ^
  -H "content-type: application/json" -H "x-user-id: web-8c5ec187" ^
  -d "{\"input\":\"你好\",\"llm\":{\"baseUrl\":\"http://192.168.0.192:3050/v1\",\"apiKey\":\"sk-...\",\"model\":\"MiniMax-M3.1-Flash\"}}"
```

每个 `event: notification` 的 `data` 就是上面轨迹里的一条事件；结尾 `result` 或 `error`。

### 3) 绕过桥，直接跑 Harness（定位“是 Harness 还是桥”）

```bat
set DSH_HOME=D:\trae\deepseekRuntime\runtime\dsh-home
set DSH_SESSION_ROOT=D:\tmp\dsh-debug\sessions
set DSH_CWD=D:\tmp\dsh-debug\workspace
set LLM_BASE_URL=http://192.168.0.192:3050/v1
set LLM_API_KEY=sk-你的令牌
set LLM_MODEL=MiniMax-M3.1-Flash
D:\nvm\v24.21.0\node.exe D:\trae\deepseekRuntime\repo\apps\cli\lib\bin.js --profile sdk --patch D:\trae\deepseekRuntime\runtime\runtime.patch.yml headless "生成一个txt"
```

`headless` 会跑同一套 agent 循环并打印结果；同样的输入在这里复现不了、但在桥里能复现，
问题就在桥（`server.mjs`/`adapter.mjs`）。`--dump-config` 可看补丁合成后的完整配置。

### 4) 其他线索

- 服务端控制台：`runtime/data/server-console.log`（进程 spawn/reap、请求失败堆栈）。
- 会话状态：`GET /v1/sessions/<id>` 返回 `state/model/loaded/lastError`。
- 测试：`node runtime/tests/e2e.mjs`（mock，18 项）+ `runtime/tests/report.json`。

## 十、常见问题

- **启动报 `runtime is not built`**：没跑构建，见第一节，确认两个 `lib` 文件存在。
- **`warmup failed` 里提到某插件/补丁**：`runtime.patch.yml` 的 id 或字段和当前源码
  版本不匹配，按报错改；核心 id 见 `repo/packages/bundle/base/cordis.patch.yml`。
- **模型 401/404**：检查 `LLM_BASE_URL` 是否带 `/v1`、`LLM_MODEL` 是否是中转站里的名字。
  如果页面显示 `运行出错：401 ... Invalid token`，说明 Key 无效——常见原因是把“key 文件路径”
  粘进了 Key 输入框（页面现在会直接提示）。到中转站控制台「令牌」页复制完整 `sk-…`。
- **以前显示“（无文本输出）”，现在正常报错**：旧版把上游报错（401/429/5xx）当成
  “轮次完成、无文本”。现在 `adapter.mjs` 会把 `turn/end` 的错误抛出来，非流式回
  `502 AUTH/UPSTREAM_ERROR`，流式发 `event: error`。
- **一直报 `Stream ended without finish_reason` 并重试**：部分中转站的流式回复没有
  `finish_reason` 结束字段。补丁里 `compat.supportsFinishReason: false` 已兼容这种流
  （缺结束字段时按正常结束处理）。改了补丁要重启进程才生效。
- **想要流式**：用 `/v1/sessions/:id/messages/stream`（或兼容的 `/v1/runs/stream`）。
- **停止后那条提问不见了**：取消是进程级回收，进行中的轮次来不及写入会话日志，所以只有之前
  完成的轮次会保留；需要保留就等它跑完再发下一条。
