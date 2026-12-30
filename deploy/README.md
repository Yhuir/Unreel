# Unreel 商业网关部署

## 启动 API

进入 `deploy`，将 `.env.example` 复制到 `.env`，并将文件权限设为 `0600`。分别填入使用 `openssl rand -hex 32` 生成的独立密钥。将 `DATABASE_URL` 中的 `PASSWORD` 替换为 `POSTGRES_PASSWORD` 的值。已有数据库可先备份，再用同一连接串运行 `pnpm --filter @unreel/api migrate`。迁移会保留原账本记录。

```sh
docker compose up -d --build
curl --fail http://127.0.0.1:3000/health
```

API 以 Node 22 的非 root 用户运行，启动前按顺序应用 `0001`、`0002`。数据库端口只在容器网络内使用。API 默认只绑定宿主机回环地址。公网使用 HTTPS 反向代理，且应只在 API 确实位于可信入口代理之后时开启 `TRUST_PROXY=true`。该代理须覆盖 `X-Forwarded-For` 或把直连客户端 IP 追加为最后一项。邮箱限流为每分钟 10 次注册与登录尝试合计，启用可信代理时另按 IP 限为每分钟 100 次。对于模型上游，配置 Antigravity、Gemini 或 OpenAI 对应的服务端 API 密钥。

`UNREEL_JWT_SECRET`、`UNREEL_WEBHOOK_SECRET`、`UNREEL_ADMIN_SECRET` 和 `UNREEL_LEMONSQUEEZY_WEBHOOK_SECRET` 必须相互独立。每项至少 32 字节，首尾不得有空白。Admin 或 Lemon Squeezy Webhook 密钥留空时，对应入口返回 503。API Key 与支付密钥仅保存在服务端。

## Lemon Squeezy

