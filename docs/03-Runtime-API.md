# Runtime HTTP API（v1）

- Base URL：`http://127.0.0.1:8787`
- 内容类型：请求 `application/json`；流式响应 `text/event-stream`
- 通用请求头：
  - `Authorization: Bearer <RUNTIME_TOKEN>`（服务端设置了 token 时必填）
  - `X-User-Id: <终端用户 id>`（**必填**；由你的后端在认证浏览器用户后注入）
- 统一错误体：

```json
{ "error": { "code": "SESSION_FORBIDDEN", "message": "sessionId does not belong to this user" } }
```

- CORS：允许任意 Origin，允许头 `authorization, content-type, x-user-id`，允许方法 `GET, POST, DELETE, OPTIONS`。因此鉴权必须用 Bearer 头，不能用 Cookie。

> 安全边界：本服务**不做**终端用户认证，只信任上游注入的 `X-User-Id`。不要把端口直接暴露公网。

---

## 1. 会话生命周期

### 1.1 创建会话

`POST /v1/sessions`

```json
{
  "llm": {                        // 可选；不传则用服务端 .env 的 LLM_*
    "baseUrl": "https://relay.example/v1",
    "apiKey": "sk-...",
    "model": "deepseek-chat",
    "contextWindow": 128000,      // 可选，正整数
    "maxOutput": 8192,            // 可选，正整数
    "thinkingFormat": "deepseek"  // 可选，中转站方言
  }
}
```

响应 `201`：

```json
{ "sessionId": "u2bd806c97f0e00af-efb1713e-2822-40af-bdd2-5da8d6de0eb4" }
```

- `sessionId` 前缀 `u<16位hex>` 是该用户的指纹；服务端据此拒绝跨用户访问。
- 此时只分配 id 并确保用户进程可用；会话文件在首条消息时落盘。

### 1.2 列出会话

`GET /v1/sessions`

响应 `200`：

```json
{
  "sessions": [
    {
      "sessionId": "u2bd...-...",
      "title": "帮我看看这个仓库",
      "createdAt": 1796976767716,
      "updatedAt": 1796976851842,
      "turns": 3,
      "model": "deepseek-chat",
      "state": "idle"              // idle | running | error
    }
  ]
}
```

- 只返回 `X-User-Id` 自己的会话（磁盘扫描 `data/sessions/<用户key>/`），按 `updatedAt` 倒序。
- `title` 取自会话日志里的 `session/title`（或首条用户消息）；没有日志的会话不出现。
- `createdAt` / `updatedAt` 为毫秒时间戳。

### 1.3 查询会话状态

`GET /v1/sessions/:id`

响应 `200`：

```json
{
  "sessionId": "u2bd...-...",
  "state": "idle",          // idle | running | error
  "loaded": true,           // 当前进程是否已装载该会话
  "model": "deepseek-chat",
  "lastError": "..." ,      // 仅出错后出现
  "startedAt": 1765...      // 仅运行中出现
}
```

`404 SESSION_NOT_FOUND`：既未装载也无磁盘日志。

### 1.4 查询会话历史

`GET /v1/sessions/:id/history`

从会话日志重建可读历史，响应 `200`：

```json
{
  "sessionId": "u2bd...-...",
  "title": "...",
  "createdAt": 1796976767716,
  "updatedAt": 1796976851842,
  "turns": 3,
  "model": "deepseek-chat",
  "items": [
    { "role": "user", "text": "帮我看看这个仓库", "time": 1796976767800 },
    {
      "role": "assistant",
      "turn": 1,
      "time": 1796976779000,
      "status": "completed",        // completed | error | aborted | incomplete
      "error": "...",               // 仅非 completed 且记录了错误时出现
      "parts": [
        { "type": "reasoning", "text": "..." },
        { "type": "tool", "callId": "...", "name": "pwsh", "arguments": {...}, "result": "...", "isError": false },
        { "type": "text", "text": "..." }
      ]
    }
  ]
}
```

- 跨用户访问 `403 SESSION_FORBIDDEN`；id 格式非法 `400 BAD_SESSION_ID`；不存在 `404 SESSION_NOT_FOUND`。

### 1.5 发送消息（非流式）

`POST /v1/sessions/:id/messages`

```json
{ "input": "帮我看看这个仓库", "llm": { ... } }   // llm 可省略
```

响应 `200`：

```json
{ "sessionId": "u2bd...-...", "finalResponse": "……最后一条助手消息的纯文本……" }
```

- 服务端会等待整个 turn 结束（含工具调用）再返回。
- 同一用户已有轮次进行中 → `429 BUSY`。

### 1.6 发送消息（SSE 流式）

`POST /v1/sessions/:id/messages/stream`

请求体同上。响应为 `text/event-stream`，事件顺序：

| event | data | 说明 |
|---|---|---|
| （注释）`connected` | — | 建连后立即发送 |
| `notification` | Harness 原始通知 | 逐条转发 `session.event` / `session.status` 等 |
| `result` | `{ sessionId, finalResponse }` | 正常结束 |
| `cancelled` | `{ sessionId, message }` | 被 `/cancel` 中断 |
| `error` | `{ code, message }` | 失败 |
| （注释）`ping` | — | 每 15s 心跳 |

`result` / `cancelled` / `error` 三者只会出现一个，之后连接结束。

### 1.7 取消当前轮次

`POST /v1/sessions/:id/cancel`

- **无需请求体**（`sessionId` 只用于校验归属）。
- 响应 `200`：`{ "cancelled": true }`；该用户没有活跃进程时 `{ "cancelled": false }`。
- 语义：回收该用户运行进程 → 进行中的 SSE 收到 `cancelled` → 会话日志保留。
- 恢复方式：直接再发消息（自动 resume），或调用 `POST /v1/sessions/:id/resume`。

