import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  collectImageSources,
  composition,
  compositionMeta,
  framesToSeconds,
  group,
  image,
  rect,
  resolveFrame,
  secondsToFrames,
  seq,
  series,
  text,
} from '../src/index.ts'
import type { DrawNode } from '../src/index.ts'

const A = rect({ fill: '#f00' })
const B = rect({ fill: '#0f0' })
const C = rect({ fill: '#00f' })

const fills = (nodes: DrawNode[]) => nodes.map((n) => (n.type === 'rect' ? n.fill : n.type))

test('series: from が順に決まり、duration は合計', () => {
  const s = series([seq(10, A), seq(20, B), seq(5, C)])
  assert.deepEqual(
    s.items.map((i) => i.from),
    [0, 10, 30],
  )
  assert.equal(s.duration, 35)
})

test('series: offset で重ねたり空けたりできる', () => {
  const s = series([seq(10, A), seq(10, B, { offset: -3 }), seq(10, C, { offset: 5 })])
  assert.deepEqual(
    s.items.map((i) => i.from),
    [0, 7, 22],
  )
  assert.equal(s.duration, 32)
})

test('seq: 範囲の中だけ出て、外では消える', () => {
  const comp = composition({ width: 10, height: 10, fps: 30, duration: 20, render: () => seq(5, A, { from: 3 }) })
  const at = (f: number) => fills(resolveFrame(comp, {}, f))
  assert.deepEqual(at(2), [])
  assert.deepEqual(at(3), ['#f00'])
  assert.deepEqual(at(7), ['#f00'])
  assert.deepEqual(at(8), []) // from + duration は含まない
})

test('seq: 中のコマは 0 から数え直される', () => {
  const seen: number[] = []
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 20,
    render: () =>
      seq(5, (f) => {
        seen.push(f)
        return A
      }, { from: 10 }),
  })
  resolveFrame(comp, {}, 10)
  resolveFrame(comp, {}, 12)
  resolveFrame(comp, {}, 14)
  assert.deepEqual(seen, [0, 2, 4])
})

test('seq の入れ子: 内側の from は外側の中のコマで数える', () => {
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 100,
    render: () => seq(50, seq(10, A, { from: 5 }), { from: 20 }),
  })
  const at = (f: number) => fills(resolveFrame(comp, {}, f))
  assert.deepEqual(at(24), [])
  assert.deepEqual(at(25), ['#f00']) // 20 + 5
  assert.deepEqual(at(34), ['#f00'])
  assert.deepEqual(at(35), [])
})

test('series を使った場面: 区間ごとに別の字幕が出る', () => {
  const comp = composition({
    width: 100,
    height: 100,
    fps: 30,
    duration: 30,
    render: () => series([seq(10, text('一', { font: 'f', size: 10 })), seq(20, (f) => text(`二${f}`, { font: 'f', size: 10 }))]),
  })
  const label = (f: number) => {
    const n = resolveFrame(comp, {}, f)[0]
    return n?.type === 'text' ? n.lines[0] : undefined
  }
  assert.equal(label(0), '一')
  assert.equal(label(9), '一')
  assert.equal(label(10), '二0')
  assert.equal(label(29), '二19')
  assert.equal(resolveFrame(comp, {}, 30).length, 0)
})

test('resolveFrame: 下から上の順に並ぶ', () => {
  const comp = composition({ width: 10, height: 10, fps: 30, duration: 1, render: () => [A, B, C] })
  assert.deepEqual(fills(resolveFrame(comp, {}, 0)), ['#f00', '#0f0', '#00f'])
})

test('group: 子の時間は親と同じで、解いた子が入る', () => {
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 20,
    render: () => group([seq(5, A, { from: 2 }), B], { opacity: 0.5 }),
  })
  const at = (f: number) => {
    const g = resolveFrame(comp, {}, f)[0]
    assert.equal(g?.type, 'group')
    return g?.type === 'group' ? fills(g.children as DrawNode[]) : []
  }
  assert.deepEqual(at(0), ['#0f0'])
  assert.deepEqual(at(3), ['#f00', '#0f0'])
  const g = resolveFrame(comp, {}, 3)[0]
  assert.equal(g?.type === 'group' ? g.opacity : undefined, 0.5)
})

test('composition: 長さは props から決められ、不正なら投げる', () => {
  const comp = composition<{ n: number }>({ width: 10, height: 20, fps: 24, duration: (p) => p.n * 2, render: () => A })
  assert.deepEqual(compositionMeta(comp, { n: 5 }), { width: 10, height: 20, fps: 24, durationInFrames: 10 })
  assert.throws(() => compositionMeta(comp, { n: 1.2 }), /整数/)
  assert.throws(() => composition({ width: 0, height: 10, fps: 30, duration: 1, render: () => A }), /width/)
  assert.throws(() => composition({ width: 10, height: 10, fps: 0, duration: 1, render: () => A }), /fps/)
  assert.throws(() => seq(-1, A), /duration/)
})

test('コマと秒の変換', () => {
  assert.equal(framesToSeconds(45, 30), 1.5)
  assert.equal(secondsToFrames(1.5, 30), 45)
  assert.equal(secondsToFrames(0.51, 30), 15)
})

test('collectImageSources: group の中の画像も集める', () => {
  const comp = composition({
    width: 10,
    height: 10,
    fps: 30,
    duration: 4,
    render: () => [image('a.png'), group([image('b.png'), seq(2, image('c.png'), { from: 3 })]), image('a.png')],
  })
  const all = new Set<string>()
  for (let f = 0; f < 4; f++) collectImageSources(resolveFrame(comp, {}, f), all)
  assert.deepEqual([...all].sort(), ['a.png', 'b.png', 'c.png'])
})
