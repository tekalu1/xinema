// 音: 置き方（audioTracks）と、Node での書き出し（ffmpeg でデコード → 混ぜる → AAC）。
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { audioTracks, composition, group, interpolate, rect, resolveFrame, seq, series, sound, text, video } from '../src/index.ts'
import { mixAudio, renderAudio, sampleAt } from '../src/node.ts'
import { aacInputFilterForPcm } from '../src/export-audio.ts'
import { shoot } from './helpers/pixels.ts'
import { audioStreamInfo, extent, ffmpegSkip, ffmpegSync, makeConstant, makeSine, makeStep, peak, tempDir, truePeakDb } from './helpers/audio.ts'

const none = {} as Record<string, never>

describe('audioTracks（置き方）', () => {
  test('seq の中の sound は、区間の始まりに合わせて開始がずれ、区間の終わりで切れる', () => {
    const comp = composition({
      width: 8, height: 8, fps: 30, duration: 300,
      render: () => [sound('bgm.wav'), seq(60, sound('se.wav', { from: 10 }), { from: 100 })],
    })
    const [bgm, se] = audioTracks(comp, none)
    assert.deepEqual([bgm?.src, bgm?.start, bgm?.duration], ['bgm.wav', 0, 300])
    assert.deepEqual([se?.src, se?.start, se?.duration], ['se.wav', 110, 50]) // 区間は 100〜160。その終わりで切れる
  })

  test('series の区間ごとに置いた音は、それぞれの区間の始まりに合う（offset で重なる）', () => {
    const comp = composition({
      width: 8, height: 8, fps: 30, duration: 200,
      render: () => series([seq(90, sound('a.wav')), seq(60, sound('b.wav'), { offset: -10 }), seq(70, (f) => group([rect({ fill: '#000' }), sound('c.wav', { from: f })]))]),
    })
    const t = audioTracks(comp, none)
    assert.deepEqual(t.map((x) => [x.src, x.start, x.duration]), [['a.wav', 0, 90], ['b.wav', 80, 60], ['c.wav', 140, 60]])
  })

  test('入れ子の区間は一番内側の終わりで切れ、場面の長さの外は切る・外れたものは出ない', () => {
    const comp = composition({
      width: 8, height: 8, fps: 30, duration: 100,
      render: () => [
        seq(80, seq(50, sound('in.wav', { from: 5 }), { from: 40 }), { from: 30 }), // 内側は 70〜120 → 場面の 100 で切る
        seq(20, sound('late.wav', { from: 25 }), { from: 10 }), // 区間の外へ出る開始 → 鳴らない
        seq(20, sound('after.wav'), { from: 120 }), // 場面の外
      ],
    })
    const t = audioTracks(comp, none)
    assert.deepEqual(t.map((x) => [x.src, x.start, x.duration]), [['in.wav', 75, 25]])
  })

  test('音量（数・関数）・trim・loop が一覧に入る。音量は鳴り始めから数える', () => {
    const comp = composition({
      width: 8, height: 8, fps: 30, duration: 100,
      render: () => [
        sound('a.wav', { volume: 0.25 }),
        seq(50, sound('b.wav', { volume: (f) => interpolate(f, [0, 10], [0, 1], { extrapolateRight: 'clamp' }), trim: [1, 3], loop: true, from: 20 }), { from: 30 }),
      ],
    })
    const [a, b] = audioTracks(comp, none)
    assert.equal(a?.volume(0), 0.25)
    assert.equal(a?.loop, false)
    assert.deepEqual(a?.trim, { start: 0 })
    assert.equal(b?.start, 50)
    assert.equal(b?.volume(5), 0.5) // 区間の始まりでなく、音の鳴り始め（コマ 50）から数える
    assert.equal(b?.volume(50), 1)
    assert.equal(a?.pan, undefined)
    assert.deepEqual(b?.trim, { start: 1, end: 3 })
    assert.equal(b?.loop, true)
  })

  test('sound は描かない: resolveFrame に出ず、drawFrame は音の無い木と同じ画素', () => {
    const base = [rect({ fill: '#223344' }), text('音', { font: 'sans-serif', size: 40, color: '#fff' })]
    const quiet = composition({ width: 64, height: 64, fps: 30, duration: 30, render: () => base })
    const loud = composition({
      width: 64, height: 64, fps: 30, duration: 30,
      render: () => [sound('x.wav'), ...base.slice(0, 1), seq(30, group([sound('y.wav', { volume: 0.5 }), base[1] as never])), sound('z.wav', { loop: true })],
    })
    assert.deepEqual(resolveFrame(loud, none, 3).map((n) => n.type), ['rect', 'group'])
    assert.equal(resolveFrame(loud, none, 3).some((n) => (n as { type: string }).type === 'sound'), false)
    const a = shoot(quiet, none, 3)
    const b = shoot(loud, none, 3)
    assert.equal(Buffer.compare(Buffer.from(a.data), Buffer.from(b.data)), 0)
  })

  test('壊れた指定は投げる（trim の終わりが始め以下）', () => {
    assert.throws(() => sound('a.wav', { trim: [2, 1] }), /trim/)
    assert.throws(() => sound('a.wav', { trim: [-1, 1] }), /trim/)
  })

  test('video ノードの音: muted（既定 true）では入らず、muted: false で trim・loop・playbackRate が入る', () => {
    const comp = composition({
      width: 8, height: 8, fps: 30, duration: 120,
      render: () => [
        video('muted-default.mp4'),
        video('muted-true.mp4', { muted: true }),
        seq(60, video('unmuted.mp4', { muted: false, trim: [0.5, 2], loop: true, playbackRate: 1.5 }), { from: 30 }),
      ],
    })
    const tracks = audioTracks(comp, none)
    assert.equal(tracks.length, 1)
    assert.equal(tracks[0]?.src, 'unmuted.mp4')
    assert.equal(tracks[0]?.start, 30)
    assert.equal(tracks[0]?.duration, 60)
    assert.deepEqual(tracks[0]?.trim, { start: 0.5, end: 2 })
    assert.equal(tracks[0]?.loop, true)
    assert.equal(tracks[0]?.playbackRate, 1.5)
    assert.equal(tracks[0]?.volume(0), 1)
  })
})

