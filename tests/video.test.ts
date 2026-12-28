// 動画ノード（Node: ffmpeg デコード）。試験の動画は試験の中で ffmpeg で作る。
// ffmpeg が無い環境では飛ばす（CI の Linux では走る）。
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composition, seq, video } from '../src/index.ts'
import type { Composition, LoadedAssets, Platform, VideoSource } from '../src/index.ts'
import { loadAssets, nodePlatform, prepareFrame } from '../src/node.ts'
import { createAssetCache } from '../src/asset-cache.ts'
import { loadAssetsProgressively } from '../src/progressive.ts'
import { activeFfmpegProcesses, loadVideoWithFfmpeg } from '../src/video-node.ts'
import { scan, shoot } from './helpers/pixels.ts'
import { hasFfmpeg, isBlue, isGreen, isRed, makeColorVideo, makeFastVideo, makeNumberedWebm } from './helpers/video.ts'

const ff = hasFfmpeg()
const opt = { skip: ff ? false : 'ffmpeg が見つからない', timeout: 60_000 }

let dir: string
let clip: string

before(async () => {
  if (!ff) return
  dir = await mkdtemp(join(tmpdir(), 'xinema-video-'))
  clip = join(dir, 'clip.mp4')
  await makeColorVideo(clip)
})
after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
})

/** 10fps・64×48 の場面（動画と同じ速さ・大きさ）。 */
function comp(duration: number, child: () => ReturnType<typeof video> | ReturnType<typeof seq>): Composition<Record<string, never>> {
  return composition({ width: 64, height: 48, fps: 10, duration, render: child })
}

/** コマの中央の画素を取る（prepare → drawFrame）。 */
async function centerPixel(c: Composition<Record<string, never>>, assets: LoadedAssets, frame: number) {
  await prepareFrame(c, {}, frame, assets)
  const s = shoot(c, {}, frame, assets)
  const [r, g, b] = s.px(32, 24)
  return { r, g, b, shot: s }
}

test('loadAssets: 動画を 1 回ずつ読み、読めない動画は failures に残る', opt, async () => {
  const calls: string[] = []
  const platform: Platform = {
    ...nodePlatform,
    loadVideo: async (src: string): Promise<VideoSource> => {
      calls.push(src)
      return nodePlatform.loadVideo!(src)
    },
  }
  const c = comp(30, () => seq(30, video(clip)))
  const assets = await loadAssets(c, {}, platform)
  assert.deepEqual(calls, [clip])
  assert.ok(assets.video(clip))
  const d = assets.video(clip)?.duration ?? 0
  assert.ok(Math.abs(d - 3) < 0.15, `動画の長さが 3 秒ではない (${d})`)

  const bad = comp(30, () => video(join(dir, 'gone.mp4')))
  const badAssets = await loadAssets(bad, {}, nodePlatform)
  assert.equal(badAssets.failures.length, 1)
  assert.equal(badAssets.failures[0]?.kind, 'video')
  await assets.dispose()
  await badAssets.dispose()
})

test('コマ N に、動画の期待するコマの色が描かれる', opt, async () => {
  const c = comp(30, () => video(clip))
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    for (const [f, pred, name] of [[5, isRed, '赤'], [15, isGreen, '緑'], [25, isBlue, '青']] as const) {
      const { r, g, b, shot } = await centerPixel(c, assets, f)
      assert.ok(pred(r, g, b), `コマ ${f}: ${name} のはずが (${r},${g},${b})`)
      // 画面全体がその色で覆われていること
      const k = scan(shot, pred)
      assert.ok(k.count > 64 * 48 * 0.9, `コマ ${f}: ${name} の面積が足りない (${k.count})`)
    }
  } finally {
    await assets.dispose()
  }
})

test('seq の中では区間の始まりが動画の 0 秒になる', opt, async () => {
  const c = comp(30, () => seq(15, video(clip), { from: 10 }))
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    const a = await centerPixel(c, assets, 14) // 区間の中では 4 → 0.4 秒（赤）
    assert.ok(isRed(a.r, a.g, a.b), `コマ 14: 赤のはずが (${a.r},${a.g},${a.b})`)
    const b = await centerPixel(c, assets, 20) // 区間の中では 10 → 1.0 秒（緑）
    assert.ok(isGreen(b.r, b.g, b.b), `コマ 20: 緑のはずが (${b.r},${b.g},${b.b})`)
  } finally {
    await assets.dispose()
  }
})

