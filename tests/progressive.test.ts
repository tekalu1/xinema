import { test } from 'node:test'
import assert from 'node:assert/strict'
import { composition, image, seq } from '../src/index.ts'
import type { Platform } from '../src/index.ts'
import { loadAssetsProgressively } from '../src/progressive.ts'

const settle = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type Gate = { promise: Promise<void>; open: () => void }
const gate = (): Gate => {
  let open!: () => void
  const promise = new Promise<void>((resolve) => (open = resolve))
  return { promise, open }
}

const makeComp = () =>
  composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 60,
    render: () => [seq(30, image('near.png')), seq(30, image('far.png'), { from: 30 })],
  })

test('段階読み込み: 最初のコマに要る素材から読み、残りは後で読む（進み具合が分かる）', async () => {
  const gates = new Map<string, Gate>()
  const started: string[] = []
  const platform: Platform = {
    loadImage: async (src) => {
      started.push(src)
      const g = gate()
      gates.set(src, g)
      await g.promise
      return { width: 1, height: 1 }
    },
    loadFont: async () => {},
  }
  const store = loadAssetsProgressively(makeComp(), {}, platform, { concurrency: 1, frame: 0 })
  await settle()
  assert.equal(store.progress.total, 2)
  assert.equal(store.settled(0), false)
  gates.get('near.png')!.open()
  await store.whenSettled(0)
  await settle()
  assert.equal(started[0], 'near.png', '最初のコマに要らない素材を先に読んだ')
  assert.deepEqual(store.progress, { loaded: 1, total: 2 })
  gates.get('far.png')!.open()
  await store.done
  assert.deepEqual(store.progress, { loaded: 2, total: 2 })
  await store.dispose()
})

test('段階読み込み: コマを移ると、移った先に近い素材から読む', async () => {
  const gates = new Map<string, Gate>()
  const started: string[] = []
  const platform: Platform = {
    loadImage: async (src) => {
      started.push(src)
      const g = gate()
      gates.set(src, g)
      await g.promise
      return { width: 1, height: 1 }
    },
    loadFont: async () => {},
  }
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 90,
    render: () => [seq(30, image('a.png')), seq(30, image('b.png'), { from: 30 }), seq(30, image('c.png'), { from: 60 })],
  })
  const store = loadAssetsProgressively(comp, {}, platform, { concurrency: 1, frame: 0 })
  await settle()
  assert.deepEqual(started, ['a.png'])
  store.focus(60)
  gates.get('a.png')!.open()
  await settle()
  assert.equal(started[1], 'c.png', '移った先に近い素材を後回しにした')
  await settle()
  gates.get('c.png')!.open()
  await settle()
  gates.get('b.png')!.open()
  await store.done
  await store.dispose()
})

test('段階読み込み: 中断すると読み込みが止まり、待っているコマも解決する', async () => {
  let aborted = false
  const platform: Platform = {
    loadImage: (_src, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(new Error('aborted'))
          },
          { once: true },
        )
      }),
    loadFont: async () => {},
  }
  const store = loadAssetsProgressively(makeComp(), {}, platform, { concurrency: 1, frame: 0 })
  await settle()
  await store.dispose()
  await store.whenSettled(0) // 中断しても待ち続けない
  assert.equal(aborted, true, '中断の合図が下の読み込みに届いていない')
  assert.deepEqual(store.progress, { loaded: 0, total: 2 })
})

test('段階読み込み: 読めない素材は failures に残し、ほかを読み続ける', async () => {
  const platform: Platform = {
    loadImage: async (src) => {
      if (src === 'near.png') throw new Error('404')
      return { width: 1, height: 1 }
    },
    loadFont: async () => {},
  }
  const store = loadAssetsProgressively(makeComp(), {}, platform, { concurrency: 2, frame: 0 })
  await store.whenSettled(0) // 失敗も「そろった」とみなす
  await store.done
  assert.deepEqual(store.failures.map((f) => [f.kind, f.src]), [['image', 'near.png']])
  assert.equal(store.image('far.png')?.width, 1)
  assert.deepEqual(store.progress, { loaded: 2, total: 2 })
  await store.dispose()
})

test('段階読み込み: 関数子 seq の全コマを解決せず、中間だけで出る画像は遅れて読んで差し替える', async () => {
  let evals = 0
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 6000,
    render: () =>
      seq(6000, (f) => {
        evals++
        return image(f === 3000 ? 'mid.png' : 'base.png')
      }),
  })
  const loadedSrcs: string[] = []
  const platform: Platform = {
    loadImage: async (src) => {
      loadedSrcs.push(src)
      return { width: 4, height: 4 }
    },
    loadFont: async () => {},
  }
  const store = loadAssetsProgressively(comp, {}, platform, { concurrency: 2, frame: 0 })
  await store.whenSettled(0)
  await store.done
  // 全 6000 コマではなく先頭・末尾・注目コマの少数回しか解決していない
  assert.ok(evals <= 10, `関数子 seq を ${evals} 回も解決した（全コマ走査になっている）`)
  assert.deepEqual(loadedSrcs, ['base.png'])

  // 中間コマにだけ出る画像は、参照された時点で遅れてキューに入って読み込まれる
  const settled = new Promise<string>((resolve) => {
    const off = store.onSettle((kind, src) => {
      if (kind === 'image' && src === 'mid.png') {
        off()
        resolve(src)
      }
    })
  })
  store.focus(3000)
  assert.equal(store.image('mid.png'), undefined)
  await settled
  assert.equal(store.image('mid.png')?.width, 4)
  assert.equal(store.usesAt(3000, 'image', 'mid.png'), true)
  assert.deepEqual(store.progress, { loaded: 2, total: 2 })
  await store.dispose()
})