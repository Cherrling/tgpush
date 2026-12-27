# TG Push

一个运行在 Cloudflare Workers 上的多用户 Telegram 推送服务。每个私聊或群聊通过 Bot 命令获得独立的随机 Token，外部 Agent、CI 或 Shell 脚本只需调用自己的推送 URL，就能向对应会话发送通知。

项目只使用 TypeScript、Cloudflare Workers 标准 API（Cloudflare KV 与原生 Rate Limiting binding）；运行时没有第三方依赖。

## 功能与路由

| 路由 | 方法 | 用途 |
| --- | --- | --- |
| `/webhook` | `POST` | 接收 Telegram Update，处理 `/start`、`/reset`、`/token`、`/help` |
| `/send/:token` | `POST`、`GET` | 使用路径 Token 推送消息 |
| `/send` | `POST`、`GET` | 使用 `Authorization: Bearer <token>` 推送消息 |
| `/health` | `GET` | 健康检查 |

KV 中维护两组映射：

- `token:<token>` → `chat_id`
- `chat:<chat_id>` → `<token>`

Token 使用 Web Crypto 生成，是 16 字节随机数的 32 位小写十六进制字符串。

通过鉴权的 `/send` 请求会按 Token 分别限流：默认每个 Token 每 60 秒最多调用 30 次。第 31 次请求返回 HTTP `429`、`Retry-After: 60` 和 `retry_after` 字段，不会继续调用 Telegram。

所有 `/send` 请求在查 KV 前还受每 IP 限流：默认每个 IP 每 60 秒最多 120 次，超过返回 HTTP `429`。这层前置限制用于减少随机无效 Token 请求对 KV 读取额度的消耗。`/webhook` 命令按用户（缺失时按会话）独立限制为每 60 秒 30 条，超限返回 `200` 并忽略，不调用 Telegram。

## 本地开发与测试

需要 Node.js 20 或更高版本。

```bash
npm install
cp .dev.vars.example .dev.vars
cp wrangler.toml.example wrangler.toml
```

在 `.dev.vars` 中填入本地测试配置。`TG_BOT_TOKEN` 必须填写 BotFather 发给你的真实 Bot Token；不需要的可选功能应删除对应的一行（`TG_BOT_TOKEN` 与 `TG_WEBHOOK_SECRET` 必须保留）：

```dotenv
TG_BOT_TOKEN=123456:replace-with-your-real-token
TG_WEBHOOK_SECRET=replace-with-a-webhook-secret
INVITE_CODE=replace-with-an-invite-code
# 可选：用于 /command@BotUsername 命令后缀校验
# TG_BOT_USERNAME=my_push_bot
```

`.dev.vars` 和 `wrangler.toml` 已被 `.gitignore` 忽略，只用于本地开发和部署，不会随仓库提交。`TG_BOT_TOKEN` 和 `TG_WEBHOOK_SECRET` 必须配置；未配置 `TG_WEBHOOK_SECRET` 时 `/webhook` 返回 `500` 并拒绝处理。未配置 `INVITE_CODE` 时，任何人都能在自己的会话里执行 `/start`；要启用 `/command@BotUsername` 写法，需要配置 `TG_BOT_USERNAME`，未配置时会忽略带后缀的命令。

启动本地 Worker：

```bash
npm run dev
```

Wrangler 默认监听 `http://localhost:8787`，可以用以下命令检查：

```bash
curl -i http://localhost:8787/health
```

本地模拟 Telegram Webhook 命令：

```bash
curl -X POST http://localhost:8787/webhook \
  -H 'Content-Type: application/json' \
  -H 'X-Telegram-Bot-Api-Secret-Token: replace-with-a-webhook-secret' \
  --data '{"update_id":1,"message":{"message_id":1,"chat":{"id":123456789,"type":"private"},"text":"/start replace-with-an-invite-code"}}'
```

该请求会通过真实 Telegram Bot API 给 `chat_id` 回复推送地址，所以本地测试前需要先给 Bot 发送一条消息，并把真实的私聊 `chat_id` 填进请求。

