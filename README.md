# workers-agent-router

一个用 Cloudflare Workers 实现的轻量 LLM API 路由。它在 `config.yaml` 中定义提供商和模型，对外提供 OpenAI 兼容的 `POST /v1/chat/completions`，并按 `提供商/模型` 找到对应的上游。

## 功能

- 用 `config.yaml` 自定义提供商、API 基址、模型别名、上游模型名和额外请求头。
- 支持普通 JSON 响应和 SSE 流式响应；流式响应直接透传上游的 `ReadableStream`，不在 Worker 内缓冲。
- API Key 通过 Worker 环境变量读取，不写进配置文件。客户端请求里的 `Authorization` 不会转发给上游。
- 只改写请求体里的 `model` 字段，其余字段（如 `messages`、`temperature`、`tools`、`stream`）原样发给上游。
- 可选的 `ROUTER_API_KEY` 用来保护这个路由入口。
- 只有 `yaml` 一个运行时依赖，没有引入 Web 框架。

> 这是一个转发层，不是协议转换层：上游需要兼容 OpenAI Chat Completions，并使用 `Authorization: Bearer <key>` 鉴权。也不会把 Anthropic Messages 等其他协议转换成 Chat Completions。

## 快速开始

```bash
pnpm install
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars，填入 DEEPSEEK_API_KEY 等密钥
pnpm dev
```

非流式请求：

```bash
curl http://localhost:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek/deepseek-chat",
    "messages": [{"role": "user", "content": "用一句话介绍 Cloudflare Workers"}]
  }'
```

流式请求：

```bash
curl -N http://localhost:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek/deepseek-chat",
    "stream": true,
    "messages": [{"role": "user", "content": "数到十"}]
  }'
```

如果把 `.dev.vars` 里的 `ROUTER_API_KEY` 取消注释并设置了值，请求还需要额外带上请求头 `Authorization: Bearer $ROUTER_API_KEY`。

使用 OpenAI SDK 时，把 `base_url` 设为 `http://localhost:8787/v1`，`api_key` 填任意非空字符串即可；如果启用了 `ROUTER_API_KEY`，就填该值。客户端传入的 `Authorization` 只用于可选的入口校验，上游密钥始终来自 Worker 环境变量。

## 配置 `config.yaml`

仓库里的 [config.yaml](./config.yaml) 已经包含 DeepSeek、OpenRouter 和 OpenAI 的示例。核心结构如下：

```yaml
providers:
  my-provider:
    baseUrl: https://api.example.com/v1
    apiKeyEnv: MY_PROVIDER_API_KEY
    headers:
      X-App: my-app
    models:
      fast:
        upstream: real-model-name
      chat:
```

客户端请求 `"model": "my-provider/fast"` 时，Worker 会：

1. 向 `https://api.example.com/v1/chat/completions` 发送 `POST` 请求。
2. 把请求体里的 `model` 从 `my-provider/fast` 改写为 `real-model-name`。
3. 从环境变量 `MY_PROVIDER_API_KEY` 读取密钥，并设置 `Authorization: Bearer <密钥>`。

### 字段说明

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `providers.<name>.baseUrl` | 是 | 上游 API 基址。Worker 会在末尾拼接 `/chat/completions`，所以这里不要再包含 `/chat/completions`。需要版本路径时自行加上，例如 `/v1`。只允许 `http://` 或 `https://`，不能带查询串、`#` 或 URL 用户名密码。 |
| `providers.<name>.apiKeyEnv` | 否 | 保存 API Key 的环境变量名。配置后读取该变量并注入 `Authorization: Bearer <值>`；如果变量不存在，请求返回 `500 provider_not_configured`。不配置时不会自动注入 `Authorization`（但 `headers` 中显式写的内容会保留）。 |
| `providers.<name>.headers` | 否 | 每次请求上游时附加的固定请求头，值必须是字符串。**不要把密钥放在这里**，应使用 `apiKeyEnv`。`Content-Type`、`Accept` 和由 `apiKeyEnv` 生成的 `Authorization` 会覆盖同名配置。 |
| `providers.<name>.models` | 是 | 对外模型名到上游模型的映射，至少一个。 |
| `providers.<name>.models.<model>` | - | 留空（如 `chat:`）表示上游模型名与对外模型名相同；也可以写字符串简写 `chat: real-model`，或写 `{ upstream: real-model }`。模型名可以包含 `/`。 |