Lemon Squeezy 官方已停止接受新注册，公告的关闭日期为 2027 年 3 月 31 日。[Lemon Squeezy 官方公告](https://docs.lemonsqueezy.com/)

1. 使用专用于 Unreel 的店铺。为 `lite`、`plus`、`pro`、`monthly`、`yearly` 分别填写 `UNREEL_LS_VARIANT_*` 和对应的 `UNREEL_LS_CHECKOUT_*`。Checkout 链接使用店铺的 `https://*.lemonsqueezy.com` 域名。一次性商品按 50、150、350 积分入账，月付与年付账单分别入账 150、2000 积分。请核对店铺的商品与变体对应关系。 [托管收银台](https://docs.lemonsqueezy.com/help/checkout/hosted-checkout)
2. 在店铺设置中把 `https://你的域名/v1/billing/webhooks/lemonsqueezy` 配置为 Webhook 目的地，填入 `UNREEL_LEMONSQUEEZY_WEBHOOK_SECRET`。订阅 `order_created`、`order_refunded`、`subscription_payment_success`、`subscription_payment_failed`、`subscription_updated`、`subscription_cancelled`、`subscription_expired`、`subscription_payment_refunded` 和 `dispute_created`。隔离的测试库可以将 `UNREEL_BILLING_TEST_MODE` 设为 `true`，生产库使用 `false`。 [Lemon Squeezy 事件类型](https://docs.lemonsqueezy.com/help/webhooks/event-types)
3. 配置店铺的 `UNREEL_LEMONSQUEEZY_API_KEY`，用于查询发票对应的订阅及客户门户。店铺的订阅入口统一使用认证后的 `POST /v1/billing/checkout` 生成链接，首次订阅的付款邮箱须与 Unreel 账户邮箱相同。对外可用 `GET /v1/billing/catalog` 检查哪些档位已配置。携带有效令牌的封禁用户仍可调用 `POST /v1/billing/portal`。令牌已过期时，他们可用店铺的 `/billing` 页面走 Lemon Squeezy 邮箱登录流程。 [签名客户门户](https://docs.lemonsqueezy.com/help/online-store/customer-portal)

首笔订阅的 `order_created` 会被忽略，积分由已付款发票入账。一次性订单与订阅发票各有独立的退款键，即使支付商在两个资源类型中复用了数字 ID。Lemon Squeezy 全额退款与拒付按原流水追回积分。部分退款留待运营核对，直到累计全额退款才自动追回。若提前收到退款并返回 `payment_not_found`，先确认付款入账再从支付商控制台重发。争议撤销后的积分恢复使用管理员调分接口，并填写争议编号。

## 国内支付桥接

国内支付服务确认到账后，向 `POST /v1/credits/webhook` 发送 UTF-8 JSON。使用 `UNREEL_WEBHOOK_SECRET` 对实际发送的原始字节计算 HMAC-SHA256，并以 64 字符十六进制写入 `X-Unreel-Signature`。旧的积分包结构及订单去重规则可继续使用。每笔订阅续费使用该期唯一的订单号，每笔退款使用对应的唯一退款号。

| 用途 | 请求字段 |
| --- | --- |
| 积分包 | `{ orderId, userId, pack }`，`pack` 为 `lite`、`plus`、`pro` |
| 订阅 | `{ orderId, userId, plan, renewsAt? }`，`plan` 为 `monthly`、`yearly`。可选续费时间使用带时区的 ISO 8601 时间 |
| 退款追回 | `{ orderId, userId, action: 'clawback', credits, note? }`，`credits` 为桥接服务已核对的正整数 |

退款追回最多扣到余额为 0。若仍有差额，账本记录 `shortfall:<积分>` 并禁用账号，已处理的回调仍返回 HTTP 200。

## Directus 只读后台

配置 `UNREEL_RO_PASSWORD`、`DIRECTUS_DB_ADMIN_PASSWORD`、`DIRECTUS_DB_PASSWORD`、`DIRECTUS_SECRET`、`DIRECTUS_ADMIN_EMAIL` 和 `DIRECTUS_ADMIN_PASSWORD`。各密码单独生成。此栈固定使用 Directus 11.17.4，许可证为 BSL 1.1，生产使用受版本的 Additional Use Grant 约束。 [Directus 11.17.4 许可证](https://github.com/directus/directus/blob/v11.17.4/license)

```sh
docker compose --profile admin up -d --build
```

在 `http://localhost:8055` 用初始化管理员账号登录。Directus Studio 从独立的 `directus-db` 发现 `users` 与 `credit_logs` 两个集合。元数据库通过 `postgres_fdw` 使用 `unreel_ro` 查询业务库实时数据。元数据库的两个空父表提供 Directus 识别集合所需的主键，业务行来自远端。数据库权限限制 Directus 对集合执行只读查询，`users` 的字段列表排除了 `password_hash`。可给日常运营人员创建仅拥有这两个集合 Read 权限的 Directus 策略。后台默认只绑定宿主机回环地址，远程运营可通过 SSH 隧道接入。

## 管理员补分、扣分和封禁

在授权的操作终端读取独立的管理员密钥。以下示例把 Authorization 从标准输入交给 curl，避免把密钥放进命令行参数。替换示例 UUID 与工单号。一次金额变更使用一个稳定的幂等键，同键重试返回当前余额。变更金额、对象或原因时使用新的工单键。余额不足返回 409，`note` 存入账本。

```sh
read -r -s UNREEL_ADMIN_SECRET
printf 'Authorization: Bearer %s\n' "$UNREEL_ADMIN_SECRET" |
  curl --fail-with-body --header @- \
    --header 'Content-Type: application/json' \
    --data '{"userId":"00000000-0000-4000-8000-000000000001","delta":50,"idempotencyKey":"ticket-123","note":"补发已核验的积分"}' \
    http://127.0.0.1:3000/v1/admin/credits/adjust
unset UNREEL_ADMIN_SECRET
```

扣分使用负数 `delta`。封禁或解封使用同样的认证头，将 `{"status":"disabled","note":"工单 124"}` 或 `{"status":"active"}` 发往 `POST /v1/admin/users/<用户 UUID>/status`。每次成功变更均写入 API 审计日志，日志附带提交的原因。
