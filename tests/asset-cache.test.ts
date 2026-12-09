import { test } from 'node:test'
import assert from 'node:assert/strict'
import { composition, image, seq, video } from '../src/index.ts'
import type { Platform, VideoSource } from '../src/index.ts'
import { loadAssets } from '../src/node.ts'
import { createAssetCache } from '../src/asset-cache.ts'

function counting() {
  const calls = { image: [] as string[], video: [] as string[], font: [] as string[], disposed: [] as string[] }
  const failing = new Set<string>()
  const platform: Platform = {
    loadImage: async (src) => {
      calls.image.push(src)
      if (failing.has(src)) throw new Error('404')
      return { width: 2, height: 2 }
    },
    loadFont: async (f) => void calls.font.push(f.src),
    loadVideo: async (src): Promise<VideoSource> => {
      calls.video.push(src)
      return { width: 4, height: 4, duration: 1, seek: async () => {}, dispose: () => void calls.disposed.push(src) }
    },
  }
  return { calls, failing, platform }
}

const compOf = (srcs: string[], vids: string[] = []) =>
  composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 3,
    fonts: [{ family: 'F', src: 'f.ttf' }],
    render: () => [...srcs.map((s) => image(s)), ...vids.map((v) => seq(3, video(v)))],
  })

test('素材の入れ物: 同じ素材は読み直さず、変わった素材だけ読む', async () => {
  const { calls, platform } = counting()
  const cache = createAssetCache(platform)
  const s1 = cache.scope()
  const a1 = await loadAssets(compOf(['a.png', 'b.png'], ['v.mp4']), {}, s1.platform)
  assert.deepEqual([...calls.image].sort(), ['a.png', 'b.png'])
  assert.deepEqual(calls.video, ['v.mp4'])

  // props が替わった: b.png だけ c.png に替わる。a.png と v.mp4 と f.ttf は読み直さない
  const s2 = cache.scope()
  const a2 = await loadAssets(compOf(['a.png', 'c.png'], ['v.mp4']), {}, s2.platform)
  assert.deepEqual([...calls.image].sort(), ['a.png', 'b.png', 'c.png'])
  assert.deepEqual(calls.video, ['v.mp4'])
  assert.deepEqual(calls.font, ['f.ttf'])
  assert.equal(a2.image('a.png')?.width, 2)
  assert.equal(a2.image('c.png')?.width, 2)

  // 前の読み込みを捨てる: 動画は新しい読み込みが使っているので止めない
  await a1.dispose()
  await s1.release()
  assert.deepEqual(calls.disposed, [])
  assert.deepEqual(cache.size, { images: 2, videos: 1 }) // b.png は捨てた
  // 新しい方も捨てると、動画が止まり入れ物は空になる
  await a2.dispose()
  await s2.release()
  assert.deepEqual(calls.disposed, ['v.mp4'])
  assert.deepEqual(cache.size, { images: 0, videos: 0 })
})

test('素材の入れ物: 使い終わった動画の dispose は呼んだ側からは止まらず、入れ物が 1 回だけ止める', async () => {
  const { calls, platform } = counting()
  const cache = createAssetCache(platform)
  const s1 = cache.scope()
  const s2 = cache.scope()
  const a1 = await loadAssets(compOf([], ['v.mp4']), {}, s1.platform)
  const a2 = await loadAssets(compOf([], ['v.mp4']), {}, s2.platform)
  assert.deepEqual(calls.video, ['v.mp4'])
  await a1.dispose() // 見かけの dispose は何もしない
  assert.deepEqual(calls.disposed, [])
  await s1.release()
  await s1.release() // 2 回目は何もしない
  assert.deepEqual(calls.disposed, [])
  await s2.release()
  assert.deepEqual(calls.disposed, ['v.mp4'])
  await a2.dispose()
  assert.deepEqual(calls.disposed, ['v.mp4'])
})

test('素材の入れ物: 失敗は覚えず、次は読み直す。読み込み期間が終わったあとの読み込みは何も残さない', async () => {
  const { calls, failing, platform } = counting()
  const cache = createAssetCache(platform)
  failing.add('x.png')
  const s1 = cache.scope()
  const a1 = await loadAssets(compOf(['x.png']), {}, s1.platform)
  assert.equal(a1.failures.length, 1)
  failing.delete('x.png')
  const s2 = cache.scope()
  const a2 = await loadAssets(compOf(['x.png']), {}, s2.platform)
  assert.deepEqual(a2.failures, [])
  assert.deepEqual(calls.image, ['x.png', 'x.png'])

  await s1.release()
  await s2.release()
  await assert.rejects(s2.platform.loadImage('late.png'))
  assert.deepEqual(cache.size, { images: 0, videos: 0 })
})
