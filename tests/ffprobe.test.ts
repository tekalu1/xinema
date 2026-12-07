// ffprobe で音を読む（チャンネル数）。本番で、ffprobe の csv 出力が「2,」のように返って音を読めず、書き出しが止まった。
// 出力は JSON で読み、版で形が変わっても壊れないことと、失敗したときに受け取ったものが文言に残ることを確かめる。
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { composition, sound } from '../src/index.ts'
import { mixAudio } from '../src/node.ts'
import { channelsOf, ffprobeJson, head, probeAudioChannels } from '../src/ffprobe.ts'
import { ffmpegSkip, ffmpegSync, hasMp3Encoder, makeConstant, makeMp3, makeSine, peak, tempDir } from './helpers/audio.ts'

const none = {} as Record<string, never>
const SR = 48000
const mp3Skip: string | false = ffmpegSkip || (hasMp3Encoder || process.env['CI'] ? false : 'ffmpeg に libmp3lame が無い')

describe('channelsOf（ffprobe の JSON から読む）', () => {
  test('streams[0].channels を数で返す。数字の文字列も受ける', () => {
    assert.equal(channelsOf({ streams: [{ channels: 2 }] }), 2)
    assert.equal(channelsOf({ streams: [{ channels: 1 }] }), 1)
    assert.equal(channelsOf({ streams: [{ channels: '2' }] }), 2)
    assert.equal(channelsOf({ programs: [], stream_groups: [], streams: [{ channels: 6, index: 0 }] }), 6) // 余計な項目があっても
  })

  test('音声の流れが無い・形が違うときは undefined（「2,」のような値も受けない）', () => {
    for (const bad of [{ streams: [] }, {}, null, undefined, 'x', { streams: 'x' }, { streams: [{}] }, { streams: [null] }, { streams: [{ channels: 0 }] }, { streams: [{ channels: 'N/A' }] }, { streams: [{ channels: '2,' }] }]) {
      assert.equal(channelsOf(bad), undefined, JSON.stringify(bad))
    }
  })

  test('head: 空白を詰めて、長ければ切る', () => {
    assert.equal(head('  a\n  b\r\n c  '), 'a b c')
    assert.equal(head('x'.repeat(300), 10), `${'x'.repeat(10)}…`)
    assert.equal(head(Buffer.from('2,\n')), '2,')
  })
})

