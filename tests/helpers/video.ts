// 試験用の動画を ffmpeg で作る（外から素材を持ち込まない）。
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export function hasFfmpeg(): boolean {
  return spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0
}

/**
 * 3 色の短い動画（10fps・64×48・3 秒）を作る。
 * 0.0〜1.0 秒が赤、1.0〜2.0 秒が緑、2.0〜3.0 秒が青。
 */
export async function makeColorVideo(path: string, audio = false, hold = false): Promise<void> {
  await run('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=0xdd2222:s=64x48:r=10:d=1',
    '-f', 'lavfi', '-i', 'color=0x22cc44:s=64x48:r=10:d=1',
    '-f', 'lavfi', '-i', 'color=0x2233dd:s=64x48:r=10:d=1',
    ...(audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=3'] : []),
    // 緑の先頭を1秒間保持し、青の開始位置は2秒のままにする。
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1' + (hold ? ",select='not(between(n,11,19))'" : '') + '[v]',
    ...(hold ? ['-fps_mode', 'vfr'] : []),
    '-map', '[v]', ...(audio ? ['-map', '3:a'] : []), '-pix_fmt', 'yuv420p',
    path,
  ])
}

/**
 * 描画より速くデコードできる動画（120fps・240×320・2 秒）を作る。
 * 受け取りを止めたときに、ffmpeg の出力が Node の中へ溜まり続けないことの試験に使う。
 */
export async function makeFastVideo(path: string): Promise<void> {
  await run('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=240x320:rate=120:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    path,
  ])
}

/** コマ番号を8本の白黒の帯に入れる。WebM の表示時刻はミリ秒に丸められる。 */
export async function makeNumberedWebm(path: string, fps: number): Promise<void> {
  await run('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', `color=black:s=64x48:r=${fps}:d=4`,
    '-vf', "geq=lum='if(bitand(N,pow(2,floor(X/8))),235,16)':cb=128:cr=128",
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', path,
  ])
}

export const isRed = (r: number, g: number, b: number) => r > 150 && g < 110 && b < 110
export const isGreen = (r: number, g: number, b: number) => g > 140 && r < 110 && b < 110
export const isBlue = (r: number, g: number, b: number) => b > 150 && r < 110 && g < 110
