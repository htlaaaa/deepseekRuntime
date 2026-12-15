# DeepSeek Harness 源码研究报告

- 研究对象：`repo/`（dsh v0.2.1-rc.5 源码与构建产物）
- 对应任务：Phase 1「先研究真实运行机制，再动手」
- 证据方式：下表每条结论都给出源码相对路径与行号（以本仓库实际代码为准）
- 能力标注：**已实测**＝在 `runtime/tests/e2e.mjs` 中跑通；**源码确认**＝读过实现；**理论可实现**＝设计可行但未实现；**暂不支持**＝当前版本无此能力

> 先给结论：Harness 是一个「插件化 Agent 宿主」，Agent 循环、会话日志、工具、Skills、MCP、LLM 适配全部由 Cordis 插件挂在同一棵树上。SDK 只是这棵树的 JSON-RPC 外壳。因此 Runtime 不需要重写 Agent，只需要**正确地装配 profile + 管理子进程 + 持久化边界**。

---

## 1. Agent 循环在哪里、怎么跑

**结论：** `ReactLoopAgent` 是唯一的 turn 驱动循环；一个 Agent 同时只允许一个进行中的 turn。

证据：

| 事实 | 位置 |
|---|---|
| 循环类与 phase 状态机 | `repo/packages/core/agent-loop/src/agent.ts:98`、`:100` |
| 已有活跃工作时拒绝再次进入 | `repo/packages/core/agent-loop/src/agent.ts:184`（`already has active work`） |
| turn 边界事件 | `repo/packages/core/agent-loop/src/agent.ts:307`（`turn/start`）、`:387`（`turn/end`） |
| 每个 turn 内的 step 循环 | `repo/packages/core/agent-loop/src/agent.ts:331`（`step/start`） |
| 助手消息落盘 | `repo/packages/core/agent-loop/src/agent.ts:538`（`assistant/message`） |
| 工具调用执行 | `repo/packages/core/agent-loop/src/agent.ts:551`（`executeToolCalls`） |

对本项目的含义：Runtime 的「一次消息」= 一个 turn；并发控制天然是「每会话串行、跨会话并行」。

## 2. 会话的创建与管理

**结论：** 会话由 `ctx.agents.create/resume` 创建；SDK server 用一个 `Map<sessionId, SessionRecord>` 管理多会话，同一进程可同时承载多个会话。

证据：

| 事实 | 位置 |
|---|---|
| SDK 多会话表 | `repo/packages/sdk/server/src/server.ts`（`sessions` 字段与 `getOrCreateSession`） |
| 创建 / 恢复入口 | `repo/packages/sdk/server/src/server.ts`（`createSession(sessionId, resume)`） |
| 并发创建去重 | `repo/packages/sdk/server/src/server.ts`（`sessionCreations`） |
| 工作目录按会话读写 | `repo/packages/sdk/server/src/server.ts`（`session/working-directory/*` 分支） |

对本项目的含义：一个用户进程内可以有多个会话；但为了隔离与简单性，本项目每个用户一个子进程，会话 id 里再编码用户指纹。

## 3. 多轮上下文如何维持

**结论：** 历史从会话日志重放，不是内存里的数组。同一 sessionId 的后续 `session/prompt` 会带上完整历史（含工具结果、skill 目录消息）。

证据：

| 事实 | 位置 |
|---|---|
| 会话事件先 append 再广播 | `repo/packages/core/agent-loop/src/agent.ts:307`、`:331`、`:538` |
| SDK 订阅整棵会话树 | `repo/packages/sdk/client/src/api.ts`（`subscribeSessionTree(this.id)`） |
| 多轮 e2e 断言（历史 roles 含 assistant，且第 3 轮消息数 ≥ 4） | `runtime/tests/e2e.mjs`（multi-turn 用例） |

标注：**已实测**。

## 4. LLM Provider 配置（含中转站）

**结论：** Provider 由插件声明；本项目用 `llm-pi-ai` + `openai-completions` API 形态接任意 OpenAI 兼容中转站。每个用户进程通过环境变量 `LLM_BASE_URL / LLM_API_KEY / LLM_MODEL` 注入自己的配置。

证据：

| 事实 | 位置 |
|---|---|
| compat 配置 schema（含 `supportsFinishReason`） | `repo/packages/llm/llm-pi-ai/src/config.ts:258`、`:263` |
| 路由级 compat 透传 | `repo/packages/llm/llm-pi-ai/src/config.ts:121-127`、`:472` |
| 本项目 relay provider 定义 | `runtime/runtime.patch.yml`（`llm-relay` 段） |
| 每用户 LLM 环境注入 | `runtime/engine/adapter.mjs`（`harnessOptions`） |