对外模型名使用 `提供商/模型` 格式，Worker 按**第一个** `/` 分割。提供商名本身不能包含 `/`，也不能有首尾空白。配置里出现未知字段会直接报配置错误，避免拼写错误被静默忽略。

配置在 Worker 启动后的第一次请求时解析并缓存，之后不会从磁盘或 KV 动态读取。修改 `config.yaml` 后需要重启 `pnpm dev`，正式环境则需要重新部署才会生效。

### 环境变量

本地开发把密钥放在项目根目录的 `.dev.vars`（可参考 [.dev.vars.example](./.dev.vars.example)）。这个文件已被 `.gitignore` 忽略。正式环境应使用 Cloudflare secrets，保证真实密钥不进入 `wrangler.jsonc` 的 `vars`：

```bash
pnpm wrangler secret put DEEPSEEK_API_KEY
pnpm wrangler secret put OPENROUTER_API_KEY
```

## 接口行为

只实现了 `POST /v1/chat/completions`。Worker 不检查 `messages` 内部每一项的格式，这些交给上游校验。

| 情况 | HTTP 状态 | `error.code` |
| --- | --- | --- |
| 未知路径 | 404 | `not_found` |
| 不是 POST | 405（带 `Allow: POST`） | `method_not_allowed` |
| 启用了 `ROUTER_API_KEY` 但缺失或错误 | 401 | `invalid_api_key` |
| 请求体不是合法 JSON | 400 | `invalid_json` |
| 缺少 `model` / `messages` 或类型不对 | 400 | `invalid_request` |
| `model` 不是 `provider/model` 格式 | 400 | `invalid_model_format` |
| 提供商或模型未配置 | 404 | `model_not_found` |
| 配置解析失败 | 500 | `configuration_error` |
| 提供商环境变量缺失 | 500 | `provider_not_configured` |
| 上游网络请求失败 | 502 | `upstream_unavailable` |
| 上游返回重定向 | 502 | `upstream_redirect` |

上游返回的 4xx/5xx（例如 401、429、500）会保持原状态码和响应体透传给客户端，方便排查。错误响应使用 OpenAI 风格的 `{ "error": { "message", "type", "param", "code" } }`。

上游响应只转发 `Content-Type`、`Retry-After`、`X-Request-Id`、`Request-Id`，并设置 `Cache-Control: no-store`；上游的 `Set-Cookie` 等头不会返回给客户端。

## 安全说明

- **没有设置 `ROUTER_API_KEY` 时，能访问这个 Worker 的人都可以消耗你配置的上游额度。** 对外提供前请至少设置这个变量，或在该 Worker 前面加 Cloudflare Access 等访问控制。
- 真实密钥放在 `.dev.vars` 或 Cloudflare secrets 中，不要提交 `.dev.vars`，也不要写进 `config.yaml`。
- 上游请求使用 `redirect: "manual"`，不会自动跟随重定向；出现 3xx 会转成 `502 upstream_redirect`，避免把 `Authorization` 发给重定向目标。
- 没有启用 CORS。它主要面向服务端客户端、CLI 或 Agent；如果要从浏览器直接调用，需要自行添加 `OPTIONS` 和 CORS 响应头。
- 未做限流、配额、用量统计和重试；这些不属于当前最小实现的范围。

## 开发与测试

```bash
pnpm test        # Vitest，模拟上游，不会发真实的外部请求
pnpm test:watch  # 监听模式
pnpm typecheck   # 检查 Worker 和测试代码的类型
pnpm dev         # 本地 Wrangler 开发服务器
```

主要文件：

- `src/config.ts`：YAML 解析与校验。
- `src/router.ts`：路由、鉴权、上游请求和响应透传。
- `src/index.ts`：读取 `config.yaml`、加载配置并导出 Worker。
- `config.yaml`：提供商与模型配置。
- `test/index.spec.ts`：配置、路由、流式转发和错误处理测试。

本项目没有执行部署。准备好之后（并设置好 secrets）可以用 `pnpm deploy` 发布。