describe('mixAudio / renderAudio（Node・ffmpeg）', { skip: ffmpegSkip }, () => {
  const SR = 48000
  let dir: string
  let cleanup: () => Promise<void>
  let sine1: string // 440 Hz・振幅 0.5・1 秒
  let sine2: string // 880 Hz・振幅 0.25・1 秒
  let dc: string // 一定 0.5・30 秒（SR）
  before(async () => {
    ;({ dir, cleanup } = await tempDir())
    sine1 = join(dir, 'sine1.wav')
    sine2 = join(dir, 'sine2.wav')
    dc = join(dir, 'dc.wav')
    makeSine(sine1, { seconds: 1, sampleRate: SR, frequency: 440, amplitude: 0.5 })
    makeSine(sine2, { seconds: 1, sampleRate: SR, frequency: 880, amplitude: 0.25 })
    makeConstant(dc, { seconds: 30, sampleRate: SR, value: 0.5 })
  })
  after(async () => cleanup?.())

  const scene = (render: () => never, o: { fps?: number; duration?: number } = {}) =>
    composition({ width: 8, height: 8, fps: o.fps ?? 30, duration: o.duration ?? 90, render })

  test('音の無い場面は、場面の長さちょうどの無音', async () => {
    const m = await mixAudio(scene(() => rect({ fill: '#000' }) as never), none, { sampleRate: SR })
    assert.equal(m.length, 3 * SR)
    assert.equal(m.samples.length, 3 * SR * 2)
    assert.equal(peak(m.samples, 0, m.length), 0)
  })

  test('音 1 つ: 置いた位置だけ鳴り、長さと振幅が合う', async () => {
    const m = await mixAudio(scene(() => seq(30, sound(sine1), { from: 30 }) as never), none, { sampleRate: SR })
    assert.equal(m.length, 3 * SR)
    assert.equal(peak(m.samples, 0, SR - 1), 0) // 手前は無音
    assert.equal(peak(m.samples, 2 * SR + 1, 3 * SR), 0) // 後ろも無音
    const p = peak(m.samples, SR, 2 * SR)
    assert.ok(p > 0.49 && p < 0.51, `振幅 ${p}`)
    const first = extent(m.samples)?.first as number // 正弦波は 0 から始まるので、音の頭の 1〜2 サンプルは 0 に近い
    assert.ok(first >= SR && first <= SR + 2, `最初の音のサンプル ${first}`)
  })

  test('音を 2 つ重ねると、重なったところは和になる（振幅 0.5 + 0.25）', async () => {
    const m = await mixAudio(scene(() => [sound(sine1), seq(30, sound(sine2), { from: 15 })] as never), none, { sampleRate: SR })
    const alone = peak(m.samples, 0, SR / 2 - 1) // 0〜0.5 秒は 1 つ目だけ
    assert.ok(alone > 0.49 && alone < 0.51, `${alone}`)
    const both = peak(m.samples, SR / 2, SR) // 重なる 0.5〜1 秒
    assert.ok(both > 0.6 && both <= 0.76, `${both}`) // 440 と 880 の山が重なる所があるので 0.5 を超え、0.75 以下
    const second = peak(m.samples, SR, 1.5 * SR - 1) // 1.0〜1.5 秒は 2 つ目だけ
    assert.ok(second > 0.24 && second < 0.26, `${second}`)
    assert.equal(peak(m.samples, 1.5 * SR + 1, 3 * SR), 0)
  })

  test('seq の中に置いた音は、区間の始まりに合わせてずれ、区間の外では鳴らない', async () => {
    // 区間は 1.0〜2.0 秒。その中の 0.5 秒から鳴らす 1 秒の音は、区間の終わり（2.0 秒）で切れる
    const m = await mixAudio(scene(() => seq(30, sound(dc, { from: 15 }), { from: 30 }) as never), none, { sampleRate: SR })
    const e = extent(m.samples)
    assert.deepEqual(e, { first: 1.5 * SR, last: 2 * SR - 1 })
    assert.equal(m.samples[(1.5 * SR) * 2], 0.5)
  })

  test('音量の関数が効く（前半 0・後半 1 なら前半はほぼ無音。切り替えはコマの間を直線でつなぐ）', async () => {
    const volume = (f: number) => (f < 15 ? 0 : 1)
    const m = await mixAudio(scene(() => sound(dc, { volume }) as never, { duration: 30 }), none, { sampleRate: SR })
    const half = SR / 2 // 0.5 秒 = コマ 15
    assert.equal(peak(m.samples, 0, half - SR / 30), 0) // コマ 14 までは 0
    // コマ 14 → 15 の間は 0 → 1 の直線（ぷつっと跳ばない）
    const mid = m.samples[(half - SR / 60) * 2] as number
    assert.ok(mid > 0.2 && mid < 0.3, `途中の値 ${mid}（0.25 付近のはず）`)
    for (let i = half - SR / 30 + 1; i < half; i++) {
      assert.ok(Math.abs((m.samples[i * 2] as number) - (m.samples[(i - 1) * 2] as number)) < 0.5 / (SR / 30) * 1.01, '1 サンプルの飛びが大きい')
    }
    assert.equal(peak(m.samples, half + 1, SR), 0.5)
  })

  test('interpolate で作ったフェードアウトが掛かる', async () => {
    const volume = (f: number) => interpolate(f, [0, 30], [1, 0], { extrapolateRight: 'clamp' })
    const m = await mixAudio(scene(() => sound(dc, { volume }) as never, { duration: 30 }), none, { sampleRate: SR })
    assert.ok(Math.abs((m.samples[0] as number) - 0.5) < 1e-6)
    assert.ok(Math.abs((m.samples[(SR / 2) * 2] as number) - 0.25) < 1e-3) // 中間
    assert.ok((m.samples[(SR - 1) * 2] as number) < 0.001)
  })

  test('trim と loop: 使う範囲だけ、区間の終わりまで繰り返す', async () => {
    const step = join(dir, 'step.wav') // 先頭 0.5 秒だけ 0.5、あとの 0.5 秒は 0
    makeStep(step, { seconds: 1, loud: 0.5, sampleRate: SR, value: 0.5 })
    // trim [0.25, 0.75] → 0.25 秒の 0.5 と 0.25 秒の 0。ループで 3 周期（1.5 秒）
    const m = await mixAudio(scene(() => sound(step, { trim: [0.25, 0.75], loop: true }) as never, { duration: 45 }), none, { sampleRate: SR })
    assert.equal(m.length, 1.5 * SR)
    const at = (s: number) => m.samples[Math.round(s * SR) * 2] as number
    assert.equal(at(0.1), 0.5)
    assert.equal(at(0.4), 0)
    assert.equal(at(0.6), 0.5) // 2 周目の頭
    assert.equal(at(1.1), 0.5) // 3 周目の頭
    assert.equal(at(1.4), 0)
    // ループなしなら 1 回で終わる
    const once = await mixAudio(scene(() => sound(step, { trim: [0.25, 0.75] }) as never, { duration: 45 }), none, { sampleRate: SR })
    assert.deepEqual(extent(once.samples), { first: 0, last: 0.25 * SR - 1 })
  })

  test('コマと秒の端数: 30 秒の場面の終わりまで、音が 1 サンプルもずれない', async () => {
    // 30fps・44100 Hz（1 コマ 1470 サンプルで割り切れる）と、29.97fps・48000/44100 Hz（割り切れない）
    for (const [fps, sr] of [[30, 44100], [30, 48000], [29.97, 44100], [29.97, 48000], [24, 44100]] as const) {
      const file = join(dir, `dc-${sr}.wav`)
      makeConstant(file, { seconds: 31, sampleRate: sr, value: 0.5 })
      const total = Math.round(30 * fps) // 30 秒ぶんのコマ
      const from = Math.round(total / 3)
      const m = await mixAudio(
        composition({ width: 8, height: 8, fps, duration: total, render: () => [sound(file, { from }), sound(file, { from: 0, volume: 0 })] as never }),
        none,
        { sampleRate: sr },
      )
      assert.equal(m.length, sampleAt(total, sr, fps), `fps ${fps} / ${sr} Hz: 長さ`)
      const e = extent(m.samples)
      // 最初のサンプルは、場面の先頭から数えて丸めた位置。終わりは場面の最後のサンプルちょうど
      assert.equal(e?.first, sampleAt(from, sr, fps), `fps ${fps} / ${sr} Hz: 開始`)
      assert.equal(e?.last, m.length - 1, `fps ${fps} / ${sr} Hz: 終わり`)
    }
  })

  test('range: 場面の一部だけを混ぜる（長さは範囲、位置は場面のまま）', async () => {
    const comp = scene(() => seq(30, sound(dc), { from: 30 }) as never)
    const part = await mixAudio(comp, none, { sampleRate: SR, range: [45, 75] })
    assert.equal(part.length, SR)
    assert.deepEqual(extent(part.samples), { first: 0, last: SR / 2 - 1 }) // 45〜60 コマが音。60 から先は区間の外
    await assert.rejects(mixAudio(comp, none, { sampleRate: SR, range: [10, 91] }), /range/)
  })

  test('renderAudio: AAC（m4a）に書く。長さと振幅が合い、一時ファイルが残らない', async () => {
    const out = join(dir, 'out.m4a')
    const comp = scene(() => [sound(sine1, { from: 30 }), sound(sine2, { from: 30 })] as never, { duration: 90 })
    await renderAudio(comp, none, { out, sampleRate: SR })
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels:format=duration', '-of', 'json', out], { encoding: 'utf8' })
    const info = JSON.parse(probe.stdout) as { streams: { codec_name: string; sample_rate: string; channels: number }[]; format: { duration: string } }
    assert.equal(info.streams[0]?.codec_name, 'aac')
    assert.equal(info.streams[0]?.sample_rate, String(SR))
    assert.ok(Math.abs(Number(info.format.duration) - 3) < 0.05, `長さ ${info.format.duration}`)
    // もう一度 PCM に戻して、鳴っているところが合う
    const back = join(dir, 'back.wav')
    ffmpegSync(['-i', out, '-c:a', 'pcm_f32le', back])
    const m = await mixAudio(composition({ width: 8, height: 8, fps: 30, duration: 90, render: () => sound(back) as never }), none, { sampleRate: SR })
    assert.ok(peak(m.samples, 0, SR - 2000) < 0.01, '手前が無音でない')
    const p = peak(m.samples, SR + 2000, 2 * SR - 2000)
    assert.ok(p > 0.6 && p < 0.9, `重ねた音の振幅 ${p}`)
    const { readdirSync } = await import('node:fs')
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.part')), [])
  })

  test('renderAudio: 上限に届かない音にはピークのフィルターを付けない', async () => {
    const quiet = await mixAudio(scene(() => sound(dc) as never), none, { sampleRate: SR })
    assert.equal(await aacInputFilterForPcm(quiet), undefined)

    const loudFile = join(dir, 'loud-dc.wav')
    makeConstant(loudFile, { seconds: 1, sampleRate: SR, value: 1.2 })
    const loud = await mixAudio(scene(() => sound(loudFile) as never), none, { sampleRate: SR })
    assert.notEqual(await aacInputFilterForPcm(loud), undefined)
  })

  test('renderAudio: 真のピークは 0 dBFS 以下、ビットレートは 256 kbps 前後', async () => {
    const noise = join(dir, 'noise.wav')
    ffmpegSync(['-f', 'lavfi', '-i', 'anoisesrc=color=white:duration=2:sample_rate=48000:seed=42,pan=stereo|c0=c0|c1=c0', '-c:a', 'pcm_f32le', noise])
    const out = join(dir, 'noise.m4a')
    await renderAudio(scene(() => sound(noise) as never, { duration: 60 }), none, { out, sampleRate: SR })
    assert.ok(truePeakDb(out) <= 0, `true peak ${truePeakDb(out)} dBFS`)
    const stream = audioStreamInfo(out)
    assert.equal(stream.codecName, 'aac')
    assert.ok((stream.bitRate ?? 0) > 240_000, `bitrate ${stream.bitRate}`)
  })

  test('renderAudio: 0.1 秒の音と完全な無音でも書き出せる', async () => {
    const short = join(dir, 'short-tone.wav')
    makeSine(short, { seconds: 0.1, sampleRate: SR, frequency: 440, amplitude: 0.5 })
    const shortOut = join(dir, 'short-tone.m4a')
    await renderAudio(scene(() => sound(short) as never, { duration: 3 }), none, { out: shortOut, sampleRate: SR })
    const shortInfo = audioStreamInfo(shortOut)
    assert.equal(shortInfo.codecName, 'aac')
    assert.ok((shortInfo.duration ?? 0) > 0)

    const silentOut = join(dir, 'silent.m4a')
    await renderAudio(scene(() => rect({ fill: '#000' }) as never, { duration: 30 }), none, { out: silentOut, sampleRate: SR })
    const silentInfo = audioStreamInfo(silentOut)
    assert.equal(silentInfo.codecName, 'aac')
    assert.ok(Math.abs((silentInfo.duration ?? 0) - 1) < 0.1, `silent duration ${silentInfo.duration}`)
  })

  test('読めない音は書き出しを止める（黙って無音にしない）', async () => {
    await assert.rejects(mixAudio(scene(() => sound(join(dir, 'ない.wav')) as never), none, { sampleRate: SR }), /ffmpeg/)
  })

  test('video ノードの音: muted は無音、muted: false で trim・loop・playbackRate が映像と同じ規則で効く', async () => {
    // 0.0〜0.5 秒が振幅 0.5、0.5〜1.0 秒が無音のステップ音を持つ mp4 を作る
    const stepWav = join(dir, 'vid-step.wav')
    const avMp4 = join(dir, 'vid-step.mp4')
    makeStep(stepWav, { seconds: 1, loud: 0.5, sampleRate: SR, value: 0.5 })
    ffmpegSync([
      '-f', 'lavfi', '-i', 'color=c=black:s=16x16:r=10:d=1',
      '-i', stepWav,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'pcm_s16le', '-movflags', '+faststart',
      // mov コンテナは非圧縮 PCM をそのまま持てるので、AAC 遅延無しでサンプル位置を厳密に見られる
      avMp4.replace(/\.mp4$/, '.mov'),
    ])
    const avMov = avMp4.replace(/\.mp4$/, '.mov')

    // muted（既定 true）と明示 true は無音
    const muted = await mixAudio(scene(() => [video(avMov), video(avMov, { muted: true })] as never, { duration: 30 }), none, { sampleRate: SR })
    assert.equal(peak(muted.samples, 0, muted.length), 0)

    // trim [0.2, 0.8]（0.3 秒有音 + 0.3 秒無音）を 2 倍速・開始 15 コマ（0.5 秒）→ 0.50〜0.65 秒有音、0.65 秒以降無音
    const fast = await mixAudio(
      scene(() => seq(30, video(avMov, { muted: false, trim: [0.2, 0.8], playbackRate: 2 }), { from: 15 }) as never, { duration: 60 }),
      none,
      { sampleRate: SR },
    )
    assert.equal(peak(fast.samples, 0, Math.round(0.49 * SR)), 0)
    assert.ok(peak(fast.samples, Math.round(0.51 * SR), Math.round(0.64 * SR)) > 0.45)
    assert.ok(peak(fast.samples, Math.round(0.66 * SR), Math.round(1.9 * SR)) < 0.01)

    // 同じ条件に loop: true → 0.3 秒周期（0.00〜0.15 有音、0.15〜0.30 無音、0.30〜0.45 有音、0.45〜0.60 無音）
    const looped = await mixAudio(
      scene(() => seq(30, video(avMov, { muted: false, trim: [0.2, 0.8], playbackRate: 2, loop: true })) as never, { duration: 30 }),
      none,
      { sampleRate: SR },
    )
    assert.ok(peak(looped.samples, Math.round(0.02 * SR), Math.round(0.13 * SR)) > 0.45)
    assert.ok(peak(looped.samples, Math.round(0.17 * SR), Math.round(0.28 * SR)) < 0.01)
    assert.ok(peak(looped.samples, Math.round(0.32 * SR), Math.round(0.43 * SR)) > 0.45)
    assert.ok(peak(looped.samples, Math.round(0.47 * SR), Math.round(0.58 * SR)) < 0.01)

    // 0.5 倍速: 0.3 秒の有音が 0.6 秒に伸びる
    const slow = await mixAudio(
      scene(() => seq(45, video(avMov, { muted: false, trim: [0.2, 0.8], playbackRate: 0.5 })) as never, { duration: 45 }),
      none,
      { sampleRate: SR },
    )
    assert.ok(peak(slow.samples, Math.round(0.05 * SR), Math.round(0.55 * SR)) > 0.45)
    assert.ok(peak(slow.samples, Math.round(0.65 * SR), Math.round(1.4 * SR)) < 0.01)
  })
})

