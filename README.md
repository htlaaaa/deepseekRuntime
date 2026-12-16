# deepseekRuntime

基于 DeepSeek Harness 的通用 Agent Runtime：把「模型 + Skill + MCP 工具 + 会话」做成一个可以长期运行、给多个用户/外部系统共用的服务。

- 控制台（浏览器）：接入模型、上传 Skill、配置 MCP、多账号聊天、管理 API Key
- 对外接口：OpenAI 兼容的 `/v1/chat/completions`，任何 OpenAI SDK 改一个 `base_url` 就能接
- 原生接口：`/v1/sessions` + `/v1/runs` 的会话与事件流（SSE），适合需要工具事件、取消、增量的场景

## 快速开始

```bash
# 1) 构建 runtime 依赖（首次，详见 docs/07-部署文档.md）
# 2) 启动平台（Node >= 22.5，推荐 Node 24）
PLATFORM_TOKEN=dev-local-token \
PLATFORM_ADMIN_PASSWORD=admin123 \
PLATFORM_DATA_DIR=runtime/data/dev \
node runtime/platform/server.mjs

# 3) 打开控制台
#    http://127.0.0.1:8790/
#    默认账号 admin / admin123（用 PLATFORM_ADMIN_PASSWORD 修改）
```

模型相关的环境变量（可选）：`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`、`LLM_API`。
配了就会自动给控制台账号种一个可用模型，不配就去「模型」页手动接入。

## 5 分钟接入

1. 控制台「模型」页：选预设，填模型名和 API Key，点「测试连接」确认能通
2. 控制台「API 接入」页：生成一个 `rtk_...` 的 Key（只显示一次）
3. 用任意 OpenAI SDK 调用：

```python
from openai import OpenAI

client = OpenAI(api_key="rtk_...", base_url="http://127.0.0.1:8790/v1")
resp = client.chat.completions.create(
    model="mdl_xxx",  # 控制台「模型」页里的模型 id，也可以填模型名
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)
```

```bash
curl http://127.0.0.1:8790/v1/chat/completions \
  -H "Authorization: Bearer rtk_..." \
  -H "Content-Type: application/json" \
  -d '{"model":"mdl_xxx","messages":[{"role":"user","content":"你好"}]}'
```

接口清单、错误码、流式语义、CORS、请求 id 见 [docs/08-平台接入指南.md](docs/08-平台接入指南.md)，
机器可读的描述在服务运行时的 `GET /v1/openapi.json`。

## Runtime 提供的能力

| 能力 | 说明 |
|---|---|
| 模型接入 | DeepSeek / OpenAI 兼容 / Anthropic Messages / OpenAI Responses / 本机 Ollama；API Key 加密落盘、只存哈希与提示，测试连接是真实上游请求 |
| Skill | 目录或 zip 上传、解析 `SKILL.md` 元数据、按版本保存、按账号隔离；聊天/接口调用时勾选即生效 |
| MCP Server | stdio 与 streamable-HTTP、5 种认证方式（Key 加密保管）、真实的 `tools/list` 发现、工具级授权（未授权的工具不会给到模型） |
| 会话与运行 | 会话创建/复用/关闭/恢复，运行（run）级状态、事件流、取消、历史消息，多轮上下文与 worker 复用 |
| 多用户 | 账号 + 服务端签发 token，每个用户独立空间（模型 / Skill / MCP / 凭据 / Key / 会话互相不可见） |
| 外部接入 | `rtk_...` API Key、OpenAI 兼容端点（含 SSE）、原生会话接口、`/v1/openapi.json`、`x-request-id`、可配置 CORS |
| 运维 | `/healthz`、用量统计、worker 列表、数据目录说明、一键导出备份 JSON |

## 数据落在哪

所有用户、模型、Skill 元数据、MCP 配置、API Key、会话与消息都在本机：
`PLATFORM_DATA_DIR`（默认 `runtime/data/platform`）下的 `runtime.db`（SQLite）与会话文件。
进程重启、机器重启后数据仍在；控制台「用户」页可以看到实际路径并一键导出备份 JSON。
备份不含 API Key 明文（只存哈希），换机器后重新填 Key 即可。

## 测试

```bash
node runtime/platform/tests/e2e.mjs   # 平台：34 项端到端（真实 SQLite / 真实 Harness 子进程 / mock 上游）
node runtime/tests/e2e.mjs            # 旧版 runtime：18 项
```

## 文档

- [docs/README.md](docs/README.md) 文档索引
- [docs/03-Runtime-API.md](docs/03-Runtime-API.md) 原生 HTTP/SSE API
- [docs/08-平台接入指南.md](docs/08-平台接入指南.md) 平台接入：API Key、OpenAI 兼容、错误码
- [docs/02-架构设计.md](docs/02-架构设计.md) 分层与关键决策
- [docs/07-部署文档.md](docs/07-部署文档.md) 构建、配置、部署、排障
