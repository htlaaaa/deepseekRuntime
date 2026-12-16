/**
 * Machine-readable description of the endpoints external users integrate with.
 * Served publicly at `GET /v1/openapi.json` so SDK generators and API clients
 * can discover the surface without reading the source.
 */

const errorSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        code: { type: 'string', example: 'MODEL_NOT_FOUND' },
        message: { type: 'string' },
        request_id: { type: 'string', example: 'req_9f2c...' },
        details: { type: 'object', additionalProperties: true },
      },
      required: ['code', 'message'],
    },
  },
}

const jsonResponse = (description, schema) => ({
  description,
  content: { 'application/json': { schema } },
})

export function openapiDocument(config = {}) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Agent Runtime Platform API',
      version: config.version || '0.1.0',
      description: [
        '通用 Agent Runtime 的接入面：用 long-lived API Key 调用 OpenAI 兼容的 /v1/chat/completions，',
        '或者直接使用 /v1/sessions + /v1/runs 的运行时原生接口（SSE 事件流）。',
        '所有错误统一返回 { error: { code, message, request_id } }，响应头带 x-request-id。',
      ].join(''),
    },
    servers: [{ url: '/' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: '控制台「API 接入」页生成的 rtk_... Key，或用户登录 token',
        },
      },
      schemas: {
        Error: errorSchema,
        ChatMessage: {
          type: 'object',
          required: ['role'],
          properties: {
            role: { type: 'string', enum: ['system', 'user', 'assistant', 'tool'] },
            content: {
              oneOf: [
                { type: 'string' },
                { type: 'array', items: { type: 'object', additionalProperties: true } },
              ],
            },
          },
        },
        ChatCompletionRequest: {
          type: 'object',
          required: ['model', 'messages'],
          properties: {
            model: { type: 'string', description: '模型 id 或模型名（控制台「模型」页可见）' },
            messages: { type: 'array', items: { $ref: '#/components/schemas/ChatMessage' } },
            stream: { type: 'boolean', default: false, description: 'true 时返回 OpenAI 风格 SSE（data: {...} + data: [DONE]）' },
          },
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/healthz': {
        get: {
          summary: '健康检查（无需鉴权）',
          security: [],
          responses: { 200: jsonResponse('服务与引擎状态', { type: 'object', additionalProperties: true }) },
        },
      },
      '/v1/chat/completions': {
        post: {
          summary: 'OpenAI 兼容对话补全',
          description: '把请求映射成 runtime 的 session/run；同一段对话会复用会话，直接使用已配置的模型、Skill 与 MCP。',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatCompletionRequest' } } },
          },
          responses: {
            200: {
              description: '补全结果；stream=true 时为 text/event-stream',
              content: {
                'application/json': { schema: { type: 'object', additionalProperties: true } },
                'text/event-stream': { schema: { type: 'string' } },
              },
            },
            400: jsonResponse('请求参数不合法', errorSchema),
            401: jsonResponse('API Key 无效或已撤销', errorSchema),
            404: jsonResponse('模型未接入当前账号', errorSchema),
            502: jsonResponse('运行时/上游模型失败', errorSchema),
          },
        },
      },
      '/v1/api-keys': {
        get: {
          summary: '列出当前账号的 API Key（只回显前缀）',
          responses: { 200: jsonResponse('Key 列表', { type: 'object', properties: { items: { type: 'array', items: { type: 'object' } } } }) },
        },
        post: {
          summary: '生成 API Key',
          requestBody: {
            content: {
              'application/json': {
                schema: { type: 'object', properties: { name: { type: 'string', example: '本地脚本' } } },
              },
            },
          },
          responses: { 201: jsonResponse('明文 Key 只在这里返回一次', { type: 'object', additionalProperties: true }) },
        },
      },
      '/v1/api-keys/{id}': {
        delete: {
          summary: '撤销 API Key',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: jsonResponse('已撤销', { type: 'object', additionalProperties: true }) },
        },
      },
      '/v1/models': {
        get: {
          summary: '列出当前账号的模型（id 可直接作为 chat.completions 的 model）',
          responses: { 200: jsonResponse('模型列表', { type: 'object', additionalProperties: true }) },
        },
      },
      '/v1/sessions': {
        get: { summary: '列出会话', responses: { 200: jsonResponse('会话列表', { type: 'object', additionalProperties: true }) } },
        post: {
          summary: '新建会话（原生接口）',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    model_ref: { type: 'string' },
                    skill_refs: { type: 'array', items: { type: 'string' } },
                    mcp_refs: { type: 'array', items: { type: 'string' } },
                    title: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { 201: jsonResponse('会话', { type: 'object', additionalProperties: true }) },
        },
      },
      '/v1/sessions/{id}/messages': {
        post: {
          summary: '发送消息（JSON 或 SSE 事件流）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    input: { type: 'string' },
                    stream: { type: 'boolean', default: true },
                  },
                  required: ['input'],
                },
              },
            },
          },
          responses: {
            200: {
              description: 'stream=true 时是 text/event-stream（runtime 统一事件）',
              content: {
                'application/json': { schema: { type: 'object', additionalProperties: true } },
                'text/event-stream': { schema: { type: 'string' } },
              },
            },
          },
        },
        get: {
          summary: '读取会话历史消息',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: jsonResponse('历史消息', { type: 'object', additionalProperties: true }) },
        },
      },
      '/v1/runs/{id}': {
        get: {
          summary: '查询单次运行结果',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: jsonResponse('运行记录', { type: 'object', additionalProperties: true }) },
        },
      },
      '/v1/runs/{id}/events': {
        get: {
          summary: '查询运行事件（支持 after_seq 增量拉取）',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'after_seq', in: 'query', schema: { type: 'integer', default: 0 } },
          ],
          responses: { 200: jsonResponse('事件列表', { type: 'object', additionalProperties: true }) },
        },
      },
    },
  }
}