运行测试和类型检查：

```bash
npm test
npm run typecheck
```

测试使用内存 KV、内存限流器和模拟的 Telegram API，不会访问真实网络。覆盖绑定、邀请码与 `/reset` 授权边界、Webhook 必填 Secret、Webhook 命令限流、`/help` 不泄露 Token、`@BotUsername` 校验、请求体 128 KiB 上限、每 IP 前置限流、纯文本与 JSON 推送、Bearer 鉴权、无效 Token、每 Token 每分钟 30 次限流、超长消息分段与截断、格式解析失败降级和健康检查。

监听模式：

```bash
npm run test:watch
```

## 创建资源并部署

### 1. 登录 Cloudflare

```bash
npx wrangler login
npx wrangler whoami
```

### 2. 创建 KV Namespace

先从模板生成本地配置（真实资源 ID 不提交到仓库）：

```bash
cp wrangler.toml.example wrangler.toml
```

```bash
npx wrangler kv namespace create TG_KV
```

命令会输出一个 namespace `id`。把本地 `wrangler.toml` 中的 `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` 替换成该值，同时保留 `binding = "TG_KV"`：

```toml
[[kv_namespaces]]
binding = "TG_KV"
id = "实际的 namespace id"
```

如果还要使用 `wrangler dev --remote`，可以再创建一个本地开发专用的预览 namespace，并把输出 ID 填到 `preview_id`：

```bash
npx wrangler kv namespace create TG_KV --preview
```

```toml
preview_id = "实际的 preview namespace id"
```

### 3. 配置 Rate Limiting binding

Cloudflare 的 Rate Limiting binding 不需要提前创建外部资源，[wrangler.toml.example](./wrangler.toml.example) 已包含：

```toml
[[ratelimits]]
name = "RATE_LIMITER"
namespace_id = "1001"
simple = { limit = 30, period = 60 }

[[ratelimits]]
name = "REQUEST_RATE_LIMITER"
namespace_id = "1002"
simple = { limit = 120, period = 60 }
```

`limit` 是每个 key 在每个周期内允许的请求数，`period` 只支持 10 或 60 秒。`RATE_LIMITER` 默认每 60 秒允许 30 次，用于推送 Token 和 Webhook 命令（按用户/会话）；`REQUEST_RATE_LIMITER` 默认每 60 秒允许 120 次，用于 `/send` 查 KV 前的每 IP 前置限流。两个 `namespace_id` 必须是账号内唯一正整数；如果其他 Worker 已使用 `1001` 或 `1002`，请为对应 binding 换未使用的值。部署前确认当前 Cloudflare 套餐支持 Rate Limiting binding；不支持时需要改用其他限流方案。

### 4. 设置 Secrets

不要把 Bot Token、Webhook Secret 或邀请码写进 `wrangler.toml`。使用 Wrangler 的交互式输入写入 Cloudflare Secrets：

```bash
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_WEBHOOK_SECRET
# 仅在启用邀请制时设置：
npx wrangler secret put INVITE_CODE
```

`TG_BOT_TOKEN` 和 `TG_WEBHOOK_SECRET` 是必填项；`INVITE_CODE` 可选。建议使用随机值；可以用下面的命令生成：

```bash
openssl rand -hex 24   # 可用于 TG_WEBHOOK_SECRET
openssl rand -hex 16   # 可用于 INVITE_CODE
```

Telegram 要求 `secret_token` 只能包含 `A-Z`、`a-z`、`0-9`、`_` 和 `-`，十六进制值符合要求。`TG_WEBHOOK_SECRET` 必须配置；未配置时 `/webhook` 会返回 `500`。不需要邀请制时不要设置 `INVITE_CODE`。如需使用 `/command@BotUsername` 后缀，在 `wrangler.toml` 的 `[vars]` 中设置 `TG_BOT_USERNAME = "你的 Bot 用户名"`；未配置时会忽略所有带后缀的命令，避免把发给其他 Bot 的命令当成自己的命令处理。

