// PR X-1 の表現（非等方スケール・縦書き・EffectNode の各効果・高速 grain/glow/rgb）のテスト場面。
// ブラウザー（Chrome）と Node（Skia）の見た目の比較で共通に使う。
import { composition, effect, group, linearGradient, rect, text } from '../../src/index.ts'

export const FX_PANEL = 200

export function renderEffectsScene(fontSrc: string) {
  return composition<Record<string, never>>({
    width: FX_PANEL * 5,
    height: 240,
    fps: 30,
    duration: 10,
    background: '#181c28',
    fonts: [{ family: 'Test', src: fontSrc, weight: 900 }],
    render: () => [
      // パネル 0: 非等方スケール + 縦書き（回転記号つき）
      rect({ x: 30, y: 20, width: 140, height: 30, fill: '#ff2d6f', scale: [0.5, 1.5] }),
      text('AB-CD', { font: 'Test', size: 28, x: 100, y: 145, color: '#ffffff', vertical: true }),

      // パネル 1: ノード単位の高速 rgb + glow
      group([
        rect({ x: FX_PANEL + 30, y: 40, width: 140, height: 160, fill: linearGradient(135, [[0, '#1f6feb'], [1, '#f59e0b']]) }),
        text('FX', { font: 'Test', size: 64, x: FX_PANEL + 100, y: 120, color: '#ffffff' }),
      ], { rgb: 6, glow: 50 }),

      // パネル 2: ノード単位の高速 grain
      group([
        rect({ x: FX_PANEL * 2 + 25, y: 30, width: 150, height: 180, fill: '#25d0c1' }),
      ], { grain: 35 }),

      // パネル 3: 縦書き複数行 + runs + stroke
      text([
        { runs: [{ text: 'A', color: '#ffe14d' }, { text: 'B', color: '#ffffff' }] },
        { text: 'CD', color: '#38bdf8' },
      ], { font: 'Test', size: 42, x: FX_PANEL * 3 + 100, y: 120, vertical: true, stroke: { width: 6, color: '#0a0d12' } }),

      // パネル 4: 明るい円（後の EffectNode の bloom / vignette / slices / chroma / grain の確認用）
      rect({ x: FX_PANEL * 4 + 40, y: 40, width: 120, height: 160, radius: 24, fill: '#ffffff' }),
      rect({ x: FX_PANEL * 4 + 65, y: 65, width: 70, height: 110, fill: '#ff2d6f' }),

      // 画面全体の仕上げ（EffectNode）
      effect({ vignette: 0.45, bloom: 0.35, bloomRadius: 6, chroma: 4, slices: 0.4, grain: 0.08, flash: 0.05 }),
    ],
  })
}
