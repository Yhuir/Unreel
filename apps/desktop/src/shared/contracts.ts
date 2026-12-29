import { z } from 'zod'
import type { EditPlan } from '@unreel/core'

const id = z.string().min(1).max(128)
const grade = z.enum(['natural-film', 'warm-nostalgia', 'crisp-urban'])
const music = z.enum(['shoreline', 'postcards'])
const title = z
  .strictObject({
    templateId: z.enum(['minimal-opening', 'date-stamp', 'ending-card']),
    primaryText: z.string().trim().min(1).max(28),
    secondaryText: z.string().max(36).optional(),
  })
  .nullable()
const options = z.strictObject({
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
  director: z.enum(['local', 'antigravity', 'openai', 'gemini']),
  base: endpoint,
  protocol: z.enum(['openai', 'gemini']),
  cloud: endpoint,
})
export type Preferences = z.infer<typeof preferences>
export type Settings = Preferences & { hasKey: boolean; secure: boolean; damaged?: true }
const secret = z.string().trim().max(8192)
const save = preferences.extend({ key: secret.optional(), clearKey: z.boolean().optional() })
export type Save = z.infer<typeof save>
const mark = z.enum(['auto', 'must_keep', 'exclude'])
export const command = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('pick') }),
  z.strictObject({ type: z.literal('drop'), paths: z.array(z.string().min(1).max(32768)).min(1).max(5000) }),
  z.strictObject({ type: z.literal('mark'), id, mark }),
  z.strictObject({ type: z.literal('generate'), options }),
  z.strictObject({ type: z.literal('edit'), change }),
  z.strictObject({ type: z.literal('export'), resolution: z.enum(['1080p', '4k']) }),
  z.strictObject({ type: z.literal('cancel') }),
  z.strictObject({ type: z.literal('reveal') }),
  z.strictObject({ type: z.literal('settings') }),
  z.strictObject({ type: z.literal('save'), value: save }),
  z.strictObject({ type: z.literal('size') }),
  z.strictObject({ type: z.literal('clear') }),
])
export type Command = z.infer<typeof command>
export type Clip = {
  id: string
  name: string
  capturedAt: string
  duration: number
  mark: z.infer<typeof mark>
  poster: string
}
export type Film = { plan: EditPlan; starts: number[]; url: string }
export type Library = { clips: Clip[]; skipped: number; name: string }
export type Progress = {
  type: 'progress'
  step: 'scan' | 'direct' | 'compile' | 'renderAndVerify'
  fraction: number
}
export type Update =
  | Progress
  | { type: 'reset'; message: string }
  | { type: 'thumbnail'; clip: Clip; done: number; total: number }
export type Reply =
  | { type: 'library'; library: Library }
  | { type: 'film'; film: Film }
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
  | Extract<Command, { type: 'mark' | 'edit' | 'clear' | 'size' }>
  | { type: 'scan'; sources: string[] }
  | { type: 'generate'; options: Options; director: Preferences['director']; env: NodeJS.ProcessEnv }
  | { type: 'export'; out: string; resolution: '1080p' | '4k' }
export type WorkerRequest = { type: 'run'; job: Job; cache: string } | { type: 'cancel' }
export type WorkerMessage =
  Update | { type: 'grant'; url: string; file: string } | { type: 'result'; reply: Reply }
