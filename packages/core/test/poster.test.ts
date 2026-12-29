import { expect, it, vi } from 'vitest'
import { posterFrame } from '../src/scanner.js'
import { media, MediaError } from '../src/media.js'
import { clip } from './fixtures.js'

vi.mock('../src/media.js', async (original) => ({
  ...(await original<typeof import('../src/media.js')>()),
  media: vi.fn(),
}))

it('reports a media failure after two empty poster frames', async () => {
  const read = vi.mocked(media).mockResolvedValue({ data: Buffer.alloc(0), log: '' })
  await expect(posterFrame(clip('bad'))).rejects.toThrow(new MediaError('No poster frame'))
  expect(read.mock.calls.map(([, args]) => args[args.indexOf('-ss') + 1])).toEqual(['3', '0'])
})