/** Range に答える小さな配信（206 を返す。トークン付きの配信 URL を想定）。 */
async function serve(files: Record<string, string>): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    const file = files[req.url ?? '']
    if (!file) return void res.writeHead(404).end()
    const body = await readFile(file)
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
    if (m) {
      const start = m[1] ? Number(m[1]) : 0
      const end = Math.min(m[2] ? Number(m[2]) : body.length - 1, body.length - 1)
      res.writeHead(206, { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${body.length}`, 'Content-Length': end - start + 1 })
      res.end(body.subarray(start, end + 1))
    } else {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Content-Length': body.length })
      res.end(body)
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }),
  }
}

describe('音のチャンネル数（ffprobe）と書き出し', { skip: mp3Skip }, () => {
  let dir: string
  let cleanup: () => Promise<void>
  let bgm: string // 本番の BGM と同じ形: MP3・48000 Hz・stereo・192 kbps・ID3 付き
  let monoMp3: string // モノラルの MP3（44100 Hz。48000 Hz の書き出しへ変換される）
  let monoWav: string
  let stereoWav: string
  let videoOnly: string
  let notMedia: string
  before(async () => {
    ;({ dir, cleanup } = await tempDir())
    bgm = join(dir, 'bgm.mp3')
    monoMp3 = join(dir, 'mono.mp3')
    monoWav = join(dir, 'mono.wav')
    stereoWav = join(dir, 'stereo.wav')
    videoOnly = join(dir, 'video-only.mp4')
    notMedia = join(dir, 'not-media.mp3')
    makeMp3(bgm, { seconds: 3, sampleRate: 48000, channels: 2, kbps: 192 })
    makeMp3(monoMp3, { seconds: 3, sampleRate: 44100, channels: 1, kbps: 128 })
    makeSine(monoWav, { seconds: 1, sampleRate: SR, amplitude: 0.5 })
    makeConstant(stereoWav, { seconds: 1, sampleRate: SR, value: 0.5 })
    ffmpegSync(['-f', 'lavfi', '-i', 'color=c=black:s=16x16:r=10:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', videoOnly])
    await writeFile(notMedia, 'これは音ではない\n')
  })
  after(async () => cleanup?.())

  const scene = (src: string) => composition({ width: 8, height: 8, fps: 30, duration: 90, render: () => sound(src) as never })

  test('本番と同じ形の MP3（48000 Hz・stereo・192 kbps・ID3）は 2、モノラルの MP3・WAV は 1、stereo の WAV は 2', async () => {
    assert.equal(await probeAudioChannels(bgm), 2)
    assert.equal(await probeAudioChannels(monoMp3), 1)
    assert.equal(await probeAudioChannels(monoWav), 1)
    assert.equal(await probeAudioChannels(stereoWav), 2)
  })

  test('ffprobe の JSON は streams[0].channels。出力の形に頼らない読み方（csv ではない）', async () => {
    const info = await ffprobeJson<{ streams: { channels: number }[] }>(bgm, ['-select_streams', 'a:0', '-show_entries', 'stream=channels'])
    assert.equal(info.streams[0]?.channels, 2)
  })

  test('http の URL（Range に答える配信）の MP3 も読めて、混ぜられる（ffprobe・ffmpeg が URL から直に読む経路）', async () => {
    const srv = await serve({ '/files/tok/music/a.mp3': bgm })
    try {
      const url = `${srv.origin}/files/tok/music/a.mp3`
      assert.equal(await probeAudioChannels(url), 2)
      const m = await mixAudio(scene(url), none, { sampleRate: SR })
      assert.equal(m.length, 3 * SR)
      const p = peak(m.samples, 0, m.length)
      assert.ok(p > 0.4 && p < 0.6, `振幅 ${p}`)
    } finally {
      await srv.close()
    }
  })

  test('mixAudio: stereo の MP3 を 48000 Hz で混ぜる（長さと振幅が合う）', async () => {
    const m = await mixAudio(scene(bgm), none, { sampleRate: SR })
    assert.equal(m.length, 3 * SR)
    const p = peak(m.samples, SR / 2, 2 * SR) // MP3 の先頭の遅れを避けて中ほど
    assert.ok(p > 0.4 && p < 0.6, `振幅 ${p}`)
  })

  test('mixAudio: モノラルの MP3・WAV は左右に同じ大きさで入り、音量が変わらない（-3 dB にならない）', async () => {
    for (const file of [monoMp3, monoWav]) {
      const m = await mixAudio(scene(file), none, { sampleRate: SR })
      for (let i = 0; i < m.length; i += 97) assert.equal(m.samples[i * 2], m.samples[i * 2 + 1], `${file}: 左右が違う (${i})`)
      const p = peak(m.samples, SR / 4, SR / 2)
      assert.ok(p > 0.45 && p < 0.56, `${file}: 振幅 ${p}（0.5 付近のはず。-3 dB なら 0.35）`)
    }
  })

  test('読めない音は、ffprobe の stderr・出力の先頭を文言に入れて止まる（理由が消えない）', async () => {
    await assert.rejects(probeAudioChannels(join(dir, 'ない.mp3')), /ffmpeg（ffprobe）が音を読めない: .*ない\.mp3 — ffprobe が失敗した \(code \d+\) stderr: \S.* \/ stdout: /)
    await assert.rejects(probeAudioChannels(notMedia), /音を読めない: .*not-media\.mp3 — ffprobe が失敗した \(code \d+\) stderr: \S/)
  })

  test('音声の流れが無い素材（映像だけの mp4）は、受け取った ffprobe の出力を添えて止まる', async () => {
    await assert.rejects(probeAudioChannels(videoOnly), /音を読めない: .*video-only\.mp4 — 音声の流れ（channels）が無い \(ffprobe の出力: \{.*"streams":\[\]/)
    await assert.rejects(mixAudio(scene(videoOnly), none, { sampleRate: SR }), /ffmpeg（ffprobe）が音を読めない/)
  })

  test('中断: 始める前に止まっていれば AbortError で返る', async () => {
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(probeAudioChannels(bgm, ac.signal), (e: Error) => e.name === 'AbortError')
  })
})
