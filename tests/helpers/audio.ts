// 音の試験の道具。試験の音は ffmpeg で作る（実行時に一時フォルダーへ。リポジトリには音声ファイルを置かない）。
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0

/** ffmpeg が無い環境では飛ばす。CI では飛ばさず、無ければ落とす（飛ばされたまま通るのを防ぐ）。 */
export const ffmpegSkip: string | false = hasFfmpeg || process.env['CI'] ? false : 'ffmpeg が見つからない'

export function ffmpegSync(args: string[]): void {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`ffmpeg が失敗: ${r.stderr}`)
}

export async function tempDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'xinema-audio-'))
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
}

/** 正弦波（ffmpeg の `sine`）。振幅は `amplitude`（0〜1）。モノラル（声の素材と同じ）の 32 ビット浮動小数の wav。 */
export function makeSine(path: string, o: { seconds: number; sampleRate: number; frequency?: number; amplitude?: number }): void {
  const amp = o.amplitude ?? 0.5
  ffmpegSync([
    '-f', 'lavfi', '-i', `sine=frequency=${o.frequency ?? 440}:sample_rate=${o.sampleRate}:duration=${o.seconds},volume=${amp * 8}`,
    '-c:a', 'pcm_f32le', path,
  ])
}

export const hasMp3Encoder = hasFfmpeg && spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout.includes('libmp3lame')

/** MP3 を作る（ID3v2 付き）。本番の BGM（48000 Hz・stereo・192 kbps・ID3 付き）と同じ形にもできる。 */
export function makeMp3(path: string, o: { seconds: number; sampleRate: number; channels: 1 | 2; kbps: number; frequency?: number }): void {
  // sine はモノラル。stereo へは `-ac 2` でなく pan で左右に同じ大きさで入れる（`-ac 2` は -3 dB になる）。
  const sine = `sine=frequency=${o.frequency ?? 440}:sample_rate=${o.sampleRate}:duration=${o.seconds},volume=4`
  ffmpegSync([
    '-f', 'lavfi', '-i', o.channels === 2 ? `${sine},pan=stereo|c0=c0|c1=c0` : sine,
    '-c:a', 'libmp3lame', '-b:a', `${o.kbps}k`,
    '-id3v2_version', '3', '-metadata', 'title=bgm', '-metadata', 'artist=xinema', path,
  ])
}

/** 一定の値（直流）の音。境界が 1 サンプル単位で見える。 */
export function makeConstant(path: string, o: { seconds: number; sampleRate: number; value: number }): void {
  ffmpegSync(['-f', 'lavfi', '-i', `aevalsrc=${o.value}|${o.value}:sample_rate=${o.sampleRate}:duration=${o.seconds}`, '-c:a', 'pcm_f32le', path])
}

/** 先頭の `loud` 秒だけ一定の値で、残りは 0 の音（trim・ループの確かめ用）。 */
export function makeStep(path: string, o: { seconds: number; loud: number; sampleRate: number; value: number }): void {
  const e = `if(lt(t\\,${o.loud})\\,${o.value}\\,0)`
  ffmpegSync(['-f', 'lavfi', '-i', `aevalsrc=${e}|${e}:sample_rate=${o.sampleRate}:duration=${o.seconds}`, '-c:a', 'pcm_f32le', path])
}

/** [from, to) の範囲の最大の絶対値（`channel` は 0・1。省くと両方）。 */
export function peak(samples: Float32Array, from: number, to: number, channel?: 0 | 1): number {
  let m = 0
  for (let i = from; i < to; i++) {
    for (const c of channel === undefined ? [0, 1] : [channel]) m = Math.max(m, Math.abs(samples[i * 2 + c] as number))
  }
  return m
}

/** 0 でない最初と最後のサンプルの位置（1 チャンネルあたり）。無ければ undefined。 */
export function extent(samples: Float32Array, threshold = 1e-6): { first: number; last: number } | undefined {
  let first = -1
  let last = -1
  for (let i = 0; i < samples.length / 2; i++) {
    if (Math.abs(samples[i * 2] as number) > threshold) {
      if (first < 0) first = i
      last = i
    }
  }
  return first < 0 ? undefined : { first, last }
}
