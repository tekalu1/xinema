// 試験と速さの測定で共通に使う場面（背景の画像をゆっくり拡大 ＋ 縁取り・影付きの日本語の字幕）。
// ブラウザーでも Node でも同じこのファイルを読む。
import { composition, interpolate, seq, series, image, text, spring } from '../../src/index.ts'

export type SceneProps = {
  bg: string
  beats: { frames: number; lines: { text: string; color: string }[] }[]
}

export const FPS = 30
export const PUNCH = 6

export function makeScene(fontSrc: string) {
  return composition<SceneProps>({
    width: 1080,
    height: 1920,
    fps: FPS,
    duration: (p) => p.beats.reduce((n, b) => n + b.frames, 0),
    fonts: [{ family: 'Caption', src: fontSrc, weight: 900 }],
    render: (p) => {
      const total = p.beats.reduce((n, b) => n + b.frames, 0)
      return [
        // 背景: ゆっくり 1.0 → 1.07、最後の PUNCH コマで 1.25 まで
        seq(total, (f) =>
          image(p.bg, {
            fit: 'cover',
            ...(f === 160 ? { blur: 4, rgb: 6, grain: 8, glow: 15 } : {}),
            origin: [0.5, 0.48],
            scale:
              f >= total - PUNCH
                ? interpolate(f, [total - PUNCH, total - 1], [1.07, 1.25])
                : interpolate(f, [0, total - PUNCH], [1, 1.07]),
          }),
        ),
        series(
          p.beats.map((b) =>
            seq(b.frames, (f) =>
              text(b.lines, {
                font: 'Caption',
                ...(f === 10 ? { visibleChars: 4 } : {}),
                size: 72,
                weight: 900,
                lineHeight: 1.05,
                y: 1920 * 0.5,
                stroke: { width: 12, color: '#000000' },
                shadow: { y: 6, blur: 18, color: 'rgba(0,0,0,0.55)' },
                maxWidth: 920,
                shrinkToFit: true,
                scale: interpolate(spring(f, { fps: FPS, damping: 9, mass: 0.35, stiffness: 220 }), [0, 1], [0.4, 1]),
                opacity: interpolate(f, [0, 7], [0, 1], { extrapolateRight: 'clamp' }),
              }),
            ),
          ),
        ),
      ]
    },
  })
}

export const sampleProps = (bg: string): SceneProps => ({
  bg,
  beats: [
    { frames: 150, lines: [{ text: 'これは試しの', color: '#FFFFFF' }, { text: '字幕です', color: '#FFE600' }] },
    { frames: 150, lines: [{ text: '縁取り付きの', color: '#FFFFFF' }, { text: '文字を描く速さ', color: '#FF1738' }] },
  ],
})
