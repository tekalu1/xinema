// 再生機の setProps: 新しい props を読む間に進んだ時計・人の頭出しと一時停止を、差し替えで巻き戻さないこと。
// 音の中身が同じなら鳴らし直さず、動画は描くコマの絵がそろってから描くこと。
// 絵の読み込みは試験の側で止めて放し、時計はコマが進むのを待つので、速さに頼らない。
// Chrome が見つからないときは飛ばす（CI の Linux には入っている）。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createCanvas } from '@napi-rs/canvas'
import { findChrome, runInChrome } from './helpers/chrome.ts'

const SR = 8000

/** モノラル 16 ビットの wav（440 Hz・振幅 0.5）。 */
function wav(seconds: number): Buffer {
  const n = Math.round(seconds * SR)
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + n * 2, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // モノラル
  buf.writeUInt32LE(SR, 24)
  buf.writeUInt32LE(SR * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * 440 * i) / SR)), 44 + i * 2)
  return buf
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema set props</title>
<script type="module">
import { composition, image, seq, sound, video } from '/src/index.ts'
import { browserPlatform, createPlayer } from '/src/browser.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const once = (pl, name) => new Promise((resolve) => { const off = pl.on(name, (f) => { off(); resolve(f) }) })
const makeGate = () => { let release; const promise = new Promise((r) => (release = r)); return { promise, release } }

const starts = []
const origStart = AudioBufferSourceNode.prototype.start
AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
  starts.push({ offset, at: performance.now() / 1000 })
  return origStart.call(this, when, offset, duration)
}

// 絵の読み込みは、門を作った URL だけ止める。動画は、合わせた時刻を覚えるだけの偽物
const gates = new Map()
let movie
const platform = {
  async loadImage(src, signal) {
    await gates.get(src)?.promise
    return browserPlatform.loadImage(src, signal)
  },
  async loadVideo() {
    let tail = Promise.resolve()
    movie = {
      width: 32, height: 32, duration: 60, image: document.createElement('canvas'), at: 0,
      seek(t) { return (tail = tail.then(() => wait(20)).then(() => { movie.at = t })) },
      dispose() {},
    }
    return movie
  },
  loadFont: (f, s) => browserPlatform.loadFont(f, s),
}

const comp = composition({ width: 32, height: 32, fps: 30, duration: (p) => p.length ?? 900, render: (p) => [
  p.movie ? video('/movie.mp4') : null,
  p.img ? image(p.img) : null,
  p.clipped ? seq(600, sound('/song.wav')) : sound('/song.wav', { volume: p.volume ?? 1 }),
].filter(Boolean) })
const actx = new AudioContext()

const open = async (props = {}, options = {}) => {
  starts.length = 0
  const pl = createPlayer(document.body.appendChild(document.createElement('canvas')), comp, props, { platform, audio: actx, ...options })
  await pl.ready
  const drawn = []
  pl.on('frame', (f) => drawn.push({ frame: f, video: movie?.at }))
  return { pl, drawn }
}
const advance = async (pl, n) => { const from = pl.frame; while (pl.frame < from + n) await wait(10) }

let serial = 0
/** 絵の読み込みを止めたまま props を差し替え、during の後で放す。 */
const swap = async (pl, props, during) => {
  const gate = makeGate()
  const img = '/pic.png?' + ++serial
  gates.set(img, gate)
  const done = pl.setProps({ ...props, img })
  await during?.()
  const before = pl.frame
  gate.release()
  await done
  return { before, after: pl.frame, playing: pl.playing, duration: pl.duration }
}
/** 差し替えの後も時計が進むのを見てから止め、描いたコマが戻っていないかを返す。 */
const finish = async ({ pl, drawn }, got) => {
  if (got.playing) await advance(pl, 3)
  const back = drawn.filter((d, i) => i && d.frame < drawn[i - 1].frame).map((d) => d.frame)
  pl.destroy()
  return { ...got, back, starts: starts.map((s) => ({ ...s })) }
}

const result = {}
const run = async (name, fn) => {
  try { result[name] = await fn() } catch (e) { result[name] = { error: String((e && e.stack) || e) } }
}

await run('same', async () => {
  const p = await open()
  p.pl.play()
  await advance(p.pl, 5)
  return finish(p, await swap(p.pl, {}, () => advance(p.pl, 15)))
})

await run('volume', async () => {
  const p = await open()
  p.pl.play()
  await advance(p.pl, 5)
  return finish(p, await swap(p.pl, { volume: 0.5 }, () => advance(p.pl, 15)))
})

await run('longer', async () => {
  const p = await open({ clipped: true })
  p.pl.play()
  await advance(p.pl, 5)
  return finish(p, await swap(p.pl, { clipped: true, length: 1200 }, () => advance(p.pl, 15)))
})

