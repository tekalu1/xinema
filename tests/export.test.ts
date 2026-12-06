// 書き出し（renderVideo・joinChunks）の試験。ffmpeg・ffprobe が無い環境では飛ばす。
// 場面は小さく短く（160×90・数十コマ）。音は ffmpeg の sine で試験の中で作る。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composition, rect, text, seq, image } from '../src/index.ts'
import { renderVideo, joinChunks } from '../src/node.ts'
import { createServer } from 'node:http'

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
  const json = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=index,codec_type,width,height,nb_frames,duration', '-show_entries', 'format=duration', '-of', 'json', file], { encoding: 'utf8' })
  return JSON.parse(json) as { streams: { codec_type: string; width?: number; height?: number; nb_frames?: string; duration?: string }[]; format: { duration: string } }
}

function videoInfo(file: string) {
  const p = probe(file)
  const v = p.streams.find((s) => s.codec_type === 'video')!
  return { width: v.width!, height: v.height!, frames: Number(v.nb_frames), duration: Number(p.format.duration), streams: p.streams }
}

function tmpdirPath() {
  return mkdtempSync(join(tmpdir(), 'xinema-export-'))
}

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