**关键坑（已实测）：** 部分中转站在 SSE 末尾不发 `finish_reason`，pi-ai 会判为传输错误并反复重试（默认 5 次，`repo/packages/llm/llm/src/retry-policy.ts:14`、`:23` TRANSPORT 可重试）。本项目在 patch 里声明：

```yaml
compat: !!js "({ supportsFinishReason: false, ... })"
```

pi-ai 会改为从已收到内容合成 `stop/toolUse`。e2e 用「永不发 finish_reason」的 mock 复现并验证通过。

## 5. 工具（Tools）

**结论：** 工具是独立插件，注册进全局工具表；模型按 schema 调用，执行前经过 sandbox/approval 策略。Windows 上 shell 工具是 `pwsh`，不是 `bash`（实测踩到）。

证据：

| 事实 | 位置 |
|---|---|
| 工具表与未知工具错误 | `repo/packages/core/tools/src/index.ts:511`（`ToolNotFoundError`，`UNKNOWN_TOOL`） |
| 按 scope 过滤工具视图 | `repo/packages/core/tools/src/index.ts:698`、`:714`、`:734` |
| bash 工具（win32 禁用） | `repo/packages/bundle/base/cordis.patch.yml:281`（`disabled: process.platform === 'win32'`） |
| pwsh 工具（win32 启用） | `repo/packages/bundle/base/cordis.patch.yml:285`；工具名 `pwsh` 见 `repo/packages/shell/tool-pwsh/src/index.ts:387` |
| 工具调用走 `ctx.shell` | `repo/packages/shell/shell/src/index.ts`（服务定义） |
| shell 执行链：bash-sandbox → subprocess → sandbox-local | `repo/packages/bundle/base/cordis.patch.yml:234-250` |

标注：**已实测**（mock 触发 shell 工具，命令输出回传模型）。

## 6. Skills

**结论：** Skills 是「会话级目录消息 + 一个 `skill` 加载工具」。目录以 `form:'catalog'` 的 user 消息注入，模型看到名称/描述后调用 `skill {name}` 读取正文。

证据：

| 事实 | 位置 |
|---|---|
| skill 目录是 catalog 形态消息 | `repo/packages/skill/tool-skill/src/index.ts:30-41` |
| 工具名 `skill` | `repo/packages/skill/tool-skill/src/index.ts:25` |
| 文件系统发现（含 customSkillDirs） | `repo/packages/skill/skill-filesystem/src/index.ts:58`、`:80`、`:168`、`:253` |
| 本项目挂载 shared-skills | `runtime/runtime.patch.yml`（`skill-filesystem` 的 `customSkillDirs`） |

标注：**已实测**（mock 调用 `skill example-skill`，技能正文回传模型）。

## 7. MCP

**结论：** MCP 客户端插件支持 stdio 与 Streamable HTTP 两种传输，工具以 `mcp__<server>__<tool>` 暴露。**它不在 base bundle 中**，本项目通过 patch 按环境变量选择性插入。

证据：

| 事实 | 位置 |
|---|---|
| 传输选择（stdio / StreamableHTTP） | `repo/packages/mcp/mcp-client/src/transport.ts:32-41` |
| 工具名命名规则 | `repo/packages/mcp/mcp-client/lib/index.js:58`、`:97` |
| 本项目可选挂载 | `runtime/runtime.patch.yml`（`mcp-stdio` / `mcp-http`，由 `MCP_*` 环境变量启用） |

标注：**源码确认 + 配置已接入**；e2e 未接真实 MCP server（需要外部进程/网络）。接入步骤见部署文档。

## 8. 流式输出

**结论：** SDK 通过通知推送流式事件：`session.event`（含 turn/step/assistant/tool 事件）与 `session.status`。Runtime 把通知原样转成 SSE `notification` 事件，最后再发一个 `result`。

证据：

| 事实 | 位置 |
|---|---|
| 客户端 `onNotification` / 订阅 | `repo/packages/sdk/client/src/api.ts`（`run(..., { onNotification })`） |
| Runtime SSE 转发 | `runtime/server.mjs`（`runMessage` 的 `writeEvent`） |
| e2e 断言 turn/start、turn/end、result | `runtime/tests/e2e.mjs`（SSE 用例） |