await run('paused', async () => {
  const p = await open()
  p.pl.seek(40)
  return finish(p, await swap(p.pl, {}))
})

await run('seekPlaying', async () => {
  const p = await open()
  p.pl.play()
  await advance(p.pl, 5)
  const got = await swap(p.pl, {}, () => p.pl.seek(300))
  p.drawn.length = 0
  return finish(p, got)
})

await run('seekPaused', async () => {
  const p = await open()
  p.pl.seek(40)
  return finish(p, await swap(p.pl, {}, () => p.pl.seek(300)))
})

await run('pauseDuring', async () => {
  const p = await open()
  p.pl.play()
  await advance(p.pl, 5)
  let pausedAt
  const got = await swap(p.pl, { volume: 0.5 }, async () => {
    await advance(p.pl, 15)
    p.pl.pause()
    pausedAt = p.pl.frame
    starts.length = 0
  })
  await wait(200)
  return finish(p, { ...got, pausedAt, later: p.pl.frame })
})

await run('shorterPaused', async () => {
  const p = await open()
  p.pl.seek(250)
  const got = await swap(p.pl, { length: 100 })
  p.drawn.length = 0
  return finish(p, got)
})

await run('shorterPlaying', async () => {
  const p = await open()
  p.pl.seek(150)
  p.pl.play()
  const ended = once(p.pl, 'ended')
  const got = await swap(p.pl, { length: 100 })
  const end = await ended
  p.drawn.length = 0
  return finish(p, { ...got, playing: false, end, endPlaying: p.pl.playing })
})

await run('shorterLoop', async () => {
  const p = await open({}, { loop: true })
  p.pl.seek(150)
  p.pl.play()
  const got = await swap(p.pl, { length: 100 })
  while (p.pl.frame >= 50) await wait(10)
  p.drawn.length = 0
  return finish(p, got)
})

await run('rate', async () => {
  const p = await open({}, { loop: true, playbackRate: 2 })
  p.pl.play()
  await advance(p.pl, 10)
  const got = await swap(p.pl, {}, () => advance(p.pl, 30))
  return finish(p, { ...got, rate: p.pl.playbackRate })
})

await run('movie', async () => {
  const p = await open({ movie: true })
  p.pl.play()
  await advance(p.pl, 5)
  const got = await swap(p.pl, { movie: true }, () => advance(p.pl, 15))
  await advance(p.pl, 10)
  p.pl.pause()
  const stale = p.drawn.filter((d) => Math.abs(d.video - d.frame / 30) > 1 / 30)
  return finish(p, { ...got, playing: false, stale, count: p.drawn.length })
})

await run('moviePaused', async () => {
  const p = await open({ movie: true })
  p.pl.seek(40)
  await wait(100)
  p.drawn.length = 0
  const got = await swap(p.pl, { movie: true }, () => p.pl.seek(300))
  const last = p.drawn.at(-1)
  p.drawn.length = 0
  return finish(p, { ...got, last })
})

await run('early', async () => {
  const gate = makeGate()
  gates.set('/pic.png?early', gate)
  const pl = createPlayer(document.body.appendChild(document.createElement('canvas')), comp, { movie: true, img: '/pic.png?early' }, { platform, audio: actx })
  let drawn = 0
  pl.on('frame', () => drawn++)
  const done = pl.setProps({ movie: true })
  await pl.ready
  const atReady = drawn
  gate.release()
  await done
  pl.destroy()
  // 描く前にやめても ready は解決する
  const other = createPlayer(document.body.appendChild(document.createElement('canvas')), comp, { img: '/pic.png?never' }, { platform })
  gates.set('/pic.png?never', makeGate())
  other.destroy()
  await other.ready
  return { atReady }
})

