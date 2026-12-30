export const cloudTiers = {
  short: { durationSec: 50, credits: 10 },
  standard: { durationSec: 120, credits: 25 },
  long: { durationSec: 210, credits: 45 },
} as const
export type CloudTier = keyof typeof cloudTiers
