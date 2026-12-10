// 3D の重い試験（npm test には入れない）: 多くの 3D ノードを含む長い場面を 1 コマずつ描いて、時間とメモリの山を測る。
//   npm run bench:3d
// 条件は環境変数で変える（既定は 1,800 コマ・生成した GLB 6 個・同時に 3 つ見える）。
//   BENCH_FRAMES BENCH_FPS BENCH_WIDTH BENCH_HEIGHT BENCH_MODELS BENCH_VISIBLE BENCH_GRID BENCH_TEXTURE BENCH_LIMIT_MIB BENCH_ANIMATED
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composition, model, rect, seq } from '../src/index.ts'
import { createFrameCanvas, drawFrame, loadAssets, prepareFrame } from '../src/node.ts'
import { createNodeModelPlatform, measureGlbWeight, sumModelWeights } from '../src/node-3d.ts'
import { makeGlb } from '../tests/helpers/glb.ts'

const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback)
const frames = num('BENCH_FRAMES', 1800)
const fps = num('BENCH_FPS', 30)
const width = num('BENCH_WIDTH', 360)
const height = num('BENCH_HEIGHT', 640)
const modelCount = num('BENCH_MODELS', 6)
const visible = Math.min(modelCount, num('BENCH_VISIBLE', 3))
const grid = num('BENCH_GRID', 300) // 面は 2 * grid * grid
const texture = num('BENCH_TEXTURE', 2048)
const animated = process.env.BENCH_ANIMATED !== '0'
const limitMiB = process.env.BENCH_LIMIT_MIB ? num('BENCH_LIMIT_MIB', 0) : undefined

const MiB = 1024 * 1024
const dir = mkdtempSync(join(tmpdir(), 'xinema-bench-'))
const rssStart = process.memoryUsage().rss
let rssPeak = 0
let heapPeak = 0
const sample = () => {
  const m = process.memoryUsage()
  rssPeak = Math.max(rssPeak, m.rss)
  heapPeak = Math.max(heapPeak, m.heapUsed)
}
const sampler = setInterval(sample, 50)

try {
  const bytes = await makeGlb({ grid, texture, animated })
  const weight = measureGlbWeight(bytes)
  const files: string[] = []
  for (let i = 0; i < modelCount; i++) {
    const file = join(dir, `model-${i}.glb`)
    writeFileSync(file, bytes)
    files.push(file)
  }

  // モデル i は、同時に `visible` 個が見えるように、少しずつずらして出す。ずらし幅 = 全体 / (モデル数 - 1 + visible)、出番の長さ = ずらし幅 * visible。
  const step = Math.floor(frames / (modelCount - 1 + visible))
  const span = step * visible
  const w = Math.floor(width / visible)
  const comp = composition<Record<string, never>>({
    width,
    height,
    fps,
    duration: frames,
    background: '#102030',
    render: () => [
      rect({ fill: '#102030' }),
      ...files.map((file, i) => seq(span, model(file, { x: (i % visible) * w, y: height / 4, width: w, height: w, loop: true }), { from: i * step })),
    ],
  })

  const platform = createNodeModelPlatform(limitMiB === undefined ? {} : { memoryLimitBytes: limitMiB * MiB })
  const start = performance.now()
  const assets = await loadAssets(comp, {}, platform)
  const loadedMs = performance.now() - start
  const { canvas, ctx } = createFrameCanvas(comp, {})
  let drawn = 0
  let slowest = 0
  let error: string | undefined
  try {
    for (let f = 0; f < frames; f++) {
      const t = performance.now()
      await prepareFrame(comp, {}, f, assets)
      drawFrame(ctx, comp, {}, f, assets)
      canvas.data() // 書き出しと同じく、1 コマ分の画素を取り出す
      slowest = Math.max(slowest, performance.now() - t)
      drawn++
      if (f % 100 === 0) sample()
    }
  } catch (e) {
    error = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
  } finally {
    await assets.dispose()
    await platform.close?.()
  }
  sample()
  const seconds = (performance.now() - start) / 1000
  console.log(
    JSON.stringify(
      {
        frames: drawn,
        of: frames,
        size: `${width}x${height}`,
        models: modelCount,
        visibleAtOnce: visible,
        perModel: { triangles: weight.triangles, texturePixels: weight.texturePixels, estimatedMiB: Math.round(weight.estimatedBytes / MiB) },
        estimatedVisibleMiB: Math.round(sumModelWeights(Array(visible).fill(weight)).estimatedBytes / MiB),
        limitMiB: limitMiB ?? 'default',
        seconds: Math.round(seconds * 10) / 10,
        framesPerSecond: Math.round((drawn / seconds) * 10) / 10,
        loadAssetsMs: Math.round(loadedMs),
        slowestFrameMs: Math.round(slowest),
        rssStartMiB: Math.round(rssStart / MiB),
        rssPeakMiB: Math.round(rssPeak / MiB),
        heapPeakMiB: Math.round(heapPeak / MiB),
        error,
      },
      null,
      2,
    ),
  )
  if (error) process.exitCode = 1
} finally {
  clearInterval(sampler)
  rmSync(dir, { recursive: true, force: true })
}