### 5. 检查并部署

```bash
npm run typecheck
npm test
npm run deploy
```

`npm run deploy` 等价于 `wrangler deploy`。部署输出会给出 Worker 地址，例如 `https://tgpush.<你的子域>.workers.dev`。之后的示例用 `TG_WORKER_URL` 表示该地址。

## 注册 Telegram Webhook

先设置仅用于当前 shell 会话的变量，避免把真实 Token 写入文档或代码：

```bash
export TG_BOT_TOKEN='BotFather 提供的 token'
export TG_WORKER_URL='https://tgpush.<你的子域>.workers.dev'
export TG_WEBHOOK_SECRET='与 Worker Secret 相同的值'
```

注册 Webhook：

```bash
curl -fsS -X POST "https://api.telegram.org/bot${TG_BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=${TG_WORKER_URL}/webhook" \
  --data-urlencode "secret_token=${TG_WEBHOOK_SECRET}" \
  --data-urlencode 'allowed_updates=["message"]'
```

`TG_WEBHOOK_SECRET` 必须已在 Worker 中配置，且必须与这里的 `secret_token` 完全一致；未匹配的 Webhook 请求会返回 `401`。

检查 Telegram 侧收到的 Webhook 状态：

```bash
curl -fsS "https://api.telegram.org/bot${TG_BOT_TOKEN}/getWebhookInfo"
```

可选地在 Telegram 客户端显示命令菜单：

```bash
curl -fsS -X POST "https://api.telegram.org/bot${TG_BOT_TOKEN}/setMyCommands" \
  --data-urlencode 'commands=[{"command":"start","description":"绑定推送 Token"},{"command":"reset","description":"轮换推送 Token"},{"command":"token","description":"查看推送地址"},{"command":"help","description":"查看 curl 示例"}]'
```

## 在 Telegram 中绑定

在 Bot 私聊中发送 `/start`。配置了 `INVITE_CODE` 时发送 `/start <邀请码>`。Bot 会回复当前 Token 和完整推送 URL。

- `/start`：首次使用时创建 Token；同一会话再次调用会返回已有 Token。
- `/reset`：为已绑定会话生成新 Token 并撤销旧 Token，回复新地址；未绑定会话不会通过 `/reset` 创建绑定，需要先执行 `/start`。
- `/token`：查看当前 Token 和推送 URL。
- `/help`：查看纯文本、JSON 和管道的 `curl` 示例，使用 `<TOKEN>` 占位符，不显示真实 Token。

私聊、普通群组和超级群组都受支持。命令可以带 `@BotUsername` 后缀，例如 `/token@my_push_bot`，但需要配置 `TG_BOT_USERNAME`；后缀不匹配或未配置 `TG_BOT_USERNAME` 时会被忽略。不是上述四个命令的消息、频道消息和缺失文本的 Update 会直接返回 `200 OK` 并被忽略。命令超限时返回 `200 OK` 和 `{ok: true, throttled: true}`，不调用 Telegram。

一个会话同一时间只保留一个有效 Token。群聊中的 Token 对群成员可见，任何成员都能执行 `/token` 或 `/reset`；如需一对一隔离，请使用私聊。

## Agent 与 Shell 脚本调用

从 `/token` 或 `/start` 的回复中取得完整推送 URL。它本身已经包含 Token：

```bash
export TG_PUSH_URL='https://tgpush.<你的子域>.workers.dev/send/<TOKEN>'
export TG_PUSH_TOKEN='<TOKEN>'
```

推送 URL 和 Token 都是能力凭证，应按 Secret 管理，不要提交到代码仓库或写进公共日志。

URL 路径中的 Token 和 GET 查询参数里的消息正文可能进入代理、浏览器历史、访问日志或 Cloudflare Logs/Logpush；脚本应优先使用 `POST /send` + Bearer Token + 请求体，不要把 Token 写进日志或命令历史。如果启用 Cloudflare Workers Logs、Logpush 或全链路 tracing，也应确认不会记录 `/send/<token>` 以及包含 Bot Token 的 Telegram API 请求 URL。