await post(result)
</script>`

type Swap = {
  error?: string
  before: number
  after: number
  playing: boolean
  duration: number
  back: number[]
  starts: { offset: number; at: number }[]
}
type Result = {
  same: Swap
  volume: Swap
  longer: Swap
  paused: Swap
  seekPlaying: Swap
  seekPaused: Swap
  pauseDuring: Swap & { pausedAt: number; later: number }
  shorterPaused: Swap
  shorterPlaying: Swap & { end: number; endPlaying: boolean }
  shorterLoop: Swap
  rate: Swap & { rate: number }
  movie: Swap & { stale: { frame: number; video: number }[]; count: number }
  moviePaused: Swap & { last: { frame: number; video: number } }
  early: { error?: string; atReady: number }
}

const chrome = findChrome()
const skip: string | false = chrome || process.env['CI'] ? false : 'Chrome が見つからない'

const png = (() => {
  const c = createCanvas(32, 32)
  c.getContext('2d').fillRect(0, 0, 32, 32)
  return c.toBuffer('image/png')
})()

let ran: Promise<Result> | undefined
const getResult = (): Promise<Result> =>
  (ran ??= runInChrome<Result>(chrome as string, {
    page: PAGE,
    files: { '/pic.png': { type: 'image/png', body: png }, '/song.wav': { type: 'audio/wav', body: wav(40) } },
  }))

after(async () => {
  if (ran) await ran.catch(() => {})
})

const get = async <K extends keyof Result>(name: K): Promise<Result[K]> => {
  const got = (await getResult())[name]
  assert.equal(got.error, undefined, got.error)
  return got
}

test('再生中の setProps は、読む間に進んだ位置から続け、同じ音は鳴らし直さない', { skip, timeout: 90_000 }, async () => {
  const same = await get('same')
  assert.ok(same.after >= same.before, `コマ ${same.before} から ${same.after} へ戻った`)
  assert.deepEqual(same.back, [], '描いたコマが戻った')
  assert.equal(same.playing, true)
  assert.equal(same.starts.length, 1, '同じ音を鳴らし直した')
})

test('音が変わる setProps は、差し替える時点の位置から鳴らし直す', { skip, timeout: 90_000 }, async () => {
  const got = await get('volume')
  assert.ok(got.after >= got.before, `コマ ${got.before} から ${got.after} へ戻った`)
  assert.deepEqual(got.back, [])
  assert.equal(got.starts.length, 2)
  const [first, second] = got.starts as [Swap['starts'][number], Swap['starts'][number]]
  const drift = second.offset - first.offset - (second.at - first.at)
  assert.ok(Math.abs(drift) < 0.1, `鳴らし直した位置が時間の進みと ${drift.toFixed(3)} 秒ずれた`)
})

test('尺だけが変わり音が同じなら、位置も音も続く', { skip, timeout: 90_000 }, async () => {
  const got = await get('longer')
  assert.ok(got.after >= got.before, `コマ ${got.before} から ${got.after} へ戻った`)
  assert.deepEqual(got.back, [])
  assert.equal(got.duration, 1200)
  assert.equal(got.starts.length, 1)
})

test('止まっているときと、読む間の頭出し・一時停止は、人が最後に選んだ位置と状態になる', { skip, timeout: 90_000 }, async () => {
  const paused = await get('paused')
  assert.deepEqual([paused.after, paused.playing, paused.starts.length], [40, false, 0])
  const seeked = await get('seekPaused')
  assert.deepEqual([seeked.after, seeked.playing], [300, false])
  const playing = await get('seekPlaying')
  assert.ok(playing.after >= 300, `頭出しした 300 より前の ${playing.after} へ戻った`)
  assert.equal(playing.playing, true)
  const stopped = await get('pauseDuring')
  assert.deepEqual([stopped.after, stopped.later, stopped.playing], [stopped.pausedAt, stopped.pausedAt, false])
  assert.equal(stopped.starts.length, 0, '止めた後に音が鳴り出した')
})

test('新しい尺の外にいたら最後のコマになる（ループは先頭へ続く）', { skip, timeout: 90_000 }, async () => {
  const paused = await get('shorterPaused')
  assert.deepEqual([paused.after, paused.duration, paused.playing], [99, 100, false])
  const playing = await get('shorterPlaying')
  assert.deepEqual([playing.end, playing.endPlaying], [99, false])
  const loop = await get('shorterLoop')
  assert.equal(loop.playing, true)
})

test('等倍でない再生とループでも、位置は戻らない', { skip, timeout: 90_000 }, async () => {
  const got = await get('rate')
  assert.ok(got.after >= got.before, `コマ ${got.before} から ${got.after} へ戻った`)
  assert.deepEqual(got.back, [])
  assert.deepEqual([got.playing, got.rate, got.starts.length], [true, 2, 0])
})

test('動画の場面は、描くコマの時刻に合った絵で描く', { skip, timeout: 90_000 }, async () => {
  const got = await get('movie')
  assert.ok(got.after >= got.before, `コマ ${got.before} から ${got.after} へ戻った`)
  assert.deepEqual(got.back, [])
  assert.ok(got.count > 3)
  assert.deepEqual(got.stale, [], '描いたコマと動画の時刻がずれた')
  const paused = await get('moviePaused')
  assert.deepEqual(paused.last, { frame: 300, video: 10 })
})

test('最初の 1 枚を描く前に props が替わっても、ready は描いた後に解決する', { skip, timeout: 90_000 }, async () => {
  const early = await get('early')
  assert.ok(early.atReady > 0, '何も描かないうちに ready が解決した')
})
