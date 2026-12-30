# Unreel 云端网关

在仓库根目录执行 `pnpm install` 和 `pnpm build`。为独立 PostgreSQL 数据库设置 `DATABASE_URL`，启动或升级网关前执行增量迁移。命令可重复执行。

```sh
pnpm --filter @unreel/api migrate
pnpm --filter @unreel/api start
```

启动前为 `UNREEL_JWT_SECRET` 和 `UNREEL_WEBHOOK_SECRET` 分别配置独立随机密钥。每个密钥至少 32 字节，不能相同，也不能包含首尾空白。上游优先使用 `ANTIGRAVITY_API_KEY`、`ANTIGRAVITY_BASE_URL` 和可选的 `ANTIGRAVITY_API_PROTOCOL`（默认 `openai`，可选 `gemini`）。未配置 Antigravity Key 时依次选择 Gemini、OpenAI 环境变量。不要把服务端密钥放进桌面包。

账号和充值回调请求体上限为 64 KiB，导演请求体上限为 12 MiB。上游配置缺失或无效时，导演请求返回 503，不产生扣分流水。

默认监听 `PORT=3000`，存活探针为 `GET /health`。桌面设置填写 HTTPS 根地址（本机测试允许 `http://127.0.0.1:3000`），登录后选择「云端账号」并保存。令牌有效期七天。退出会删除本机保存的令牌。

## 充值和扣分

支付服务确认到账后向 `POST /v1/credits/webhook` 发送 JSON，字段为唯一订单号 `orderId`、账号 UUID `userId` 和积分包 `pack`（`lite` 19 元 50 分、`plus` 49 元 150 分、`pro` 99 元 350 分）。`X-Unreel-Signature` 使用 Webhook 密钥对原始请求体计算 HMAC-SHA256，编码为 64 位十六进制。重发同一订单只入账一次。

`POST /v1/ai/direct` 按短片、标准、长片分别扣 10、25、45 分。重复请求键返回 409。上游失败时网关完成退分后才返回带有 `_refunded` 错误码的 502 或 504。网络中断导致结果未知时，通过 `GET /v1/me` 检查余额和最近 20 条流水。若进程在扣分提交后异常终止，需人工核对对应的扣分和退分流水。成功返回剪辑计划之后发生的本地渲染错误不触发网关退分。

Lemon Squeezy、国内订阅与退款桥接、管理员调分和 Directus 只读后台详见 [部署说明](../../deploy/README.md)。
