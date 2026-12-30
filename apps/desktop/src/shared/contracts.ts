import { z } from 'zod'
import {
  GradeIdSchema as grade,
  TrackIdSchema as music,
  TitleCardSchema,
  EditorialOptionsSchema,
  ChapterTitleSchema,
  NoteSchema,
  CoverSpecSchema,
  type CoverSpec,
  type CloudConnection,
  type GradeId,
  type EditPlan,
  type MediaAsset,
} from '@unreel/core'

const id = z.string().min(1).max(128)
const title = TitleCardSchema.nullable()
const options = z.strictObject({
  ...EditorialOptionsSchema.shape,
  gradeId: grade,
  musicTrackId: music,
  titleCard: title,
  durationSec: z.literal([50, 120, 210]),
})
export type Options = z.infer<typeof options>
const change = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('replace'), slot: id, clip: id }),
  z.strictObject({ kind: z.literal('remove'), slot: id }),
  z.strictObject({ kind: z.literal('title'), title }),
  z.strictObject({
    kind: z.literal('copy'),
    title,
    shots: z
      .array(
        z.strictObject({
          slotId: id,
          chapterTitle: ChapterTitleSchema.optional(),
          note: NoteSchema.optional(),
        }),
      )
      .max(5000),
  }),
  z.strictObject({ kind: z.literal('grade'), grade }),
  z.strictObject({ kind: z.literal('music'), music }),
])
export type Change = z.infer<typeof change>
const endpoint = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    if (!value) return true
    if (!URL.canParse(value)) return false
    const u = new URL(value)
    return (
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      (u.protocol === 'https:' ||
        (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)))
    )
  })
export const preferences = z.strictObject({
  director: z.enum(['local', 'antigravity', 'openai', 'gemini', 'cloud']),
  base: endpoint,
  protocol: z.enum(['openai', 'gemini']),
  cloud: endpoint,
})
export type Preferences = z.infer<typeof preferences>
export const account = z.object({
  id: z.uuid(),
  email: z.email(),
  credits: z.int().nonnegative(),
  status: z.enum(['active', 'disabled']).optional(),
  plan: z.enum(['free', 'monthly', 'yearly']).optional(),
  subscriptionStatus: z.enum(['none', 'active', 'past_due', 'canceled']).optional(),
  subscriptionRenewsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  hasBillingCustomer: z.boolean().optional(),
})
export const creditLog = z.object({
  id: z.uuid(),
  type: z.enum(['grant', 'purchase', 'subscription', 'charge', 'refund', 'admin_adjust', 'clawback']),
  delta: z.int(),
  balanceAfter: z.int().nonnegative(),
  createdAt: z.iso.datetime({ offset: true }),
})
const product = z.enum(['lite', 'plus', 'pro', 'monthly', 'yearly'])
export const billingProduct = z.object({
  product,
  credits: z.int().positive(),
  yuan: z.number().positive().optional(),
  checkoutConfigured: z.boolean(),
})
export type Settings = Preferences & {
  commercial: boolean
  hasKey: boolean
  secure: boolean
  damaged?: true
  hasSession?: true
  account?: z.infer<typeof account>
  logs?: z.infer<typeof creditLog>[]
  billing?: z.infer<typeof billingProduct>[]
  accountError?: string
}
export const signIn = z.strictObject({
  type: z.literal('auth'),
  action: z.enum(['register', 'login']),
  cloud: endpoint.refine(Boolean),
  email: z.string().trim().max(254).pipe(z.email()),
  password: z.string().min(8).max(128),
})
const secret = z.string().trim().max(8192)
const save = preferences.extend({ key: secret.optional(), clearKey: z.boolean().optional() })
export type Save = z.infer<typeof save>
const mark = z.enum(['auto', 'must_keep', 'exclude'])
export const command = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('pick'),
    mode: z.enum(['folder', 'files']).optional(),
  }),
  z.strictObject({ type: z.literal('importMusic') }),
  z.strictObject({ type: z.literal('drop'), paths: z.array(z.string().min(1).max(32768)).min(1).max(5000) }),
  z.strictObject({ type: z.literal('mark'), id, mark }),
  z.strictObject({ type: z.literal('generate'), options }),
  z.strictObject({ type: z.literal('edit'), change }),
  z.strictObject({ type: z.literal('coverPreview'), spec: CoverSpecSchema.optional() }),
  z.strictObject({ type: z.literal('coverExport'), spec: CoverSpecSchema }),
  z.strictObject({ type: z.literal('coverClose') }),
  z.strictObject({
    type: z.literal('export'),
    withCover: z.boolean().optional(),
    resolution: z.enum(['1080p', '4k']),
  }),
  z.strictObject({ type: z.literal('cancel') }),
  z.strictObject({ type: z.literal('reveal') }),
  z.strictObject({ type: z.literal('settings') }),
  z.strictObject({ type: z.literal('refreshAccount'), force: z.boolean().optional() }),
  z.strictObject({ type: z.literal('openCheckout'), product }),
  z.strictObject({ type: z.literal('openPortal') }),
  signIn,
  z.strictObject({ type: z.literal('logout') }),
  z.strictObject({ type: z.literal('save'), value: save }),
  z.strictObject({ type: z.literal('size') }),
  z.strictObject({ type: z.literal('clear') }),
])
export type Command = z.infer<typeof command>
export type Clip = {
  id: string
  kind: MediaAsset['kind']
  name: string
  capturedAt: string
  duration: number
  mark: z.infer<typeof mark>
  poster: string
}
export type Film = {
  captionWarning?: string
  hasCaptions?: boolean
  plan: EditPlan
  starts: number[]
  previewDurationSec?: number
  url: string
}
export type MusicOption = { id: string; title: string; bpm: number; mood?: string; gradeId?: GradeId }
export type Library = {
  tracks?: MusicOption[]
  looks?: Partial<Record<GradeId, string>>
  clips: Clip[]
  skipped: number
  name: string
}
export type Progress = {
  type: 'progress'
  step: 'scan' | 'direct' | 'compile' | 'renderAndVerify'
  fraction: number
}
export type Update =
  | Progress
  | { type: 'accountFocus' }
  | { type: 'credits'; credits: number }
  | { type: 'reset'; message: string }
  | { type: 'thumbnail'; clip: Clip; done: number; total: number }
export type Reply =
  | { type: 'library'; library: Library }
  | { type: 'music'; track: MusicOption }
  | { type: 'film'; film: Film }
  | { type: 'cover'; spec: CoverSpec; url: string }
  | { type: 'settings'; settings: Settings }
  | { type: 'size'; bytes: number }
  | { type: 'ok' | 'cancelled' }
  | { type: 'error'; message: string }
export type Bridge = {
  send: (request: Exclude<Command, { type: 'drop' }>) => Promise<Reply>
  drop: (files: File[]) => Promise<Reply>
  listen: (callback: (event: Update) => void) => () => void
}
export type Job =
  | Extract<Command, { type: 'mark' | 'edit' | 'clear' | 'size' | 'coverPreview' }>
  | { type: 'importMusic'; file: string }
  | { type: 'scan'; sources: string[] }
  | {
      type: 'generate'
      options: Options
      director: Preferences['director']
      cloud?: CloudConnection
      env: NodeJS.ProcessEnv
    }
  | { type: 'coverExport'; spec: CoverSpec; out: string }
  | { type: 'export'; out: string; withCover?: boolean; resolution: '1080p' | '4k' }
export type WorkerRequest = { type: 'run'; job: Job; cache: string } | { type: 'cancel' }
export type WorkerMessage =
  Update | { type: 'grant'; url: string; file: string } | { type: 'result'; reply: Reply }
