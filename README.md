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

## 本地开发与测试

需要 Node.js 20 或更高版本。

```bash
npm install
cp .dev.vars.example .dev.vars
```

在 `.dev.vars` 中填入本地测试配置。`TG_BOT_TOKEN` 必须填写 BotFather 发给你的真实 Bot Token；不需要的功能应删除对应的一行：

```dotenv
TG_BOT_TOKEN=123456:replace-with-your-real-token
TG_WEBHOOK_SECRET=replace-with-a-webhook-secret
INVITE_CODE=replace-with-an-invite-code
```

`.dev.vars` 已被 `.gitignore` 忽略，只用于本地开发，不会随 Worker 部署。未配置 `TG_WEBHOOK_SECRET` 时，Worker 不校验 Webhook 请求头；未配置 `INVITE_CODE` 时，任何人都能在自己的会话里执行 `/start`。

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

测试使用内存 KV、内存限流器和模拟的 Telegram API，不会访问真实网络。覆盖绑定、邀请码、重置、纯文本与 JSON 推送、Bearer 鉴权、无效 Token、每 Token 每分钟 30 次限流、超长消息分段与截断、格式解析失败降级、Webhook Secret 和健康检查。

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

```bash
npx wrangler kv namespace create TG_KV
```

命令会输出一个 namespace `id`。把 [wrangler.toml](./wrangler.toml) 中的 `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` 替换成该值，同时保留 `binding = "TG_KV"`：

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

Cloudflare 的 Rate Limiting binding 不需要提前创建外部资源，[wrangler.toml](./wrangler.toml) 已包含：

```toml
[[ratelimits]]
name = "RATE_LIMITER"
namespace_id = "1001"
simple = { limit = 30, period = 60 }
```

`limit` 是每个 key（这里使用推送 Token）在每个周期内允许的请求数，`period` 只支持 10 或 60 秒。默认值是每 Token 每分钟 30 次。`namespace_id` 必须是账号内唯一正整数；如果其他 Worker 已使用 `1001`，请为这个 binding 换一个未使用的值。

### 4. 设置 Secrets

不要把 Bot Token、Webhook Secret 或邀请码写进 `wrangler.toml`。使用 Wrangler 的交互式输入写入 Cloudflare Secrets：

```bash
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_WEBHOOK_SECRET
npx wrangler secret put INVITE_CODE
```

后两项是可选的。建议使用随机值；可以用下面的命令生成：

```bash
openssl rand -hex 24   # 可用于 TG_WEBHOOK_SECRET
openssl rand -hex 16   # 可用于 INVITE_CODE
```

Telegram 要求 `secret_token` 只能包含 `A-Z`、`a-z`、`0-9`、`_` 和 `-`，十六进制值符合要求。不需要邀请制时不要设置 `INVITE_CODE`；不需要 Secret 头校验时不要设置 `TG_WEBHOOK_SECRET`，但不建议在公网部署中关闭该校验。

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

如果部署时没有配置 `TG_WEBHOOK_SECRET`，删除命令中的 `secret_token` 参数。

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
- `/reset`：生成新 Token，删除旧 Token，并回复新地址。
- `/token`：查看当前 Token 和推送 URL。
- `/help`：查看纯文本、JSON 和管道的 `curl` 示例。

私聊、普通群组和超级群组都受支持。命令可以带 `@BotUsername` 后缀，例如 `/token@my_push_bot`。不是上述四个命令的消息、频道消息和缺失文本的 Update 会直接返回 `200 OK` 并被忽略。

一个会话同一时间只保留一个有效 Token。群聊中的 Token 对群成员可见；如需一对一隔离，请使用私聊。

## Agent 与 Shell 脚本调用

从 `/token` 或 `/start` 的回复中取得完整推送 URL。它本身已经包含 Token：

```bash
export TG_PUSH_URL='https://tgpush.<你的子域>.workers.dev/send/<TOKEN>'
export TG_PUSH_TOKEN='<TOKEN>'
```

推送 URL 和 Token 都是能力凭证，应按 Secret 管理，不要提交到代码仓库或写进公共日志。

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
- `429`：当前 Token 已达到每分钟 30 次限额；响应头包含 `Retry-After: 60`
- `405`：路由不支持该 HTTP 方法
- `415`：POST 使用了 `text/plain`、`application/json` 之外的内容类型
- `500`：`/send` 被调用时 Worker 没有配置 `TG_BOT_TOKEN`；Webhook 命令仍会返回 `200` 避免 Telegram 重复投递，并把回复失败写入 Worker 日志
- `502`：Telegram Bot API 拒绝了消息，响应包含失败的 `chunk` 和已发送的 `chunks_sent`

限流按通过鉴权的 Token 独立计数，无效 Token 的 `401` 请求不会消耗任何额度。额度在读取消息正文之前扣除，因此携带有效 Token 的空消息、错误参数或随后 Telegram 拒绝的请求也会计入每分钟 30 次。`/webhook` 命令不占用推送额度。

Cloudflare Rate Limiting API 是最终一致的反滥用限流器，计数在运行实例间异步同步；极端并发突发或跨地域访问时，短暂超过 30 次属于平台的设计边界。

Telegram 单条消息上限是 4096 字符。Worker 按 Unicode 码点把标题、分隔空行和正文合在一起，以每条最多 4000 字符连续发送，最多发送 3 条。总长度超过 12000 字符时，保留能容纳截断提示的前缀，并在第三条末尾追加 `…（内容过长，已截断）`；成功响应中的 `truncated` 为 `true`。

每条消息按顺序发送。只要其中一条出现非格式类的 Telegram 错误，Worker 会停止后续发送并报告已经成功发送的条数，避免默默丢失消息。

## 项目结构

```text
src/
├── index.ts              # 路由与 Worker 入口
├── handlers/
│   ├── webhook.ts        # Telegram 命令处理
│   └── send.ts           # 参数解析、鉴权、发送与降级
├── kv.ts                 # Token 生成与 KV 双向映射
├── rate-limit.ts         # 每 Token 限流封装与默认参数
├── telegram.ts           # Telegram Bot API 客户端
├── messages.ts           # 标题格式化、分段与截断
├── http.ts               # JSON 响应辅助函数
└── types.ts              # Env 与消息类型
test/
├── helpers.ts            # 内存 KV、内存限流器与 Telegram mock
├── webhook.test.ts
└── send.test.ts
```

Cloudflare KV 是最终一致存储，跨地域写入和删除可能短暂延迟生效。`/reset` 会从 KV 删除旧 Token；部署在多个地域时，请按 Token 凭证的生命周期理解这一传播延迟。
