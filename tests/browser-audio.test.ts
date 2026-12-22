// ブラウザーの音（Web Audio）の部品を、Chrome headless の OfflineAudioContext で確かめる。
// Chrome が見つからないときは飛ばす（CHROME_PATH で指定もできる）。CI（Linux）には入っている。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findChrome, runInChrome } from './helpers/chrome.ts'

const SR = 48000

/** モノラル 16 ビットの wav（440 Hz・振幅 0.5）。`loudSeconds` 以降は 0。 */
function wav(seconds: number, loudSeconds = seconds): Buffer {
  const n = Math.round(seconds * SR)
  const loud = Math.round(loudSeconds * SR)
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
  for (let i = 0; i < n; i++) {
    const v = i < loud ? Math.round(0.5 * 32767 * Math.sin((2 * Math.PI * 440 * i) / SR)) : 0
    buf.writeInt16LE(v, 44 + i * 2)
  }
  return buf
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>xinema audio</title>
<script type="module">
import { composition, seq, sound, video } from '/src/index.ts'
import { createBrowserAudio } from '/src/browser-audio.ts'
const post = (o) => fetch('/result', { method: 'POST', body: JSON.stringify(o) })
const SR = ${SR}
// 秒の窓ごとの最大の絶対値
const peaks = (data, windows) => windows.map(([a, b]) => {
  let m = 0
  for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) m = Math.max(m, Math.abs(data[i]))
  return m
})
async function run(comp, seconds, windows, drive, channel = 0) {
  const ctx = new OfflineAudioContext(2, Math.round(seconds * SR), SR)
  const audio = await createBrowserAudio(ctx, comp, {})
  drive(audio)
  const buf = await ctx.startRendering()
  return { length: buf.length, peaks: peaks(buf.getChannelData(channel), windows), failures: audio.failures.length }
}
try {
  const base = { width: 8, height: 8, fps: 30 }
  // 1.0〜2.0 秒: 前半（コマ 0〜14）は音量 0、後半は 1。2.0〜2.5 秒: そのまま鳴らす
  const scene = composition({ ...base, duration: 90, render: () => [
    seq(30, sound('/long.wav', { volume: (f) => (f < 15 ? 0 : 1) }), { from: 30 }),
    seq(15, sound('/long.wav'), { from: 60 }),
  ] })
  const out = {}
  out.a = await run(scene, 3, [[0, 0.95], [1.05, 1.45], [1.55, 1.95], [2.05, 2.45], [2.6, 3]], (a) => a.start(0))
  // 1.5 秒（コマ 45）から。途中から始めると、残りだけ鳴る
  out.b = await run(scene, 1.5, [[0.05, 0.45], [0.55, 0.95], [1.05, 1.5]], (a) => a.start(45))
  // 鳴らしている最中に seek: 古い音が残らず、新しい位置から鳴る
  out.c = await run(scene, 1, [[0.05, 0.45], [0.55, 1]], (a) => { a.start(0); a.seek(60) })
  // 止めたら鳴らない。止めたまま seek しても鳴らない
  out.d = await run(scene, 3, [[0, 3]], (a) => { a.start(0); a.stop(); a.seek(30) })
  // loop + trim: 0.25 秒の音を、区間の終わり（2 秒）まで繰り返す
  const looped = composition({ ...base, duration: 60, render: () => sound('/short.wav', { loop: true, trim: [0, 0.2] }) })
  out.e = await run(looped, 2, [[0.05, 0.15], [1.05, 1.15], [1.85, 1.95]], (a) => a.start(0))
  // 読めない音は、ほかを止めない
  const broken = composition({ ...base, duration: 30, render: () => [sound('/missing.wav'), sound('/long.wav')] })
  out.f = await run(broken, 1, [[0.05, 0.9]], (a) => a.start(0))
  // 動画ノードの音: muted（既定 true）では入らず、muted: false で trim・playbackRate・loop が効く
  // step.wav は 0〜0.5 秒が音、0.5〜1.0 秒が無音。
  // trim [0.2, 0.8]（0.2〜0.5 が音 = 0.3 秒、0.5〜0.8 が無音 = 0.3 秒）を 2 倍速にすると、
  // 出力時間では 0.0〜0.15 秒が音、0.15〜0.30 秒が無音（ループなら 0.30〜0.45 秒が音、0.45〜0.60 秒が無音）
  const vidMuted = composition({ ...base, duration: 30, render: () => video('/step.wav') })
  out.vm = await run(vidMuted, 1, [[0, 1]], (a) => a.start(0))
  const vidFast = composition({ ...base, duration: 30, render: () => seq(30, video('/step.wav', { muted: false, trim: [0.2, 0.8], playbackRate: 2 })) })
  out.vf = await run(vidFast, 1, [[0.02, 0.12], [0.18, 0.28], [0.35, 0.95]], (a) => a.start(0))
  const vidLoop = composition({ ...base, duration: 30, render: () => seq(30, video('/step.wav', { muted: false, trim: [0.2, 0.8], playbackRate: 2, loop: true })) })
  out.vl = await run(vidLoop, 1, [[0.02, 0.12], [0.18, 0.28], [0.32, 0.42], [0.48, 0.58]], (a) => a.start(0))
  // 0.5 倍速: 0.2〜0.5 秒（0.3 秒の有音）が 0.6 秒に伸びる。途中（0.3 秒 = コマ 9）から始めると残り 0.3 秒だけ鳴る
  const vidSlow = composition({ ...base, duration: 45, render: () => seq(45, video('/step.wav', { muted: false, trim: [0.2, 0.8], playbackRate: 0.5 })) })
  out.vs = await run(vidSlow, 1.2, [[0.05, 0.25], [0.35, 0.9]], (a) => a.start(9))
  // pan: 前半は左いっぱい、後半は右いっぱい（モノラルの素材は左右に広げてから振る）
  const panned = composition({ ...base, duration: 30, render: () => sound('/long.wav', { pan: (f) => (f < 15 ? -1 : 1) }) })
  const sides = [[0.05, 0.4], [0.6, 0.95]]
  out.pl = await run(panned, 1, sides, (a) => a.start(0), 0)
  out.pr = await run(panned, 1, sides, (a) => a.start(0), 1)
  await post(out)
} catch (e) {
  await post({ error: String(e && e.stack || e) })
}
</script>`

const chrome = findChrome()
const skip: string | false = chrome || process.env['CI'] ? false : 'Chrome が見つからない'

type Run = { length: number; peaks: number[]; failures: number }
type Out = { error?: string } & Record<'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'vm' | 'vf' | 'vl' | 'vs' | 'pl' | 'pr', Run>

test('ブラウザーの音（Web Audio）: 長さ・開始・音量・途中から・seek・停止・ループ・動画の音（速さ）が合う', { skip, timeout: 120_000 }, async () => {
  const got = await runInChrome<Out>(chrome as string, {
    page: PAGE,
    files: {
      '/long.wav': { type: 'audio/wav', body: wav(2) },
      '/short.wav': { type: 'audio/wav', body: wav(0.25) },
      '/step.wav': { type: 'audio/wav', body: wav(1, 0.5) },
    },
  })
  assert.equal(got.error, undefined, got.error)
  const near = (v: number | undefined, want: number, tol = 0.02) => assert.ok(v !== undefined && Math.abs(v - want) <= tol, `${v} が ${want} ± ${tol} でない`)

  // a: 最初から。1.0〜2.0 秒の前半は音量 0、後半は 0.5。2.0〜2.5 秒も 0.5。ほかは無音
  assert.equal(got.a.length, 3 * SR)
  got.a.peaks.forEach((p, i) => near(p, [0, 0, 0.5, 0.5, 0][i] as number))
  // b: 1.5 秒から。最初の音の残り 0.5 秒（後半なので 0.5）、続けて 2 つ目の音、そのあとは無音
  assert.equal(got.b.length, 1.5 * SR)
  got.b.peaks.forEach((p, i) => near(p, [0.5, 0.5, 0][i] as number))
  // c: 鳴らしてから seek(60)。2.0 秒の位置からなので、最初の 0.5 秒だけ鳴る
  got.c.peaks.forEach((p, i) => near(p, [0.5, 0][i] as number))
  // d: 止めたら鳴らない
  near(got.d.peaks[0], 0, 0.0001)
  // e: ループ。0.2 秒の音が 2 秒まで続く
  got.e.peaks.forEach((p) => near(p, 0.5))
  // f: 読めない音があっても、ほかは鳴る。読めなかった数は報告される
  near(got.f.peaks[0], 0.5)
  assert.equal(got.f.failures, 1)
  // vm: video の既定（muted）は鳴らない
  near(got.vm.peaks[0], 0, 0.0001)
  // vf: video muted: false + trim [0.2, 0.8] + 2倍速 → 0〜0.15s 有音、0.15s 以降無音
  got.vf.peaks.forEach((p, i) => near(p, [0.5, 0, 0][i] as number))
  // vl: 2倍速 + loop → 0.3s 周期で有音・無音を繰り返す
  got.vl.peaks.forEach((p, i) => near(p, [0.5, 0, 0.5, 0][i] as number))
  // vs: 0.5倍速の途中（0.3s）から → 残り 0.3s が有音、その後無音
  got.vs.peaks.forEach((p, i) => near(p, [0.5, 0][i] as number))
  // pan: 左いっぱいでは左に左右の和（0.5 + 0.5）、右は無音。右いっぱいはその逆
  got.pl.peaks.forEach((p, i) => near(p, [1, 0][i] as number))
  got.pr.peaks.forEach((p, i) => near(p, [0, 1][i] as number))
})
