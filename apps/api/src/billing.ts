import { createHmac } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { verifyMac } from './auth.js'
import { ApiError, orderIdFormat, packs, postCredit, subscriptions } from './credits.js'
import { creditLogs, subscriptionPlans, users, type Database } from './db/schema.js'
import { parse, readBody } from './http.js'

const pack = z.enum(['lite', 'plus', 'pro'] satisfies (keyof typeof packs)[])
const plan = z.enum(subscriptionPlans)
const product = z.union([pack, plan])
type Product = z.infer<typeof product>
type Account = { id: string; email: string }

const products = { ...packs, ...subscriptions }
const productIds = [...pack.options, ...plan.options]
const date = z.iso.datetime({ offset: true }).transform((value) => new Date(value))
const note = z.string().trim().min(1).max(200)
const bridgeOrder = { orderId: z.string().regex(orderIdFormat), userId: z.uuid() }
const bridgePayload = z.union([
  z.strictObject({ ...bridgeOrder, pack }),
  z.strictObject({ ...bridgeOrder, plan, renewsAt: date.optional() }),
  z.strictObject({
    ...bridgeOrder,
    action: z.literal('clawback'),
    credits: z.int().min(1).max(2_147_483_647),
    note: note.optional(),
  }),
])

export const checkoutInput = z.strictObject({ product })

export function bridgeWebhook(db: Database, raw: Buffer, signature: string, secret: string) {
  if (!verifyMac(secret, raw, signature)) throw new ApiError(401, 'invalid_signature')
  const value = parse(raw.toString(), bridgePayload)
  if ('pack' in value)
    return postCredit(db, value.userId, { type: 'purchase', orderId: value.orderId, pack: value.pack })
  if ('plan' in value)
    return postCredit(db, value.userId, {
      type: 'subscription',
      key: 'bridge:invoice:' + value.orderId,
      plan: value.plan,
      renewsAt: value.renewsAt,
      note: 'invoice:' + value.orderId,
    })
  return postCredit(db, value.userId, {
    type: 'clawback',
    key: 'bridge:refund:' + value.orderId,
    credits: value.credits,
    note: value.note,
  })
}

export interface BillingProvider {
  catalog(): { product: Product; credits: number; yuan?: number; checkoutConfigured: boolean }[]
  checkout(product: Product, user: Account): URL
  portal(customerId: string): Promise<URL>
  webhook(raw: Buffer, signature: string): Promise<{ credits: number } | { ignored: true } | { ok: true }>
}

const identifier = z
  .union([z.string(), z.int().positive().transform(String)])
  .pipe(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/))
const attributes = z.object({
  status: z.string().optional(),
  variant_id: identifier.optional(),
  first_order_item: z.object({ variant_id: identifier }).nullish(),
  customer_id: identifier.optional(),
  subscription_id: identifier.optional(),
  renews_at: date.nullish(),
  user_email: z.string().optional(),
  test_mode: z.boolean().optional(),
  refunded: z.boolean().optional(),
  total: z.number().nonnegative().optional(),
  refunded_amount: z.number().nonnegative().optional(),
})
const resource = z.object({ type: z.string().optional(), id: identifier, attributes })
const webhook = z.object({
  meta: z.object({
    event_name: z.string(),
    test_mode: z.boolean().optional(),
    custom_data: z.object({ user_id: z.uuid(), user_proof: z.string() }).partial().nullish(),
  }),
  data: resource,
})
const customer = z.object({
  test_mode: z.boolean().optional(),
  urls: z.object({ customer_portal: z.string().nullable() }),
})

function lemonUrl(value: string | undefined) {
  if (!value) return
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return
  }
  if (
    url.protocol === 'https:' &&
    url.hostname.endsWith('.lemonsqueezy.com') &&
    !url.username &&
    !url.password &&
    !url.port
  )
    return url
}

function subscriptionStatus(status: string | undefined) {
  switch (status) {
    case 'active':
    case 'on_trial':
      return 'active'
    case 'cancelled':
    case 'expired':
      return 'canceled'
    case 'past_due':
    case 'unpaid':
    case 'paused':
      return 'past_due'
  }
}

const ignored = { ignored: true } as const