标注：**已实测**。

## 9. 中断（Interrupt）

**结论：** Agent 内部有 `cancel(cause)`，但**SDK 线上协议没有 cancel RPC**。因此 Runtime 的中断语义是「杀掉该用户子进程」：进行中的 turn 随进程终止，会话日志已在磁盘，下一条消息/恢复接口从日志继续。

证据：

| 事实 | 位置 |
|---|---|
| Agent 级取消 | `repo/packages/core/agent-loop/src/agent.ts:175-181` |
| SDK 客户端注释：无 wire-level cancel，超时请求会留在服务端继续跑 | `repo/packages/sdk/client/src/client.ts:180-182` |
| SDK 方法集只有 initialize/session.prompt/resume/wait/wd/shutdown | `repo/packages/sdk/server/src/server.ts`（`handleRequest` switch） |
| Runtime 实现 | `runtime/engine/adapter.mjs`（`cancelTurn` → `evict`） |
| e2e 断言 cancelled 事件 + 之后同会话继续可用 | `runtime/tests/e2e.mjs`（cancel 用例） |

标注：**已实测**（进程级中断 + 可恢复）。粒度是「整个用户进程」，不是单轮 token 级中断；同一用户同时只允许一轮，因此等价于中断当前任务。

## 10. 持久化与恢复

**结论：** 会话日志按 JSONL（可选 zstd）落盘，路径在 `DSH_SESSION_ROOT` 下按会话分组；恢复走 `agentLoop.resume`。

证据：

| 事实 | 位置 |
|---|---|
| 日志后缀 `.jsonl` / `.jsonl.zstd` | `repo/packages/session/session-persistence-jsonl/src/format.ts:40-47` |
| 会话文件发现 | `repo/packages/session/session-persistence-jsonl/src/index.ts:1688` |
| 恢复实现 | `repo/packages/core/agent-loop/src/index.ts:843`（`resume`） |
| SDK `session/resume` | `repo/packages/sdk/client/src/client.ts:306` |
| Runtime resume 接口 + 磁盘扫描 | `runtime/engine/adapter.mjs`（`resumeSession` / `persistedSessionDirs`） |

标注：**已实测**（取消后 resume、进程回收后按磁盘历史恢复）。

## 11. 文件与工作区

**结论：** 工作目录是会话属性；文件操作、shell、搜索都落在会话 cwd 下。本项目给每个用户独立 `workspaces/<userKey>` 与 `sessions/<userKey>`，二者互不越界。

证据：

| 事实 | 位置 |
|---|---|
| 工作目录插件 | `repo/packages/bundle/base/cordis.patch.yml:166`、`:169` |
| SDK 工作目录 RPC | `repo/packages/sdk/server/src/server.ts`（`session/working-directory/*`） |
| Runtime 每用户目录 | `runtime/engine/adapter.mjs`（`spawnEntry`：`dataDir/workspaces/<key>`、`dataDir/sessions/<key>`） |
| e2e 隔离断言（403 + 存储根不相交） | `runtime/tests/e2e.mjs`（isolation 用例） |

标注：**已实测**。

## 12. 并发与资源限制

**结论：** 单进程内多会话可并行；单会话严格串行。Runtime 层再加两道闸：每用户同时一轮（`BUSY 429`）与进程池上限 `RUNTIME_MAX_PROCESSES`（LRU 回收空闲进程）。

证据：

| 事实 | 位置 |
|---|---|
| 单 Agent 单 turn | `repo/packages/core/agent-loop/src/agent.ts:184` |
| 进程池与 LRU | `runtime/engine/adapter.mjs`（`ensure` / `maxProcesses`） |
| e2e 两用户并发且耗时重叠 | `runtime/tests/e2e.mjs`（concurrency 用例） |

标注：**已实测**。

---

## 附：本报告结论如何落到 Runtime

| Harness 机制 | Runtime 的用法 |
|---|---|
| ReactLoopAgent | 直接复用，不重写 |
| SDK JSON-RPC | 由 `engine/adapter.mjs` 封装为 `createSession/sendMessage/cancelTurn/resumeSession/destroySession` |
| 会话日志 | 作为「可恢复」的唯一真实来源 |
| 无 cancel RPC | 用进程回收实现中断，语义写入 API 文档 |
| 工具/Skills/MCP 插件 | 通过 `runtime.patch.yml` 装配，按环境变量开关 |
| finish_reason 兼容 | patch 中 `supportsFinishReason:false`，适配中转站 |
