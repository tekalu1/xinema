// 3D の `model` ノードの試験。Node 側は Dawn（npm webgpu）で本当に描く。Vulkan / GPU が無い環境では描く試験を飛ばす。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composition, model, rect, seq, collectModelSources, resolveFrame } from '../src/index.ts'
import type { ModelSource, Platform } from '../src/index.ts'
import { createFrameCanvas, loadAssets, nodePlatform, prepareFrame } from '../src/node.ts'
import { drawFrame } from '../src/draw.ts'
import { createNodeModelPlatform, measureGlbWeight, prepareGlbModel, renderVideoWithModels, sumModelWeights, ModelMemoryError } from '../src/node-3d.ts'
import { makeGlb } from './helpers/glb.ts'

const dir = mkdtempSync(join(tmpdir(), 'xinema-model-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

async function glbFile(name: string, options: Parameters<typeof makeGlb>[0]): Promise<string> {
  const file = join(dir, name)
  writeFileSync(file, await makeGlb(options))
  return file
}

/** Dawn で描ける環境か。描けないときは、理由（xinema が出すエラー）を返す。 */
const gpuProblem: string | undefined = await (async () => {
  const platform = createNodeModelPlatform()
  try {
    const source = await platform.loadModel!('builtin:orb')
    await source.render(0, { width: 8, height: 8 })
    await source.dispose()
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  } finally {
    await platform.close?.()
  }
})()
const g = (name: string, fn: () => Promise<void>) => test(name, { skip: gpuProblem && `3D を描けない環境: ${gpuProblem}` }, fn)

/** 1 コマ描いて、背景と違う画素の数を返す。 */
async function paintedPixels(comp: ReturnType<typeof scene>, platform: Platform, frame = 0) {
  const assets = await loadAssets(comp, {}, platform)
  try {
    assert.deepEqual(assets.failures.map((f) => String(f.error)), [])
    await prepareFrame(comp, {}, frame, assets)
    const { canvas, ctx } = createFrameCanvas(comp, {})
    drawFrame(ctx, comp, {}, frame, assets)
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
    const bg = [data[0]!, data[1]!, data[2]!]
    let n = 0
    for (let i = 0; i < data.length; i += 4) if (data[i] !== bg[0] || data[i + 1] !== bg[1] || data[i + 2] !== bg[2]) n++
    return { painted: n, pixels: data }
  } finally {
    await assets.dispose()
  }
}

const SIZE = 96
const sceneOf = (duration: number, ...children: ReturnType<typeof model>[]) => composition<Record<string, never>>({ width: SIZE, height: SIZE, fps: 30, duration, background: '#102030', render: () => [rect({ fill: '#102030' }), ...children] })
const scene = (...children: ReturnType<typeof model>[]) => sceneOf(30, ...children)

/** 2 つの絵の違いの平均（0〜255）。 */
function meanDiff(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!)
  return sum / a.length
}

test('model ノード: 組み込みの形・GLB の入口が木に入り、解いたコマに時刻が付く', () => {
  const comp = composition({
    width: 64,
    height: 64,
    fps: 30,
    duration: 60,
    render: () => [seq(10, model('a.glb', { clip: 'walk' }), { from: 20 })],
  })
  assert.equal(resolveFrame(comp, {}, 5).length, 0)
  const at25 = resolveFrame(comp, {}, 25)
  assert.equal(at25.length, 1)
  assert.equal(at25[0]!.type, 'model')
  assert.equal((at25[0] as { at?: number }).at, 5)
  assert.deepEqual([...collectModelSources(at25)], ['a.glb'])
})

test('GLB の重さ: 面・質感の画素・推定メモリを測り、合計を足せる', async () => {
  const bytes = await makeGlb({ grid: 10, texture: 64, animated: true })
  const w = measureGlbWeight(bytes)
  assert.equal(w.triangles, 200)
  assert.equal(w.texturePixels, 64 * 64)
  assert.equal(w.textureBytes, Math.ceil(64 * 64 * 4 * (4 / 3)))
  assert.ok(w.geometryBytes > 0 && w.animationBytes > 0)
  assert.equal(w.estimatedBytes, w.geometryBytes + w.textureBytes + w.animationBytes)
  const sum = sumModelWeights([w, w], 1000)
  assert.equal(sum.triangles, 400)
  assert.equal(sum.estimatedBytes, w.estimatedBytes * 2 + 1000)
  assert.throws(() => measureGlbWeight(new Uint8Array(40)), /GLB/)
})

test('下ごしらえ: 質感を上限まで縮め、面が多いものは減らす', async () => {
  const before = await makeGlb({ grid: 60, texture: 256 })
  const after = await prepareGlbModel(before, { maxTextureSize: 64, maxTriangles: 2000 })
  const a = measureGlbWeight(before)
  const b = measureGlbWeight(after)
  assert.equal(a.texturePixels, 256 * 256)
  assert.equal(b.texturePixels, 64 * 64)
  assert.ok(b.triangles <= 2000 * 1.2, `面が減っていない (${b.triangles})`)
  assert.ok(b.triangles < a.triangles)
})

test('3D を読めない Platform では、代わりの枠で描き、失敗に残す', async () => {
  const comp = scene(model('builtin:orb', { alt: 'no 3d' }))
  const assets = await loadAssets(comp, {}, nodePlatform)
  assert.equal(assets.failures.length, 1)
  assert.equal(assets.failures[0]!.kind, 'model')
  await prepareFrame(comp, {}, 0, assets)
  const { ctx } = createFrameCanvas(comp, {})
  drawFrame(ctx, comp, {}, 0, assets)
  await assets.dispose()
})

test('3D は見える区間とその少し先だけ読み、出番が終わったら手放す（同じ時刻の分だけ持つ）', async () => {
  const events: string[] = []
  const platform: Platform = {
    ...nodePlatform,
    async loadModel(src) {
      events.push(`load ${src}`)
      return { render: async () => ({}), dispose: () => void events.push(`dispose ${src}`) } satisfies ModelSource
    },
  }
  const comp = composition({
    width: 32,
    height: 32,
    fps: 30,
    duration: 120,
    render: () => [seq(20, model('a'), { from: 0 }), seq(20, model('b'), { from: 60 }), seq(20, model('a'), { from: 100 })],
  })
  const assets = await loadAssets(comp, {}, platform)
  assert.deepEqual(events, [], '最初は 1 つも読まない')
  await prepareFrame(comp, {}, 0, assets)
  await prepareFrame(comp, {}, 10, assets)
  assert.deepEqual(events, ['load a'], '同じモデルは読み直さない')
  await prepareFrame(comp, {}, 60, assets)
  assert.deepEqual(events, ['load a', 'dispose a', 'load b'], 'a の出番が終わったら手放してから b を読む')
  await prepareFrame(comp, {}, 100, assets)
  assert.deepEqual(events, ['load a', 'dispose a', 'load b', 'dispose b', 'load a'], '次の出番でまた読む')
  await assets.dispose()
  assert.deepEqual(events.slice(-1), ['dispose a'], '終わりに残りを手放す')
})

g('書き出しの描き方: 組み込みの形 4 つが描ける（形ごとに画素が違う）', async () => {
  const platform = createNodeModelPlatform({ memoryLimitBytes: 1024 * 1024 * 1024 })
  try {
    const counts: number[] = []
    for (const shape of ['orb', 'cube', 'ring', 'cone']) {
      const r = await paintedPixels(scene(model(`builtin:${shape}`, { x: 8, y: 8, width: 80, height: 80, color: '#ff4040' })), platform)
      assert.ok(r.painted > 300, `${shape} が描けていない (${r.painted})`)
      counts.push(r.painted)
    }
    assert.equal(new Set(counts).size, 4, `形の違いが画素に出ていない ${counts}`)
  } finally {
    await platform.close?.()
  }
})

g('書き出しの描き方: 質感つきの GLB が描け、組み込みの形の色は指定どおり', async () => {
  const file = await glbFile('textured.glb', { grid: 8, texture: 64 })
  const platform = createNodeModelPlatform({ memoryLimitBytes: 1024 * 1024 * 1024 })
  try {
    const r = await paintedPixels(scene(model(file, { x: 8, y: 8, width: 80, height: 80 })), platform)
    assert.ok(r.painted > 500, `GLB が描けていない (${r.painted})`)
    // 市松模様の 2 色（黄と青）が両方とも出る
    let yellow = 0
    let blue = 0
    for (let i = 0; i < r.pixels.length; i += 4) {
      const [pr, pg, pb] = [r.pixels[i]!, r.pixels[i + 1]!, r.pixels[i + 2]!]
      if (pr > 150 && pg > 100 && pb < 90) yellow++
      if (pb > 150 && pr < 90) blue++
    }
    assert.ok(yellow > 30 && blue > 30, `質感の色が出ていない（黄 ${yellow}・青 ${blue}）`)
    const red = await paintedPixels(scene(model('builtin:cube', { color: '#ff0000' })), platform)
    const mid = (SIZE / 2 + (SIZE / 2) * SIZE) * 4
    assert.ok(red.pixels[mid]! > 120 && red.pixels[mid + 2]! < 80, '組み込みの形の色が反映されていない')
  } finally {
    await platform.close?.()
  }
})

g('書き出しの描き方: 骨組みのクリップが時刻で進み、loop で繰り返す', async () => {
  const file = await glbFile('walk.glb', { grid: 4, animated: true })
  const platform = createNodeModelPlatform({ memoryLimitBytes: 1024 * 1024 * 1024 })
  try {
    const mk = (props: Parameters<typeof model>[1] = {}) => sceneOf(60, model(file, { x: 0, y: 0, width: SIZE, height: SIZE, camera: { yaw: 0, pitch: 0 }, ...props }))
    const start = await paintedPixels(mk(), platform, 0)
    const half = await paintedPixels(mk(), platform, 15)
    assert.ok(meanDiff(start.pixels, half.pixels) > 3, '時刻が進んでも絵が変わらない（骨が動いていない）')
    // クリップは 1 秒（30 コマ）。loop なら 30 コマ目は最初と同じ絵、loop なしなら終わりの姿で止まる。
    const looped = await paintedPixels(mk({ loop: true }), platform, 30)
    assert.ok(meanDiff(start.pixels, looped.pixels) < 1, 'loop で 1 周後に最初へ戻らない')
    const held = await paintedPixels(mk(), platform, 45)
    const end = await paintedPixels(mk(), platform, 30)
    assert.ok(meanDiff(held.pixels, end.pixels) < 1, 'loop なしなのに終わりの姿で止まらない')
    await assert.rejects(paintedPixels(mk({ clip: 'nope' }), platform, 0), /clip/)
  } finally {
    await platform.close?.()
  }
})

g('メモリの守り: 上限を超えそうなら理由つきのエラーで止まる', async () => {
  const file = await glbFile('heavy.glb', { grid: 8, texture: 512 })
  const platform = createNodeModelPlatform({ memoryLimitBytes: 1024 * 1024, runtimeOverheadBytes: 0 })
  try {
    const comp = scene(model(file, { x: 0, y: 0, width: SIZE, height: SIZE }))
    const assets = await loadAssets(comp, {}, platform)
    await assert.rejects(prepareFrame(comp, {}, 0, assets), (e: unknown) => e instanceof ModelMemoryError && /memoryLimitBytes/.test(e.message))
    await assets.dispose()
  } finally {
    await platform.close?.()
  }
  const roomy = createNodeModelPlatform({ memoryLimitBytes: 1024 * 1024 * 1024 })
  try {
    assert.ok((await paintedPixels(scene(model(file)), roomy)).painted > 0)
  } finally {
    await roomy.close?.()
  }
})

const haveFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0
test('renderVideoWithModels: 3D を含む場面を mp4 に書き出せる', { skip: (!haveFfmpeg && 'ffmpeg が無い') || (gpuProblem && `3D を描けない環境: ${gpuProblem}`) }, async () => {
  const out = join(dir, 'out.mp4')
  const comp = composition({
    width: 96,
    height: 96,
    fps: 10,
    duration: 12,
    render: () => [rect({ fill: '#102030' }), model('builtin:orb', { color: '#ff8800' })],
  })
  await renderVideoWithModels(comp, {}, { out, encoder: 'x264', memoryLimitBytes: 1024 * 1024 * 1024 })
  assert.ok(existsSync(out))
  const probe = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', out], { encoding: 'utf8' })
  assert.equal(Number(probe.stdout.trim()), 12)
})
