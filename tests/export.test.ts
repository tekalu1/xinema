// 書き出し（renderVideo・joinChunks）の試験。ffmpeg・ffprobe が無い環境では飛ばす。
// 場面は小さく短く（160×90・数十コマ）。音は ffmpeg の sine で試験の中で作る。
import { test } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composition, rect, text, seq, image, sound, video } from '../src/index.ts'
import { loadAssets, nodePlatform, prepareFrame, renderAudio, renderVideo, joinChunks } from '../src/node.ts'
import { activeFfmpegProcesses } from '../src/video-node.ts'
import { createServer } from 'node:http'
import { shoot } from './helpers/pixels.ts'
import { isBlue, isGreen, isRed, makeColorVideo } from './helpers/video.ts'
import { audioPacketSizes, audioStreamInfo } from './helpers/audio.ts'

const haveFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 && spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !haveFfmpeg && 'ffmpeg が無い' }, fn)

const FPS = 30
const DUR = 45

function smallComp() {
  return composition({
    width: 160,
    height: 90,
    fps: FPS,
    duration: DUR,
    background: '#101828',
    render: () => [
      seq(DUR, (f) => rect({ fill: '#3b82f6', x: 10 + f, y: 10, width: 40, height: 40, radius: 6 })),
      seq(DUR, () => text(['hi'], { font: 'sans-serif', size: 20, x: 80, y: 70 })),
    ],
  })
}

function probe(file: string) {
  const json = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=index,codec_type,width,height,nb_frames,duration,bit_rate', '-show_entries', 'format=duration', '-of', 'json', file], { encoding: 'utf8' })
  return JSON.parse(json) as { streams: { codec_type: string; width?: number; height?: number; nb_frames?: string; duration?: string; bit_rate?: string }[]; format: { duration: string } }
}

function videoInfo(file: string) {
  const p = probe(file)
  const v = p.streams.find((s) => s.codec_type === 'video')!
  return { width: v.width!, height: v.height!, frames: Number(v.nb_frames), duration: Number(p.format.duration), streams: p.streams }
}

function tmpdirPath() {
  return mkdtempSync(join(tmpdir(), 'xinema-export-'))
}