### 纯文本

使用 `Content-Type: text/plain`，`--data-binary` 会原样保留换行和空白：

```bash
curl -fsS -X POST "$TG_PUSH_URL" \
  -H 'Content-Type: text/plain' \
  --data-binary '部署已经完成'
```

请求没有 `Content-Type` 时，整个请求体同样会作为纯文本发送。也可以带标题：

```bash
curl -fsS -X POST "$TG_PUSH_URL" \
  -H 'Content-Type: text/plain' \
  --data-binary '第一行
第二行'
```

### JSON 与标题

JSON 字段定义：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `text` | `string` | 必填，消息正文 |
| `title` | `string` | 可选，自动以粗体显示在正文顶部 |
| `parse_mode` | `MarkdownV2`、`Markdown` 或 `HTML` | 可选，控制 `text` 的 Telegram 格式 |
| `disable_notification` | `boolean` | 可选，静默发送 |

```bash
curl -fsS -X POST "$TG_PUSH_URL" \
  -H 'Content-Type: application/json' \
  --data-binary '{"title":"Agent 任务完成","text":"构建与测试均已通过","disable_notification":false}'
```

未指定 `parse_mode` 但传了 `title` 时，Worker 会在内部使用 HTML 加粗标题，并转义正文，使正文按字面显示。指定 `parse_mode` 后，正文必须遵循 Telegram 对应的格式规则：

```bash
curl -fsS -X POST "$TG_PUSH_URL" \
  -H 'Content-Type: application/json' \
  --data-binary '{"title":"告警","text":"<pre>exit code: 1</pre>","parse_mode":"HTML"}'
```

如果 Telegram 因未转义字符返回 `400`，Worker 会去掉 `parse_mode`，使用不含格式标记的原始文本自动重试一次。成功响应中的 `format_fallbacks` 会记录走了多少次降级。

### stdin 管道发送日志

```bash
tail -n 200 /var/log/my-agent.log | curl -fsS -X POST "$TG_PUSH_URL" \
  -H 'Content-Type: text/plain' \
  --data-binary @-
```

也可以在一条命令中保存 stdout 和 stderr：

```bash
./run-agent.sh 2>&1 | curl -fsS -X POST "$TG_PUSH_URL" \
  -H 'Content-Type: text/plain' \
  --data-binary @-
```

`curl` 会对 `-d`/`--data` 做表单处理；需要保留换行及原始内容时，应使用 `--data-binary @-`，并显式指定 `text/plain`。

### GET 查询参数

`GET` 仅适合简单调试：它会产生发送副作用，并把 Token 和消息正文放在 URL 中。

```bash
curl -fsS --get "$TG_PUSH_URL" \
  --data-urlencode 'title=同步完成' \
  --data-urlencode 'text=共处理 128 条记录'
```

`GET` 也接受 `parse_mode` 和 `disable_notification=true|false`。`--data-urlencode` 会正确编码中文、空格和特殊字符。

### Bearer Token

长篇内容放入管道时，可以不把 Token 暴露在 URL 路径中：

```bash
export TG_BASE_URL='https://tgpush.<你的子域>.workers.dev'

cat application.log | curl -fsS -X POST "$TG_BASE_URL/send" \
  -H "Authorization: Bearer $TG_PUSH_TOKEN" \
  -H 'Content-Type: text/plain' \
  --data-binary @-
```

同时提供路径 Token 和 Bearer Token 时使用路径 Token。Token 不存在或缺失时返回 `401 Unauthorized`。

## 响应、分段和限制

成功响应示例：

```json
{
  "ok": true,
  "chunks": 1,
  "truncated": false,
  "format_fallbacks": 0
}
```

错误响应包含 `ok: false` 和可读的 `error`：

