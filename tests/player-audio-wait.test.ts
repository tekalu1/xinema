// 再生機と音の待ち: 音の取得を最初のコマより先に始め、今のコマの音がそろうまで時計を動かさず、
// 遅れて読めた音は時計の位置から鳴らすこと。取得は試験の側で止めて放すので、速さに頼らない。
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

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema audio wait</title>
<script type="module">
import { composition, image, seq, sound } from '/src/index.ts'
import { browserPlatform, createPlayer } from '/src/browser.ts'
import { createBrowserAudio } from '/src/browser-audio.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const once = (pl, name) => new Promise((resolve) => { const off = pl.on(name, (f) => { off(); resolve(f) }) })
const aborted = (signal) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }))
const makeGate = () => { let release; const promise = new Promise((r) => (release = r)); return { promise, release, requested: 0 } }

// 取得を止めておく URL
const gates = new Map()
const hold = (url) => { const g = makeGate(); gates.set(url, g); return g }
const origFetch = window.fetch.bind(window)
window.fetch = async (u, options) => {
  const g = gates.get(String(u))
  if (g) { g.requested++; await Promise.race([g.promise, aborted(options?.signal)]) }
  return origFetch(u, options)
}

const size = { width: 32, height: 32, fps: 30 }
const newCanvas = () => document.body.appendChild(document.createElement('canvas'))
const result = {}
const run = async (name, fn) => {
  try { result[name] = await fn() } catch (e) { result[name] = { error: String((e && e.stack) || e) } }
}

// 1. 音は最初のコマを待たずに取り始め、遠い絵は始めの音がそろってから読む
await run('order', async () => {
  const near = makeGate()
  const song = hold('/song.wav?order')
  const loads = []
  const platform = {
    async loadImage(src, signal) {
      loads.push(src)
      if (src === '/near.png') await near.promise
      return browserPlatform.loadImage(src, signal)
    },
    loadFont: (f, s) => browserPlatform.loadFont(f, s),
  }
  const comp = composition({ ...size, duration: 600, render: () => [
    seq(30, image('/near.png')),
    seq(30, image('/far.png'), { from: 300 }),
    sound('/song.wav?order'),
  ] })
  const pl = createPlayer(newCanvas(), comp, {}, { platform, audio: new AudioContext() })
  const first = once(pl, 'frame')
  await wait(50)
  const songBeforeFirstFrame = song.requested
  near.release()
  await first
  await wait(200)
  const farWhileAudioPending = loads.includes('/far.png')
  // 音がそろう前に props が差し替わっても（作品の解析が後から届くなど）、同じように待たせる
  await pl.setProps({ v: 1 })
  await wait(200)
  const farAfterNewProps = loads.includes('/far.png')
  song.release()
  await pl.ready
  const farAfterAudio = loads.includes('/far.png')
  pl.destroy()
  return { songBeforeFirstFrame, farWhileAudioPending, farAfterNewProps, farAfterAudio }
})

// 2. 音がそろう前の play() は時計を止めて待つ。待っている間の pause() は取り消し
await run('hold', async () => {
  const song = hold('/song.wav?hold')
  const comp = composition({ ...size, duration: 300, render: () => sound('/song.wav?hold') })
  const pl = createPlayer(newCanvas(), comp, {}, { audio: new AudioContext() })
  const events = []
  for (const name of ['waiting', 'play', 'pause']) pl.on(name, () => events.push(name))
  await once(pl, 'frame')
  pl.play()
  await wait(500)
  const held = { frame: pl.frame, waiting: pl.waiting, playing: pl.playing, events: [...events] }
  pl.pause()
  const paused = { waiting: pl.waiting, playing: pl.playing, events: [...events] }
  events.length = 0
  const started = once(pl, 'play')
  pl.play()
  const startedEvents = [...events]
  song.release()
  const startFrame = await started
  const playing = { waiting: pl.waiting, playing: pl.playing }
  pl.destroy()

  // 待っている間に止めたら、音がそろっても動き出さない
  const again = hold('/song.wav?cancel')
  const other = composition({ ...size, duration: 300, render: () => sound('/song.wav?cancel') })
  const pl2 = createPlayer(newCanvas(), other, {}, { audio: new AudioContext() })
  await once(pl2, 'frame')
  pl2.play()
  pl2.pause()
  again.release()
  await pl2.ready
  await wait(100)
  const cancelled = { frame: pl2.frame, playing: pl2.playing }
  pl2.destroy()
  return { held, paused, startedEvents, startFrame, playing, cancelled }
})