t('先読みの画素と通常描画を順番に渡し、失敗・中止では出力を残さない', async () => {
  const dir = tmpdirPath()
  try {
    const out = join(dir, 'frames.mp4')
    const comp = smallComp()
    const options = { out, range: [3, 9], encoder: 'x264' } as const
    await renderVideo(comp, {}, options)
    const original = readFileSync(out)
    const seen: number[] = []
    await renderVideo(comp, {}, { ...options, framePixels(f) {
      seen.push(f)
      return f % 2 ? Promise.resolve(new Uint8Array(shoot(comp, {}, f).data)) : undefined
    } })
    assert.deepEqual(seen, [3, 4, 5, 6, 7, 8])
    assert.deepEqual(readFileSync(out), original)
    rmSync(out)
    await assert.rejects(renderVideo(comp, {}, { ...options, framePixels: async () => new Uint8Array(1) }), /RGBA/)
    const stop = new AbortController()
    await assert.rejects(renderVideo(comp, {}, { ...options, signal: stop.signal, framePixels() {
      stop.abort()
      return new Promise<Uint8Array>(() => {})
    } }), { name: 'AbortError' })
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('書き出し中にも先読み済みの画素を回収できる', async () => {
  setFlagsFromString('--expose-gc')
  const collect: () => void = runInNewContext('gc')
  const dir = tmpdirPath()
  try {
    const frames: WeakRef<Uint8Array>[] = []
    await renderVideo(smallComp(), {}, {
      out: join(dir, 'frames.mp4'), range: [0, 12], encoder: 'x264',
      async framePixels(f) {
        if (f === 10) {
          await new Promise<void>(resolve => setImmediate(resolve))
          collect()
          assert.ok(frames.some(ref => !ref.deref()))
        }
        const pixels = new Uint8Array(160 * 90 * 4)
        frames.push(new WeakRef(pixels))
        return pixels
      },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('mp4 ができる（コマ数・大きさ・長さが正しい）', async () => {
  const dir = tmpdirPath()
  try {
    const out = join(dir, 'a.mp4')
    let last = 0
    await renderVideo(smallComp(), {}, { out, encoder: 'x264', onProgress: (d, total) => (last = d / total) })
    assert.equal(last, 1)
    const info = videoInfo(out)
    assert.equal(info.width, 160)
    assert.equal(info.height, 90)
    assert.equal(info.frames, DUR)
    assert.ok(Math.abs(info.duration - DUR / FPS) < 0.1, `duration ${info.duration}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('途中で止めると out は作られず、前からある out は壊れない', async () => {
  const dir = tmpdirPath()
  try {
    const out = join(dir, 'b.mp4')
    const before = Buffer.from('keep me')
    writeFileSync(out, before)
    const ac = new AbortController()
    const p = renderVideo(smallComp(), {}, {
      out,
      encoder: 'x264',
      signal: ac.signal,
      onProgress: (d) => {
        if (d === 3) ac.abort()
      },
    })
    await assert.rejects(p, (e: Error) => e.name === 'AbortError')
    assert.deepEqual(readFileSync(out), before)

    // out が無い場合も作られない
    const out2 = join(dir, 'c.mp4')
    const ac2 = new AbortController()
    ac2.abort()
    await assert.rejects(renderVideo(smallComp(), {}, { out: out2, encoder: 'x264', signal: ac2.signal }), (e: Error) => e.name === 'AbortError')
    assert.equal(existsSync(out2), false)
    // 一時ファイルが残っていない
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('.xinema-')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('始めた直後に止める（素材を読む前）: AbortError で返り、out も一時ファイルも残らない', async () => {
  const dir = tmpdirPath()
  try {
    const out = join(dir, 'early.mp4')
    const ac = new AbortController()
    const p = renderVideo(smallComp(), {}, { out, encoder: 'x264', signal: ac.signal })
    ac.abort()
    await assert.rejects(p, (e: Error) => e.name === 'AbortError')
    assert.equal(existsSync(out), false)
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('.xinema-')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('range と audio は一緒に渡せない', async () => {
  const dir = tmpdirPath()
  try {
    await assert.rejects(renderVideo(smallComp(), {}, { out: join(dir, 'x.mp4'), encoder: 'x264', range: [0, 10], audio: 'a.wav' }), /range と audio/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('音が映像より短くても、映像は最後まで残る', async () => {
  const dir = tmpdirPath()
  try {
    const wav = join(dir, 'short.wav')
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', wav])
    const out = join(dir, 'av-short.mp4')
    await renderVideo(smallComp(), {}, { out, encoder: 'x264', audio: wav })
    const info = videoInfo(out)
    assert.equal(info.frames, DUR)
    // ファイルの長さも音の流れの長さも、映像の長さ ±1 コマに収まる
    const audio = info.streams.find((s) => s.codec_type === 'audio')!
    assert.ok(Math.abs(info.duration - DUR / FPS) <= 1 / FPS, `duration ${info.duration}`)
    assert.ok(Math.abs(Number(audio.duration) - DUR / FPS) <= 1 / FPS, `audio duration ${audio.duration}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('range を分けて joinChunks すると、一括と同じコマ数・長さ', async () => {
  const dir = tmpdirPath()
  try {
    const whole = join(dir, 'whole.mp4')
    const c1 = join(dir, 'c1.mp4')
    const c2 = join(dir, 'c2.mp4')
    const joined = join(dir, 'joined.mp4')
    await renderVideo(smallComp(), {}, { out: whole, encoder: 'x264' })
    await renderVideo(smallComp(), {}, { out: c1, encoder: 'x264', range: [0, 20] })
    await renderVideo(smallComp(), {}, { out: c2, encoder: 'x264', range: [20, DUR] })
    await joinChunks([c1, c2], joined)
    const a = videoInfo(whole)
    const b = videoInfo(joined)
    assert.equal(b.frames, a.frames)
    assert.ok(Math.abs(b.duration - a.duration) < 0.1, `${b.duration} vs ${a.duration}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('audio を渡すと音の流れが 1 本入る', async () => {
  const dir = tmpdirPath()
  try {
    const wav = join(dir, 'tone.wav')
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', wav])
    const out = join(dir, 'av.mp4')
    await renderVideo(smallComp(), {}, { out, encoder: 'x264', audio: wav })
    const p = probe(out)
    assert.equal(p.streams.filter((s) => s.codec_type === 'audio').length, 1)
    assert.equal(p.streams.filter((s) => s.codec_type === 'video').length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 1×1 の PNG。画像ノードの素材として、遅れて返す試験用サーバーが返す
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

type SlowServer = { url: string; close: () => Promise<void> }

/** `delayMs` 遅れて画像を返す試験用の HTTP サーバー。 */
async function slowImageServer(delayMs: number): Promise<SlowServer> {
  const server = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(PNG_1PX)
    }, delayMs)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/bg.png`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

function imageComp(bg: string) {
  return composition({
    width: 160,
    height: 90,
    fps: FPS,
    duration: 20,
    render: () => [seq(20, () => image(bg))],
  })
}

t('素材の読み込みの途中で止める: AbortError で返り、落ちない・残らない', async () => {
  const dir = tmpdirPath()
  const srv = await slowImageServer(1000)
  try {
    const out = join(dir, 'slow.mp4')
    const ac = new AbortController()
    const p = renderVideo(imageComp(srv.url), {}, { out, encoder: 'x264', signal: ac.signal })
    setTimeout(() => ac.abort(), 300)
    await assert.rejects(p, (e: Error) => e.name === 'AbortError')
    assert.equal(existsSync(out), false)
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('.xinema-')).length, 0)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

t('素材の読み込みのあと ffmpeg がすぐ失敗しても、エラーで返り落ちない', async () => {
  const dir = tmpdirPath()
  const srv = await slowImageServer(500)
  try {
    const out = join(dir, 'noaudio.mp4')
    // audio に無いファイルを渡すと ffmpeg は起動直後に終わる。書き込み側のエラーで返ること（プロセスは落ちない）
    await assert.rejects(renderVideo(imageComp(srv.url), {}, { out, encoder: 'x264', audio: join(dir, 'missing.wav') }))
    assert.equal(existsSync(out), false)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const haveNvenc = haveFfmpeg && spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1', '-c:v', 'h264_nvenc', '-f', 'null', '-'], { stdio: 'ignore' }).status === 0

test('nvenc で書き出せる（使えない環境では飛ばす）', { skip: !haveNvenc && 'NVENC が無い' }, async () => {
  const dir = tmpdirPath()
  try {
    const out = join(dir, 'nv.mp4')
    await renderVideo(smallComp(), {}, { out, encoder: 'nvenc' })
    assert.equal(videoInfo(out).frames, DUR)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('音を置いた場面を renderVideo だけで書き出すと、音が 1 本入り長さが合い、一時ファイルが残らない', async () => {
  const dir = tmpdirPath()
  try {
    const wav = join(dir, 'bgm.wav')
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6', wav])
    const comp = composition({
      width: 160,
      height: 90,
      fps: FPS,
      duration: DUR,
      background: '#101828',
      render: () => [
        seq(DUR, (f) => rect({ fill: '#3b82f6', x: 10 + f, y: 10, width: 40, height: 40 })),
        seq(DUR, sound(wav)),
      ],
    })
    const out = join(dir, 'auto-audio.mp4')
    await renderVideo(comp, {}, { out, encoder: 'x264' })
    const info = videoInfo(out)
    assert.equal(info.frames, DUR)
    const audios = info.streams.filter((s) => s.codec_type === 'audio')
    assert.equal(audios.length, 1)
    assert.ok(Math.abs(info.duration - DUR / FPS) <= 1 / FPS, `format.duration ${info.duration}`)
    assert.ok(Math.abs(Number(audios[0]?.duration) - DUR / FPS) <= 1 / FPS, `audio.duration ${audios[0]?.duration}`)
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('.xinema-') || n.endsWith('.part')).length, 0)

    // audio: false で音を入れない
    const mutedOut = join(dir, 'muted.mp4')
    await renderVideo(comp, {}, { out: mutedOut, encoder: 'x264', audio: false })
    assert.equal(probe(mutedOut).streams.filter((s) => s.codec_type === 'audio').length, 0)

    // range 指定時は自動で音を付けない
    const partOut = join(dir, 'part.mp4')
    await renderVideo(comp, {}, { out: partOut, encoder: 'x264', range: [0, 20] })
    assert.equal(probe(partOut).streams.filter((s) => s.codec_type === 'audio').length, 0)

    // 音つき場面の書き出しを途中で中断しても、音の一時ファイルも out も残らない
    const abortedOut = join(dir, 'aborted-audio.mp4')
    const ac = new AbortController()
    await assert.rejects(
      renderVideo(comp, {}, {
        out: abortedOut,
        encoder: 'x264',
        signal: ac.signal,
        onProgress: (d) => {
          if (d === 5) ac.abort()
        },
      }),
      (e: Error) => e.name === 'AbortError',
    )
    assert.equal(existsSync(abortedOut), false)
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('.xinema-') || n.endsWith('.part')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('range 2 つ → joinChunks(..., { audio }) が一括とコマ数・長さで一致し、音が 1 本入る', async () => {
  const dir = tmpdirPath()
  try {
    const wav = join(dir, 'short.wav')
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', wav])
    const whole = join(dir, 'whole.mp4')
    const c1 = join(dir, 'c1.mp4')
    const c2 = join(dir, 'c2.mp4')
    const joined = join(dir, 'joined-audio.mp4')
    await renderVideo(smallComp(), {}, { out: whole, encoder: 'x264', audio: wav })
    await renderVideo(smallComp(), {}, { out: c1, encoder: 'x264', range: [0, 20] })
    await renderVideo(smallComp(), {}, { out: c2, encoder: 'x264', range: [20, DUR] })
    await joinChunks([c1, c2], joined, { audio: wav })
    const a = videoInfo(whole)
    const b = videoInfo(joined)
    const bAudios = b.streams.filter((s) => s.codec_type === 'audio')
    assert.equal(b.frames, a.frames)
    assert.equal(bAudios.length, 1)
    assert.ok(Math.abs(b.duration - a.duration) <= 1 / FPS, `duration ${b.duration} vs ${a.duration}`)
    assert.ok(Math.abs(Number(bAudios[0]?.duration) - DUR / FPS) <= 1 / FPS, `audio duration ${bAudios[0]?.duration}`)
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('.xinema-')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('renderAudio の AAC は renderVideo・joinChunks で再圧縮しない', async () => {
  const dir = tmpdirPath()
  try {
    const wav = join(dir, 'tone.wav')
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${DUR / FPS}`, wav])
    const comp = composition({ width: 160, height: 90, fps: FPS, duration: DUR, background: '#101828', render: () => [rect({ fill: '#182230', width: 160, height: 90 }), sound(wav)] })
    const audio = join(dir, 'mixed.m4a')
    await renderAudio(comp, {}, { out: audio })
    const before = audioStreamInfo(audio)
    const beforePackets = audioPacketSizes(audio)

    const whole = join(dir, 'whole-copy.mp4')
    await renderVideo(comp, {}, { out: whole, encoder: 'x264' })
    assert.equal(audioStreamInfo(whole).codecName, before.codecName)
    assert.deepEqual(audioPacketSizes(whole), beforePackets)

    const c1 = join(dir, 'copy-c1.mp4')
    const c2 = join(dir, 'copy-c2.mp4')
    const joined = join(dir, 'joined-copy.mp4')
    await renderVideo(comp, {}, { out: c1, encoder: 'x264', range: [0, 20] })
    await renderVideo(comp, {}, { out: c2, encoder: 'x264', range: [20, DUR] })
    await joinChunks([c1, c2], joined, { audio })
    assert.deepEqual(audioPacketSizes(joined), beforePackets)
    const joinedAudio = audioStreamInfo(joined)
    assert.ok(Math.abs((joinedAudio.duration ?? 0) - DUR / FPS) <= 1 / FPS, `joined audio duration ${joinedAudio.duration}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('動画の背景を置いた場面の書き出し: 決まったコマの色が合い、終了・中断のどちらでも ffmpeg が残らない', async () => {
  const dir = tmpdirPath()
  try {
    const clip = join(dir, 'clip.mp4')
    await makeColorVideo(clip)
    const comp = composition({
      width: 64,
      height: 48,
      fps: 10,
      duration: 30,
      render: () => video(clip),
    })
    const out = join(dir, 'video-bg.mp4')
    await renderVideo(comp, {}, { out, encoder: 'x264' })
    assert.equal(activeFfmpegProcesses(), 0, '終了後に動画用 ffmpeg が残っている')

    // 書き出した mp4 を読み直して、コマ 5（赤）・15（緑）・25（青）の色が元の動画と合うことを確かめる
    const checkComp = composition({ width: 64, height: 48, fps: 10, duration: 30, render: () => video(out) })
    const assets = await loadAssets(checkComp, {}, nodePlatform)
    try {
      for (const [f, pred, name] of [[5, isRed, '赤'], [15, isGreen, '緑'], [25, isBlue, '青']] as const) {
        await prepareFrame(checkComp, {}, f, assets)
        const s = shoot(checkComp, {}, f, assets)
        const [r, g, b] = s.px(32, 24)
        assert.ok(pred(r, g, b), `書き出し後のコマ ${f}: ${name} のはずが (${r},${g},${b})`)
      }
    } finally {
      await assets.dispose()
    }
    assert.equal(activeFfmpegProcesses(), 0)

    // 途中で中断しても、動画用 ffmpeg・一時ファイル・out が残らない
    const abortedOut = join(dir, 'aborted-video.mp4')
    const ac = new AbortController()
    await assert.rejects(
      renderVideo(comp, {}, {
        out: abortedOut,
        encoder: 'x264',
        signal: ac.signal,
        onProgress: (d) => {
          if (d === 5) ac.abort()
        },
      }),
      (e: Error) => e.name === 'AbortError',
    )
    assert.equal(activeFfmpegProcesses(), 0, '中断後に動画用 ffmpeg が残っている')
    assert.equal(existsSync(abortedOut), false)
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('.xinema-') || n.endsWith('.part')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

t('動画の中の音（muted: false）が renderVideo だけで書き出した mp4 に入る', async () => {
  const dir = tmpdirPath()
  try {
    const colorClip = join(dir, 'color.mp4')
    await makeColorVideo(colorClip)
    const avClip = join(dir, 'av.mp4')
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', colorClip,
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'copy', '-c:a', 'aac', '-shortest', avClip,
    ])
    const comp = composition({
      width: 64,
      height: 48,
      fps: 10,
      duration: 20,
      render: () => video(avClip, { muted: false, trim: [0, 2] }),
    })
    const out = join(dir, 'out-with-video-audio.mp4')
    await renderVideo(comp, {}, { out, encoder: 'x264' })
    const info = videoInfo(out)
    assert.equal(info.frames, 20)
    const audios = info.streams.filter((s) => s.codec_type === 'audio')
    assert.equal(audios.length, 1)
    assert.ok(Math.abs(info.duration - 2) <= 0.15, `duration ${info.duration}`)
    assert.equal(activeFfmpegProcesses(), 0)
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('.xinema-') || n.endsWith('.part')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