test('trim の始めが動画の 0 秒になる', opt, async () => {
  const c = comp(30, () => video(clip, { trim: [1.0] }))
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    const p = await centerPixel(c, assets, 5) // 1.0 + 0.5 = 1.5 秒（緑）
    assert.ok(isGreen(p.r, p.g, p.b), `緑のはずが (${p.r},${p.g},${p.b})`)
  } finally {
    await assets.dispose()
  }
})

test('loop: 区間の終わりで始めに戻る', opt, async () => {
  const c = comp(30, () => video(clip, { trim: [0, 1], loop: true }))
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    const p = await centerPixel(c, assets, 15) // 1.5 秒 → 1 秒の区間を回って 0.5 秒（赤）
    assert.ok(isRed(p.r, p.g, p.b), `赤のはずが (${p.r},${p.g},${p.b})`)
  } finally {
    await assets.dispose()
  }
})

test('playbackRate: 速さだけ時間が進む', opt, async () => {
  const c = comp(30, () => video(clip, { playbackRate: 2 }))
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    const a = await centerPixel(c, assets, 6) // 1.2 秒（緑）
    assert.ok(isGreen(a.r, a.g, a.b), `緑のはずが (${a.r},${a.g},${a.b})`)
    const b = await centerPixel(c, assets, 12) // 2.4 秒（青）
    assert.ok(isBlue(b.r, b.g, b.b), `青のはずが (${b.r},${b.g},${b.b})`)
  } finally {
    await assets.dispose()
  }
})

test('途中から開くときも同じコマを再び読むときも色の境目を越えない', opt, async () => {
  const c = comp(30, () => video(clip))
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    for (const [frame, matches] of [[19, isGreen], [19, isGreen], [20, isBlue], [9, isRed], [10, isGreen]] as const) {
      const { r, g, b } = await centerPixel(c, assets, frame)
      assert.ok(matches(r, g, b), `コマ ${frame}: (${r},${g},${b})`)
    }
  } finally {
    await assets.dispose()
  }
})

test('音声トラック付きの動画を途中から読むとき、先頭の絵を重ねない', opt, async () => {
  const file = join(dir, 'with-audio.mp4')
  await makeColorVideo(file, true)
  const c = comp(30, () => video(file))
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    for (const [f, matches] of [[19, isGreen], [20, isBlue], [9, isRed], [10, isGreen]] as const) {
      const { r, g, b } = await centerPixel(c, assets, f)
      assert.ok(matches(r, g, b), `コマ ${f}: (${r},${g},${b})`)
    }
  } finally {
    await assets.dispose()
  }
})

for (const fps of [30, 24, 60, 30000 / 1001]) {
  test(`毎秒${fps}コマの WebM を先頭・途中から毎秒30コマで読むとき、ミリ秒への丸めで遅れない`, opt, async () => {
    const file = join(dir, `numbered-${fps}.webm`)
    await makeNumberedWebm(file, fps)
    const c = composition({ width: 64, height: 48, fps: 30, duration: 120, render: () => video(file) })
    const assets = await loadAssets(c, {}, nodePlatform)
    try {
      for (const start of [0, 35]) {
        for (let f = start; f < 120; f++) {
          await prepareFrame(c, {}, f, assets)
          const shot = shoot(c, {}, f, assets)
          let number = 0
          for (let bit = 0; bit < 8; bit++) if (shot.px(bit * 8 + 4, 24)[0] > 128) number |= 1 << bit
          assert.equal(number, Math.floor(f * fps / 30), `開始 ${start} コマ ${f}`)
        }
      }
    } finally {
      await assets.dispose()
    }
  })
}

for (const start of [0, 6, 15]) {
  test(`可変間隔の動画を ${start / 10} 秒から開いても、次の絵の表示時刻まで前の絵が残る`, opt, async () => {
    const file = join(dir, `hold-${start}.mp4`)
    await makeColorVideo(file, true, true)
    const c = comp(30, () => video(file))
    const assets = await loadAssets(c, {}, nodePlatform)
    try {
      for (let f = start; f < 30; f++) {
        const { r, g, b } = await centerPixel(c, assets, f)
        const matches = f < 10 ? isRed : f < 20 ? isGreen : isBlue
        assert.ok(matches(r, g, b), `コマ ${f}: (${r},${g},${b})`)
      }
    } finally {
      await assets.dispose()
    }
  })
}

test('前へ戻る seek でも正しいコマになる', opt, async () => {
  const c = comp(30, () => video(clip))
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    const b1 = await centerPixel(c, assets, 25)
    assert.ok(isBlue(b1.r, b1.g, b1.b))
    const r = await centerPixel(c, assets, 5) // 戻る（ffmpeg の開き直し）
    assert.ok(isRed(r.r, r.g, r.b), `赤のはずが (${r.r},${r.g},${r.b})`)
    const b2 = await centerPixel(c, assets, 25) // また進む
    assert.ok(isBlue(b2.r, b2.g, b2.b), `青のはずが (${b2.r},${b2.g},${b2.b})`)
  } finally {
    await assets.dispose()
  }
})