### 1.8 恢复会话

`POST /v1/sessions/:id/resume`

```json
{ "llm": { ... } }    // 可选
```

响应 `200`：`{ "sessionId": "..." }`。之后 `GET` 应看到 `loaded: true`。
没有磁盘日志的 id → `404 SESSION_NOT_FOUND`。

### 1.9 删除会话

`DELETE /v1/sessions/:id`

响应 `200`：`{ "deleted": true }`。会回收该用户进程并删除该会话的磁盘目录；之后 `GET` 返回 `404`。

---

## 2. 兼容接口与内置网页

内置网页（`runtime/web/`）现在使用 §1 的 `/v1/sessions/*` 接口与下表的静态资源；
`/v1/runs`、`/v1/runs/stream` 保留给已有调用方。

### `POST /v1/runs`
```json
{ "input": "...", "sessionId": "可选", "llm": { ... } }
```
- 不传 `sessionId` 时自动新建一个。
- 响应：`{ "sessionId": "...", "finalResponse": "..." }`。

### `POST /v1/runs/stream`
同上，返回 SSE（事件同 §1.6）。

### `GET /healthz`
```json
{ "ok": true, "provider": "relay", "model": "deepseek-chat", "users": 0, "maxProcesses": 4, "uptimeMs": 12345 }
```

### 内置网页静态资源（白名单）
- `GET /` → `runtime/web/index.html`（`text/html`）
- `GET /styles.css` → `text/css`
- `GET /app.js` → `text/javascript`
- `GET /favicon.svg` → `image/svg+xml`（`/favicon.ico` 自动跳转）
- 其他路径（如 `/server.mjs`）不在白名单内，返回 `404`。

---

## 3. 错误码

| HTTP | code | 何时出现 |
|---|---|---|
| 400 | `BAD_REQUEST` | JSON 非法、input 为空/超长、llm 字段非法 |
| 400 | `BAD_SESSION_ID` | sessionId 缺失或格式错误 |
| 400 | `MISSING_USER` | 缺少 `X-User-Id` |
| 401 | `UNAUTHORIZED` | Bearer token 不匹配 |
| 403 | `SESSION_FORBIDDEN` | 会话不属于该用户 |
| 404 | `SESSION_NOT_FOUND` | 无装载、无磁盘日志、或已删除 |
| 404 | `NOT_FOUND` | 路由不存在 |
| 405 | `METHOD_NOT_ALLOWED` | 路径对但方法不对 |
| 413 | `TOO_LARGE` | 请求体超过 `RUNTIME_MAX_INPUT_BYTES` |
| 429 | `BUSY` | 该用户已有轮次进行中（或 relay 配置变更撞上运行中） |
| 429 | `CAPACITY` | 进程池已满且无可回收空闲用户 |
| 499 | `CANCELLED` | 非流式请求被取消（出现在 SSE 中为 `cancelled` 事件） |
| 500 | `RUN_FAILED` / `INTERNAL` | 模型/工具执行失败、内部异常 |
| 503 | `SHUTTING_DOWN` | 服务正在退出 |

---

## 4. 调用示例

### curl（Windows 用 curl.exe，注意双引号转义）

```bash
# 1) 建会话（用 .env 里的服务端模型）
curl.exe -s -X POST http://127.0.0.1:8787/v1/sessions ^
  -H "Authorization: Bearer %RUNTIME_TOKEN%" ^
  -H "X-User-Id: alice" ^
  -H "Content-Type: application/json" ^
  -d "{}"

# 2) 发消息
curl.exe -s -X POST http://127.0.0.1:8787/v1/sessions/u.../messages ^
  -H "Authorization: Bearer %RUNTIME_TOKEN%" ^
  -H "X-User-Id: alice" ^
  -H "Content-Type: application/json" ^
  -d "{\"input\":\"hello\"}"

# 3) 流式
curl.exe -N -X POST http://127.0.0.1:8787/v1/sessions/u.../messages/stream ^
  -H "Authorization: Bearer %RUNTIME_TOKEN%" ^
  -H "X-User-Id: alice" ^
  -H "Content-Type: application/json" ^
  -d "{\"input\":\"SLOW 演示\"}"
```

### 浏览器（fetch + SSE）

```js
const res = await fetch('/v1/sessions/' + id + '/messages/stream', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-user-id': 'alice' },
  body: JSON.stringify({ input: 'hello' }),
})
const reader = res.body.getReader()
const dec = new TextDecoder()
let buf = ''
for (;;) {
  const { value, done } = await reader.read()
  if (done) break
  buf += dec.decode(value, { stream: true })
  let i
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const block = buf.slice(0, i); buf = buf.slice(i + 2)
    // 解析 event:/data: 行
  }
}
```

---

## 5. 语义说明（重要）

1. **一轮一用户**：同一 `X-User-Id` 同时只允许一个进行中的 turn；并发请求得到 `429 BUSY`。不同用户互不影响。
2. **cancel 是进程级**：Harness SDK 没有线上 cancel RPC，Runtime 通过回收子进程实现中断。已完成的轮次已持久化，恢复不丢上下文；**被中断的那一轮不会出现在会话日志里**（历史/列表只包含已完成的轮次）。
3. **llm 覆盖是「每用户进程」级**：同一用户带不同 relay 配置发消息会触发重建；运行中变更返回 `429 BUSY`。
4. **finalResponse**：只取最后一个 `assistant/message` 的文本块拼接；工具调用过程通过 SSE 的 `notification` 观察。