describe('pan（左右）の書き出し', { skip: ffmpegSkip }, () => {
  test('左右の位置は Web Audio の StereoPannerNode と同じ計算で混ぜ、-1〜1 に丸める', async () => {
    const temp = await tempDir()
    try {
      const src = join(temp.dir, 'dc.wav')
      // 左右とも 0.25 の一定の値
      makeConstant(src, { seconds: 1, sampleRate: 48000, value: 0.25 })
      const mixed = async (pan?: (f: number) => number) => {
        const comp = composition({ width: 8, height: 8, fps: 30, duration: 30, render: () => sound(src, pan ? { pan } : {}) })
        const { samples } = await mixAudio(comp, none, {})
        return [samples[2000] as number, samples[2001] as number] as const
      }
      const close = (got: readonly [number, number], want: readonly [number, number]) => {
        for (const c of [0, 1] as const) assert.ok(Math.abs(got[c] - want[c]) < 1e-4, `${got} が ${want} でない`)
      }
      close(await mixed(), [0.25, 0.25])
      close(await mixed(() => 0), [0.25, 0.25])
      close(await mixed(() => -1), [0.5, 0])
      close(await mixed(() => 1), [0, 0.5])
      close(await mixed(() => 5), [0, 0.5])
      close(await mixed(() => Number.NaN), [0.25, 0.25])
      close(await mixed(() => 0.5), [0.25 * Math.SQRT1_2, 0.25 * (1 + Math.SQRT1_2)])
    } finally {
      await temp.cleanup()
    }
  })
})