// 3. 描くのが止まっている間に読めた音は、最後に描いたコマではなく時計の位置から鳴らす
await run('stall', async () => {
  const late = hold('/late.wav?stall')
  const starts = []
  const origStart = AudioBufferSourceNode.prototype.start
  AudioBufferSourceNode.prototype.start = function (when, offset, duration) {
    starts.push({ length: this.buffer.duration, delay: when - this.context.currentTime, offset })
    return origStart.call(this, when, offset, duration)
  }
  const comp = composition({ ...size, duration: 900, render: () => [
    sound('/song.wav?stall'),
    seq(855, sound('/late.wav?stall'), { from: 45 }),
  ] })
  const pl = createPlayer(newCanvas(), comp, {}, { audio: new AudioContext() })
  await once(pl, 'frame')
  const raf = window.requestAnimationFrame
  window.requestAnimationFrame = () => 0 // 描くのを止める
  const started = once(pl, 'play')
  pl.play()
  await started
  await wait(2500)
  late.release()
  const isLate = (s) => s.length > 10
  while (!starts.some(isLate)) await wait(20)
  const got = { frame: pl.frame, late: starts.find(isLate) }
  pl.destroy()
  window.requestAnimationFrame = raf
  AudioBufferSourceNode.prototype.start = origStart
  return got
})

// 4. 共有している読み込みは、片方がやめても続き、全部がやめたら中断する。そろったかは今のコマの近くの音で決まる
await run('shared', async () => {
  const ctx = new OfflineAudioContext(2, 48000, 48000)
  const comp = composition({ ...size, duration: 900, render: () => [
    sound('/song.wav?shared'),
    seq(30, sound('/late.wav?shared'), { from: 600 }),
  ] })
  const gates = { song: makeGate(), late: makeGate() }
  const calls = []
  const signals = []
  const load = async (src, signal) => {
    calls.push(src)
    signals.push(signal)
    await Promise.race([src.includes('late') ? gates.late.promise : gates.song.promise, aborted(signal)])
    return (await origFetch(src)).arrayBuffer()
  }
  const cache = new Map()
  const a = new AbortController()
  const b = new AbortController()
  const options = { cache, load, background: true }
  await createBrowserAudio(ctx, comp, {}, { ...options, signal: a.signal })
  const second = await createBrowserAudio(ctx, comp, {}, { ...options, signal: b.signal })
  a.abort()
  const pending = second.ready(0)
  const readyAtStart = second.whenReady(0)
  gates.song.release()
  await readyAtStart
  const got = { pending, near: second.ready(0), far: second.ready(590) }
  gates.late.release()
  await second.done
  got.failures = second.failures.length
  got.calls = calls.length
  got.all = second.ready(590)

  const c = new AbortController()
  gates.song = makeGate()
  signals.length = 0
  await createBrowserAudio(ctx, comp, {}, { load, background: true, cache: new Map(), signal: c.signal })
  c.abort()
  got.abortedWhenNobodyWaits = signals.every((s) => s.aborted)
  return got
})

// 5. wait: false の音は待たない。同じ近さなら、待つ音を先に読む
await run('optional', async () => {
  const ctx = new OfflineAudioContext(2, 48000, 48000)
  const comp = composition({ ...size, duration: 90, render: () => [
    sound('/late.wav?opt', { wait: false }),
    sound('/song.wav?opt'),
  ] })
  const bgm = makeGate()
  const songDecoded = makeGate()
  const decode = ctx.decodeAudioData.bind(ctx)
  ctx.decodeAudioData = (bytes) => decode(bytes).then((b) => { if (b.duration < 10) songDecoded.release(); return b })
  const order = []
  const load = async (src, signal) => {
    order.push(src)
    if (src.includes('late')) await bgm.promise
    return (await origFetch(src)).arrayBuffer()
  }
  const audio = await createBrowserAudio(ctx, comp, {}, { load, background: true, concurrency: 1 })
  // 先に読むのが待つ音でなければ、ここで song は解読されない（試験の時間切れで落ちる）
  await songDecoded.promise
  await wait(0)
  const got = { first: order[0], ready: audio.ready(0) }
  bgm.release()
  await audio.done
  got.failures = audio.failures.length
  return got
})