- `400`：JSON/查询参数非法，或消息正文为空
- `401`：推送 Token 缺失或不存在
- `405`：路由不支持该 HTTP 方法
- `413`：`/send` 或 `/webhook` 的请求体超过 128 KiB
- `415`：POST 使用了 `text/plain`、`application/json` 之外的内容类型
- `429`：当前 Token 达到每 60 秒 30 次限额，或当前 IP 的 `/send` 前置请求达到每 60 秒 120 次限额；响应头包含 `Retry-After: 60`
- `500`：`/send` 被调用时 Worker 没有配置 `TG_BOT_TOKEN`，或 `/webhook` 被调用时没有配置 `TG_WEBHOOK_SECRET`；Webhook 命令的 Telegram 回复失败仍会返回 `200` 避免重复投递，并把回复失败写入 Worker 日志
- `502`：Telegram Bot API 拒绝了消息，响应包含失败的 `chunk` 和已发送的 `chunks_sent`

所有 `/send` 请求在鉴权前先按 `CF-Connecting-IP`（缺失时使用 `unknown`）计入每 IP 每分钟 120 次的前置限额；通过后，有效 Token 再按 Token 独立计入每 60 秒 30 次限额。无效 Token 的 `401` 不消耗 Token 额度，但会计入 IP 前置限额。推送额度在读取消息正文之前扣除，因此携带有效 Token 的空消息、错误参数、超大正文或随后 Telegram 拒绝的请求也会计入限额。`/webhook` 命令不占用推送 Token 额度，但按用户（缺失时按会话）独立使用 `RATE_LIMITER` 的每 60 秒 30 次额度。

Cloudflare Rate Limiting API 是最终一致的反滥用限流器，计数默认按 Cloudflare 位置异步同步；极端并发突发或跨地域访问时，短暂超过限额属于平台的设计边界。Worker 内限流本身无法阻止大量无效请求消耗 Worker 请求调用次数，公开部署还应结合 Cloudflare 套餐配额与自定义域名上的 WAF Rate Limiting 规则。

`/send` 与 `/webhook` 的请求体上限均为 128 KiB（128 × 1024 字节），超限返回 `413`；`/send` 会在截断到 12000 字符之前拒绝过大请求体。

Telegram 单条消息上限是 4096 字符。Worker 按 Unicode 码点把标题、分隔空行和正文合在一起，以每条最多 4000 字符连续发送，最多发送 3 条。总长度超过 12000 字符时，保留能容纳截断提示的前缀，并在第三条末尾追加 `…（内容过长，已截断）`；成功响应中的 `truncated` 为 `true`。

每条消息按顺序发送。只要其中一条出现非格式类的 Telegram 错误，Worker 会停止后续发送并报告已经成功发送的条数，避免默默丢失消息。

## 项目结构

```text
src/
├── index.ts              # 路由与 Worker 入口
├── handlers/
│   ├── webhook.ts        # Telegram 命令处理
│   └── send.ts           # 参数解析、鉴权、发送与降级
├── body.ts               # 带字节上限的请求体读取
├── kv.ts                 # Token 生成与 KV 双向映射
├── rate-limit.ts         # Token、IP 与 Webhook 命令限流封装
├── telegram.ts           # Telegram Bot API 客户端
├── messages.ts           # 标题格式化、分段与截断
├── http.ts               # JSON 响应辅助函数
└── types.ts              # Env 与消息类型
test/
├── helpers.ts            # 内存 KV、内存限流器与 Telegram mock
├── webhook.test.ts
└── send.test.ts
```

Cloudflare KV 是最终一致存储，跨地域写入和删除可能短暂延迟生效。`/reset` 会先撤销旧 Token，再写入新 Token；如果中途写入失败，`/token` 或 `/start` 会修复不完整的映射。删除传播仍可能在多个地域延迟生效，旧 Token 不会在全球所有位置瞬时失效。需要严格瞬时撤销时，应使用 Durable Object 或强一致存储。