export function lemonSqueezy(
  db: Database,
  env: NodeJS.ProcessEnv,
  secret: string | undefined,
  apiBase = 'https://api.lemonsqueezy.com/v1/',
): BillingProvider {
  const key = env.UNREEL_LEMONSQUEEZY_API_KEY?.trim()
  const variantProducts = new Map<string, Product>()
  const checkouts = new Map<Product, string>()
  for (const productId of productIds) {
    const suffix = productId.toUpperCase()
    const variant = env['UNREEL_LS_VARIANT_' + suffix]?.trim()
    if (!variant) continue
    if (!identifier.safeParse(variant).success || variantProducts.has(variant))
      throw new Error('Invalid or duplicate UNREEL_LS_VARIANT_' + suffix)
    variantProducts.set(variant, productId)
    const url = lemonUrl(env['UNREEL_LS_CHECKOUT_' + suffix])
    if (url && secret && (productId in packs || key)) checkouts.set(productId, url.href)
  }
  const testMode = env.UNREEL_BILLING_TEST_MODE === 'true'

  function rejectTestMode(...modes: (boolean | undefined)[]) {
    if (!testMode && modes.includes(true)) throw new ApiError(400, 'test_mode_rejected')
  }

  async function getResource<T>(collection: string, id: string, schema: z.ZodType<T>) {
    if (!key) throw new ApiError(503, 'billing_unconfigured')
    if (!identifier.safeParse(id).success) throw new ApiError(502, 'billing_upstream_failed')
    const timeout = AbortSignal.timeout(5000)
    try {
      const response = await fetch(new URL(collection + '/' + id, apiBase), {
        headers: { Accept: 'application/vnd.api+json', Authorization: 'Bearer ' + key },
        redirect: 'error',
        signal: timeout,
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error('Unsuccessful billing response')
      }
      const { data } = parse(
        (await readBody(response, 64 * 1024)).toString(),
        z.object({ data: z.object({ id: identifier, type: z.literal(collection), attributes: schema }) }),
      )
      if (data.id !== id) throw new Error('Unexpected billing resource')
      return data.attributes
    } catch {
      throw timeout.aborted
        ? new ApiError(504, 'billing_upstream_timeout')
        : new ApiError(502, 'billing_upstream_failed')
    }
  }

  function linkedUser(custom: z.infer<typeof webhook>['meta']['custom_data']) {
    if (!custom) return
    const { user_id: id, user_proof: proof } = custom
    if (!id || !proof || !secret || !verifyMac(secret, 'unreel:checkout:' + id, proof))
      throw new ApiError(400, 'invalid_billing_account')
    return id
  }

  function paidProduct(variant: string | undefined) {
    const mapped = variant && variantProducts.get(variant)
    if (!mapped) throw new ApiError(400, 'unknown_variant')
    return mapped
  }

  async function grantFor(kind: 'order' | 'invoice', id: string) {
    const [grant] = await db
      .select()
      .from(creditLogs)
      .where(eq(creditLogs.idempotencyKey, 'ls:' + kind + ':' + id))
    return grant
  }

  return {
    catalog: () =>
      productIds.map((id) => ({ product: id, ...products[id], checkoutConfigured: checkouts.has(id) })),
    checkout(id, user) {
      const configured = checkouts.get(id)
      if (!configured || !secret) throw new ApiError(503, 'billing_unconfigured')
      const url = new URL(configured)
      url.searchParams.set('checkout[custom][user_id]', user.id)
      // Custom checkout fields alone are editable by the purchaser.
      url.searchParams.set(
        'checkout[custom][user_proof]',
        createHmac('sha256', secret)
          .update('unreel:checkout:' + user.id)
          .digest('hex'),
      )
      url.searchParams.set('checkout[email]', user.email)
      return url
    },
    async portal(customerId) {
      const result = await getResource('customers', customerId, customer)
      rejectTestMode(result.test_mode)
      if (result.urls.customer_portal === null) throw new ApiError(404, 'no_subscription')
      const url = lemonUrl(result.urls.customer_portal)
      if (!url) throw new ApiError(502, 'invalid_billing_url')
      return url
    },
    async webhook(raw, signature) {
      if (!secret) throw new ApiError(503, 'billing_unconfigured')
      if (!verifyMac(secret, raw, signature)) throw new ApiError(401, 'invalid_signature')
      const { meta, data } = parse(raw.toString(), webhook)
      const { id, attributes: event } = data
      rejectTestMode(meta.test_mode, event.test_mode)
      const name = meta.event_name
      const variant = event.variant_id ?? event.first_order_item?.variant_id
      const orderRefund = name === 'order_refunded' || (name === 'dispute_created' && data.type === 'orders')
      const invoiceRefund =
        name === 'subscription_payment_refunded' ||
        (name === 'dispute_created' && data.type === 'subscription-invoices')
      if (name === 'dispute_created' && !(orderRefund || invoiceRefund)) throw new ApiError(400, 'invalid_request')
      if (orderRefund || invoiceRefund) {
        // A partial refund does not revoke the full grant. A subsequent full refund uses the same key.
        if (
          name !== 'dispute_created' &&
          (event.refunded === false ||
            (event.total !== undefined &&
              event.refunded_amount !== undefined &&
              event.refunded_amount < event.total))
        )
          return ignored
        const kind = orderRefund ? 'order' : 'invoice'
        // The original grant supplies the account and amount even after a variant changes.
        const grant = await grantFor(kind, id)
        if (!grant) {
          if (orderRefund && variant && plan.safeParse(variantProducts.get(variant)).success) return ignored
          throw new ApiError(409, 'payment_not_found')
        }
        return {
          credits: await postCredit(db, grant.userId, {
            type: 'clawback',
            key: 'ls:refund:' + kind + ':' + id,
            credits: grant.delta,
          }),
        }
      }

      if (name === 'order_created') {
        if (event.status !== 'paid') return ignored
        const mapped = pack.safeParse(paidProduct(variant))
        if (!mapped.success) return ignored
        const userId = linkedUser(meta.custom_data)
        if (!userId) throw new ApiError(400, 'invalid_billing_account')
        return {
          credits: await postCredit(db, userId, {
            type: 'purchase',
            provider: 'ls',
            orderId: id,
            pack: mapped.data,
          }),
        }
      }

      const invoice = name === 'subscription_payment_success' || name === 'subscription_payment_failed'
      if (!invoice && !['subscription_updated', 'subscription_cancelled', 'subscription_expired'].includes(name))
        return ignored
      if (name === 'subscription_payment_success' && event.status !== 'paid') return ignored
      if (name === 'subscription_payment_success') {
        const grant = await grantFor('invoice', id)
        if (grant) {
          if (meta.custom_data?.user_id && meta.custom_data.user_id !== grant.userId)
            throw new ApiError(409, 'duplicate_request')
          const [user] = await db.select({ credits: users.credits }).from(users).where(eq(users.id, grant.userId))
          if (!user) throw new ApiError(404, 'user_not_found')
          return { credits: user.credits }
        }
      }

      // Invoice webhooks normally carry a subscription ID and no variant or renewal date.
      const current =
        invoice && event.subscription_id
          ? await getResource('subscriptions', event.subscription_id, attributes)
          : event
      rejectTestMode(current.test_mode)
      const mapped = plan.safeParse(paidProduct(variant ?? current.variant_id))
      if (!mapped.success) throw new ApiError(400, 'unknown_variant')
      const customerId = event.customer_id ?? current.customer_id
      if (!customerId || (current.customer_id && current.customer_id !== customerId))
        throw new ApiError(400, 'invalid_billing_account')

      if (name === 'subscription_payment_success') {
        const [linked] = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.externalCustomerId, customerId))
        if (linked && meta.custom_data?.user_id && linked.id !== meta.custom_data.user_id)
          throw new ApiError(409, 'billing_customer_conflict')
        let userId = linked?.id
        if (!userId) {
          userId = linkedUser(meta.custom_data)
          const email = (event.user_email ?? current.user_email)?.trim().toLowerCase()
          if (!userId || !email) throw new ApiError(409, 'invalid_billing_account')
          const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId))
          if (!user || user.email !== email) throw new ApiError(409, 'invalid_billing_account')
        }
        return {
          credits: await postCredit(db, userId, {
            type: 'subscription',
            key: 'ls:invoice:' + id,
            note: 'invoice:' + id,
            plan: mapped.data,
            renewsAt: current.renews_at ?? null,
            customerId,
          }),
        }
      }

      const status =
        name === 'subscription_cancelled' || name === 'subscription_expired'
          ? 'canceled'
          : (subscriptionStatus(current.status) ??
            (name === 'subscription_payment_failed' ? 'past_due' : undefined))
      if (!status) return ignored
      // This path only touches an already established billing customer and never posts credits.
      await db
        .update(users)
        .set({
          subscriptionStatus: status,
          subscriptionRenewsAt: current.renews_at ?? null,
        })
        .where(eq(users.externalCustomerId, customerId))
      return { ok: true }
    },
  }
}