test('同じ動画の異なる時刻を左右に描いても、両方に最後の絵が出ない', opt, async () => {
  const c = composition({ width: 128, height: 48, fps: 10, duration: 10,
    render: () => [video(clip, { width: 64 }), video(clip, { x: 64, width: 64, trim: [1] })] })
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    for (const f of [0, 1, 2]) {
      await prepareFrame(c, {}, f, assets)
      const shot = shoot(c, {}, f, assets)
      const [r, g, b] = shot.px(32, 24)
      const [r2, g2, b2] = shot.px(96, 24)
      assert.ok(isRed(r, g, b))
      assert.ok(isGreen(r2, g2, b2))
    }
  } finally {
    await assets.dispose()
  }
})

test('段階読み込みでは時刻が分かれたときだけ動画を追加し、再利用して解放する', opt, async () => {
  const c = composition({ width: 128, height: 48, fps: 10, duration: 10,
    render: () => [
      video(clip, { width: 64 }),
      seq(1, video(clip, { x: 64, width: 64 })),
      seq(9, video(clip, { x: 64, width: 64, trim: [1] }), { from: 1 }),
    ] })
  let opened = 0
  const scope = createAssetCache({ ...nodePlatform, loadVideo: async src => {
    opened++
    return nodePlatform.loadVideo!(src)
  } }).scope()
  const assets = loadAssetsProgressively(c, {}, scope.platform)
  try {
    await assets.done
    for (const f of [0, 1, 2]) {
      await prepareFrame(c, {}, f, assets)
      assert.equal(opened, f ? 2 : 1)
      const shot = shoot(c, {}, f, assets)
      const [r, g, b] = shot.px(32, 24)
      const [r2, g2, b2] = shot.px(96, 24)
      assert.ok(isRed(r, g, b))
      assert.ok((f ? isGreen : isRed)(r2, g2, b2))
    }
  } finally {
    await assets.dispose()
    await scope.release()
  }
  const deadline = Date.now() + 5000
  while (activeFfmpegProcesses() > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.equal(activeFfmpegProcesses(), 0)
})

test('dispose で ffmpeg が残らない', opt, async () => {
  const c = comp(30, () => video(clip))
  const assets = await loadAssets(c, {}, nodePlatform)
  await prepareFrame(c, {}, 0, assets)
  assert.ok(activeFfmpegProcesses() > 0, 'ffmpeg が動いていない')
  await assets.dispose()
  const deadline = Date.now() + 5000
  while (activeFfmpegProcesses() > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.equal(activeFfmpegProcesses(), 0, 'ffmpeg が残っている')
})

test('描画より速いデコードでも、読んでいないコマを Node の中へ溜め続けない', opt, async () => {
  const fast = join(dir, 'fast.mp4')
  await makeFastVideo(fast)
  const v = await loadVideoWithFfmpeg(fast)
  try {
    await v.seek(0, { width: 360, height: 640 })
    // 描かずに待つ間、ffmpeg は 120fps で先へ進みたがる。止めなければ 2 秒分（約 220 MB）が溜まる。
    await new Promise((r) => setTimeout(r, 600))
    const inside = v as unknown as { pendingBytes: number }
    const frameBytes = 360 * 640 * 4
    const limit = Math.max(16 * 1024 * 1024, frameBytes * 2) + frameBytes
    assert.ok(inside.pendingBytes <= limit, `溜まりすぎ: ${inside.pendingBytes} バイト（上限 ${limit}）`)
    // 止めたあとも、読み始めれば先へ進める。
    await v.seek(0.5, { width: 360, height: 640 })
    await v.seek(1, { width: 360, height: 640 })
  } finally {
    await v.dispose()
  }
})

test('読めない動画は代わりの枠で描ける', opt, async () => {
  const c = comp(30, () => video(join(dir, 'gone.mp4'), { alt: 'x' }))
  const assets = await loadAssets(c, {}, nodePlatform)
  try {
    assert.equal(assets.failures.length, 1)
    await prepareFrame(c, {}, 0, assets)
    const s = shoot(c, {}, 0, assets)
    const [r, , b] = s.px(32, 24)
    assert.ok(r > 10 && b > 30, '代わりの枠が出ていない')
  } finally {
    await assets.dispose()
  }
})