await post(result)
</script>`

type Failed = { error?: string }
type Result = {
  order: Failed & { songBeforeFirstFrame: number; farWhileAudioPending: boolean; farAfterNewProps: boolean; farAfterAudio: boolean }
  hold: Failed & {
    held: { frame: number; waiting: boolean; playing: boolean; events: string[] }
    paused: { waiting: boolean; playing: boolean; events: string[] }
    startedEvents: string[]
    startFrame: number
    playing: { waiting: boolean; playing: boolean }
    cancelled: { frame: number; playing: boolean }
  }
  stall: Failed & { frame: number; late: { length: number; delay: number; offset: number } }
  optional: Failed & { first: string; ready: boolean; failures: number }
  shared: Failed & { pending: boolean; near: boolean; far: boolean; all: boolean; failures: number; calls: number; abortedWhenNobodyWaits: boolean }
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
    files: {
      '/near.png': { type: 'image/png', body: png },
      '/far.png': { type: 'image/png', body: png },
      '/song.wav': { type: 'audio/wav', body: wav(2) },
      '/late.wav': { type: 'audio/wav', body: wav(40) },
    },
  }))

after(async () => {
  if (ran) await ran.catch(() => {})
})

test('音は最初のコマを待たずに取り始め、遠い絵は始めの音がそろってから読む', { skip, timeout: 90_000 }, async () => {
  const { order } = await getResult()
  assert.equal(order.error, undefined, order.error)
  assert.equal(order.songBeforeFirstFrame, 1, '最初のコマを描くまで音を取り始めない')
  assert.equal(order.farWhileAudioPending, false, '音がそろう前に遠い絵を読み始めた')
  assert.equal(order.farAfterNewProps, false, 'props を差し替えたら、音がそろう前に遠い絵を読み始めた')
  assert.equal(order.farAfterAudio, true, '音がそろった後に遠い絵を読んでいない')
})

test('音がそろう前の play() は時計を止めて待ち、そろったら動き出す', { skip, timeout: 90_000 }, async () => {
  const { hold } = await getResult()
  assert.equal(hold.error, undefined, hold.error)
  assert.deepEqual(hold.held, { frame: 0, waiting: true, playing: true, events: ['waiting'] })
  assert.deepEqual(hold.paused, { waiting: false, playing: false, events: ['waiting', 'pause'] })
  assert.deepEqual(hold.startedEvents, ['waiting'])
  assert.equal(hold.startFrame, 0)
  assert.deepEqual(hold.playing, { waiting: false, playing: true })
  assert.deepEqual(hold.cancelled, { frame: 0, playing: false }, '待っている間に止めたのに動き出した')
})

test('描くのが止まっている間に読めた音は、時計の位置から鳴らす', { skip, timeout: 90_000 }, async () => {
  const { stall } = await getResult()
  assert.equal(stall.error, undefined, stall.error)
  assert.equal(stall.frame, 0, '描くのを止められていない')
  // 音はコマ 45（1.5 秒）から。2.5 秒より後に読めたので、すぐに 1 秒以上先から鳴る
  assert.ok(stall.late.offset > 0.9, `音の頭出しが ${stall.late.offset} 秒（最後に描いたコマから鳴らしている）`)
  assert.ok(Math.abs(stall.late.delay) < 0.001, `遅れて読めた音を ${stall.late.delay} 秒後に鳴らした`)
})

test('wait: false の音は待たず、待つ音を先に読む', { skip, timeout: 90_000 }, async () => {
  const { optional } = await getResult()
  assert.equal(optional.error, undefined, optional.error)
  assert.deepEqual(optional, { first: '/song.wav?opt', ready: true, failures: 0 })
})

test('共有している読み込みは片方がやめても続き、そろったかは今のコマの近くの音で決まる', { skip, timeout: 90_000 }, async () => {
  const { shared } = await getResult()
  assert.equal(shared.error, undefined, shared.error)
  assert.deepEqual(
    shared,
    { pending: false, near: true, far: false, all: true, failures: 0, calls: 2, abortedWhenNobodyWaits: true },
  )
})
