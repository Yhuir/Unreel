import { writeFile } from 'node:fs/promises'
import sharp from 'sharp'
import { MediaError } from '@unreel/core'

export async function writePoster(frame: Buffer, temp: string, signal: AbortSignal) {
  signal.throwIfAborted()
  let encoded: Buffer
  try {
    encoded = await sharp(frame).webp({ quality: 86 }).toBuffer()
  } catch (cause) {
    throw new MediaError('Invalid poster frame', { cause })
  }
  // Only image errors are skippable. Propagate storage failures to the entire job.
  await writeFile(temp, encoded, { flag: 'wx', mode: 0o600, signal })
}
