// 描くものの木。関数で作った値（純粋なデータ）で、Canvas・Node のどちらにも依存しない。

export type GradientStop = readonly [offset: number, color: string]

/** 直線のグラデーション。角度は CSS と同じ（0 = 下から上、90 = 左から右、180 = 上から下）。 */
export type LinearGradient = { readonly type: 'linear'; readonly angle: number; readonly stops: readonly GradientStop[] }

/**
 * 放射のグラデーション（中心から外へ）。位置と大きさは、塗る枠に対する割合で書く。
 * `radius` は枠の中心から角までの距離（半対角線）を 1 とした外側の半径、`inner` は内側の半径（既定 0）。
 */
export type RadialGradient = {
  readonly type: 'radial'
  readonly stops: readonly GradientStop[]
  /** 中心。枠に対する割合 [x, y]。既定は [0.5, 0.5]。 */
  readonly center?: readonly [number, number]
  /** 外側の半径。既定 1（中心から枠の角まで）。 */
  readonly radius?: number
  /** 内側の半径。既定 0。 */
  readonly inner?: number
}

/** 塗り。色（CSS の色の文字列）かグラデーション。 */
export type Paint = string | LinearGradient | RadialGradient

/** 層の重ね方。`add` は加算（canvas の `lighter`）。 */
export type BlendMode =
  | 'add'
  | 'screen'
  | 'multiply'
  | 'overlay'
  | 'darken'
  | 'lighten'
  | 'color-dodge'
  | 'color-burn'
  | 'hard-light'
  | 'soft-light'
  | 'difference'
  | 'exclusion'

/** どの描くものにも付けられる、見た目の共通の指定。 */
export type Common = {
  /** 下の絵への重ね方（そのものを 1 枚に畳んでから重ねる）。省くと普通に重ねる。 */
  blend?: BlendMode
  /** この形のアルファで、そのもの（子を含む）を切り抜く。`seq` は使えない。マスクは親の座標で描き、そのもの自身の translate・scale・rotate・opacity は掛からない（親の group の分は両方に掛かる）。 */
  mask?: MaskNode
  /** true なら、マスクの外側だけを残す。 */
  maskInvert?: boolean
  /** Blur radius and horizontal red/blue displacement in pixels. Grain and glow: 0–100. */
  blur?: number
  rgb?: number
  grain?: number
  glow?: number
  /** 0〜1。入れ子では掛け合わさる。既定 1。 */
  opacity?: number
  /** 原点を中心にした拡大。既定 1。縦横別は [sx, sy]。 */
  scale?: number | readonly [number, number]
  /** 時計回りの回転（度）。 */
  rotate?: number
  /** 拡大・回転の中心。そのものの枠に対する割合 [x, y]。既定は [0.5, 0.5]（文字は置いた位置）。 */
  origin?: readonly [number, number]
  /** 追加の平行移動（px）。 */
  translate?: readonly [number, number]
}

export type GroupNode = {
  readonly type: 'group'
  readonly children: readonly Node[]
  /**
   * 子を「画面まるごとの絵」として描き、この四角に縮めて置く（四角の外は切る）。下書きは四角の画素数だけなので、
   * 何枚並べても全画面の層は増えない。子の中のぼかし・影・層は同じ割合で縮む。下地は描かない（要るなら子に `rect` を置く）。
   * 共通の指定の枠（`origin` の基準）はこの四角。
   */
  readonly view?: GroupView
} & Common

/** `GroupNode.view`。省いた値は画面いっぱい。`fit` は画面の絵の収め方（既定 contain。余りは透明）。 */
export type GroupView = {
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
  readonly fit?: ImageFit
}

export type RectNode = {
  readonly type: 'rect'
  /** 既定は左上 (0,0)・大きさは画面いっぱい。 */
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
  readonly fill: Paint
  /** 角の丸み（px）。 */
  readonly radius?: number
} & Common

export type ImageFit = 'cover' | 'contain' | 'fill'

export type ImageNode = {
  readonly type: 'image'
  readonly src: string
  /** 枠。既定は画面いっぱい。 */
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
  /** 枠への収め方。既定は cover（はみ出る分は枠で切る）。 */
  readonly fit?: ImageFit
  /**
   * 枠と絵の大きさが違うとき（cover のはみ出し・contain の余り）の寄せ方 [x, y]。
   * 0 は絵の左・上を枠に合わせ、1 は右・下を合わせる。既定は [0.5, 0.5]（中央）。
   */
  readonly focus?: readonly [number, number]
  /** 読み込みに失敗したとき、代わりの枠に出す文字。 */
  readonly alt?: string
} & Common

/** 行内の文字列。色を省くと行の色、次にノードの色、最後に白を使う。 */
export type TextRun = { readonly text: string; readonly color?: string }

/** 1 行。例: { runs: [{ text: '合計' }, { text: '52頭', color: '#FFE14D' }, { text: 'を救出' }] } */
export type TextLine = string | TextRun | { readonly runs: readonly TextRun[]; readonly color?: string }

export type TextStroke = {
  readonly width: number
  readonly color: string
  /** true（既定）なら縁取りを文字の後ろに描く（CSS の `paint-order: stroke fill` と同じ）。 */
  readonly behind?: boolean
}

export type TextShadow = { readonly x?: number; readonly y?: number; readonly blur?: number; readonly color: string }

export type TextNode = {
  /** Reveal this many graphemes across lines without shifting the layout. */
  readonly visibleChars?: number
  readonly type: 'text'
  /** 文字列、または行ごとの配列（行ごと・行内で色を変えられる）。文字列の中の改行も行を分ける。 */
  readonly lines: readonly TextLine[]
  /** 置く位置（ブロックの中心。align が left / right なら、その端）。既定は画面の中心。 */
  readonly x?: number
  readonly y?: number
  /** CSS の font-family。ライブラリの `fonts` で登録した名前。 */
  readonly font: string
  /** 文字の大きさ（px）。 */
  readonly size: number
  /** 既定 400。 */
  readonly weight?: number
  /** 行の高さ（size に対する倍率）。既定 1.05。 */
  readonly lineHeight?: number
  /** 字と字の間に足す幅（px。負なら詰める）。どの書体でも 1 字ずつ置くので、等幅でなくても揃う。`shrinkToFit` では一緒に縮む。 */
  readonly letterSpacing?: number
  /** 既定は白。行と断片の色が優先。 */
  readonly color?: string
  readonly align?: 'left' | 'center' | 'right'
  readonly stroke?: TextStroke
  readonly shadow?: TextShadow
  /** この幅（px）を超える行があれば、全体を縮めて収める（`shrinkToFit` が true のとき）。 */
  readonly maxWidth?: number
  readonly shrinkToFit?: boolean
  /** true なら縦書き（1 字ずつ縦に積み、複数行は右から左に並べる。長音・括弧は 90° 回転）。 */
  readonly vertical?: boolean
} & Common

export type PathStroke = {
  readonly width: number
  /** 色かグラデーション（枠に対する割合で書く）。 */
  readonly color: Paint
  /** 0〜1。線を始点から、全体の長さのこの割合まで描く（複数の線は続けて数える）。省くと全部。 */
  readonly progress?: number
}

/**
 * 線で囲んだ形（SVG の path の書き方 `d`）。ベクターの絵・図形を描く。
 * 形の座標は `viewBox`（幅・高さ）の中で書き、枠（x・y・width・height）いっぱいに写す。`viewBox` が無ければ枠の左上を原点にした px のまま。
 */
export type PathNode = {
  readonly type: 'path'
  /** SVG の path の書き方（`M 0 0 L 10 0 …`）。 */
  readonly d: string
  /** 枠。既定は画面いっぱい。 */
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
  /** 形の座標の広さ [幅, 高さ]。あれば枠いっぱいに拡大・縮小して写す。 */
  readonly viewBox?: readonly [number, number]
  /** 塗り。省くと塗らない。 */
  readonly fill?: Paint
  /** 縁取り（太さは形の座標の単位。角は丸める）。 */
  readonly stroke?: PathStroke
  /** 形の外形から落とす影。 */
  readonly shadow?: TextShadow
} & Common

export type VideoFit = 'cover' | 'contain'

/** 3D のモデルのカメラ。`yaw`・`pitch` は度、distance は自動で合わせた距離に掛ける倍率。 */
export type ModelCamera = {
  readonly yaw?: number
  readonly pitch?: number
  readonly distance?: number
  readonly fov?: number
}

/** 3D のモデルを照らす光。 */
export type ModelLight = {
  readonly sky?: string
  readonly ground?: string
  readonly hemisphere?: number
  readonly directional?: number
  readonly direction?: readonly [number, number, number]
}

/** 組み込みの 3D の形。 */
export type BuiltinModelSource = 'builtin:orb' | 'builtin:cube' | 'builtin:ring' | 'builtin:cone'

/**
 * 3D のモデル。GLB のパス・URL、または組み込みの形（`builtin:orb` など）。
 * 描くには `xinema/three`（ブラウザー）か `xinema/node-3d`（書き出し）の Platform が要る。
 */
export type ModelNode = {
  readonly type: 'model'
  readonly src: string
  /** 枠。既定は画面いっぱい。 */
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
  /** 使うアニメーションのクリップ（名前か番号）。既定は最初のクリップ。 */
  readonly clip?: string | number
  /** 区間の始まりに相当するクリップの時刻（秒）。既定 0。 */
  readonly time?: number
  /** クリップの終わりに来たら始めに戻る。 */
  readonly loop?: boolean
  /** クリップを進める速さ。既定 1。 */
  readonly playbackRate?: number
  readonly camera?: ModelCamera
  readonly light?: ModelLight
  /** 組み込みの形の色（CSS の色）。GLB では使わない。 */
  readonly color?: string
  /** 読み込みに失敗したとき、代わりの枠に出す文字。 */
  readonly alt?: string
  /** 解いたあとに付く、そのコマ（区間の中では 0 始まり）。`model()` では付けない。 */
  readonly at?: number
} & Common

export type VideoNode = {
  readonly type: 'video'
  readonly src: string
  /** 枠。既定は画面いっぱい。 */
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
  /** 枠への収め方。既定は cover（はみ出る分は枠で切る）。 */
  readonly fit?: VideoFit
  /** 枠への寄せ方 [x, y]。`ImageNode.focus` と同じ。 */
  readonly focus?: readonly [number, number]
  /** 動画のうち使う区間 [始めの秒, 終わりの秒]。終わりは省くと動画の終わりまで。 */
  readonly trim?: readonly [number, number?]
  /** 区間の終わりに来たら始めに戻る。 */
  readonly loop?: boolean
  /** 再生の速さ。既定 1。 */
  readonly playbackRate?: number
  /** 音を使わないか。既定 true。`false` なら動画の中の音を `audioTracks` に入れる。 */
  readonly muted?: boolean
  /** 読み込みに失敗したとき、代わりの枠に出す文字。 */
  readonly alt?: string
  /** 解いたあとに付く、そのコマ（区間の中では 0 始まり）。`video()` では付けない。 */
  readonly at?: number
} & Common

/** 時間の区間。`from`（親の時間で数える）から `duration` コマのあいだだけ中身を描き、中では 0 から数える。 */
export type SeqNode = {
  readonly type: 'seq'
  readonly from: number
  readonly duration: number
  /** 区間の中のコマ（0 始まり）を受け取って木を返す関数。固定の木でもよい。 */
  readonly child: Node | ((frame: number) => Node)
  /** series の中だけで使う。前の区間の終わりからのずらし（負なら重なる）。 */
  readonly offset?: number
}

/** 区間を順に並べる。終わりのコマは `duration`（合計）。 */
export type SeriesNode = { readonly type: 'series'; readonly items: readonly SeqNode[]; readonly duration: number }

/**
 * 音。描画には何も描かない（`resolveFrame`・`drawFrame` は無視する）。鳴らし方は `audioTracks`（./audio.ts）が決める。
 * 置いた区間（`seq`）の始まりから `from` コマ遅れて鳴り、区間が終わると止まる。
 */
export type SoundNode = {
  readonly type: 'sound'
  readonly src: string
  /** 置いた区間の中のコマ（0 始まり）で、鳴り始める位置。既定 0。 */
  readonly from?: number
  /** 0 以上の倍率、または「鳴り始めから数えたコマ」→ 倍率の関数。コマの間は直線でつなぐ。既定 1。 */
  readonly volume?: number | ((frame: number) => number)
  /** 元の音のうち使う範囲 [開始秒, 終了秒]。終了を省く・Infinity なら最後まで。 */
  readonly trim?: readonly [startSeconds: number, endSeconds?: number]
  /** true なら、使う範囲を区間の終わりまで繰り返す。 */
  readonly loop?: boolean
  /**
   * 「鳴り始めから数えたコマ」→ 左右の位置（-1 が左、0 が中央、1 が右）。コマの間は直線でつなぐ。
   * 省くと元の左右のまま。Web Audio の `StereoPannerNode` と同じ計算（モノラルは左右に広げてから）。
   */
  readonly pan?: (frame: number) => number
  /**
   * false なら、ブラウザーの再生機はこの音がそろうのを待たずに始め、読めたときの位置から重ねる
   * （声の下の BGM など）。書き出しには関係しない。
   */
  readonly wait?: boolean
}

/**
 * 画面全体の仕上げ（調整レイヤー）。このノードより前に描かれたキャンバス全体へ仕上げを掛けて戻す。
 * すべて標準 Canvas2D のみで決定論的に描く（getImageData を使わない）。
 */
export type EffectNode = {
  readonly type: 'effect'
  /** 周辺減光（0〜1）。 */
  readonly vignette?: number
  /** 光のにじみ（0〜1）。 */
  readonly bloom?: number
  /** 光のにじみのぼかし半径（1/4 解像度上の px。既定 10）。 */
  readonly bloomRadius?: number
  /** フィルム粒子（0〜1）。 */
  readonly grain?: number
  /** 色ずれ（px。0〜30 程度）。 */
  readonly chroma?: number
  /** 水平スライスずれ（0〜1）。 */
  readonly slices?: number
  /** フラッシュの強さ（0〜1）。 */
  readonly flash?: number
  /** フラッシュの色（既定 '#FFFFFF'）。 */
  readonly flashColor?: string
  /** ぼかし半径（px。0〜40 程度）。 */
  readonly blur?: number
  /** 効果全体の強さ（0〜1。既定 1）。 */
  readonly opacity?: number
}

export type Node = GroupNode | RectNode | ImageNode | TextNode | PathNode | ModelNode | VideoNode | EffectNode | SeqNode | SeriesNode | SoundNode

/** 描く実体（時間の区間を解いたあとに残るもの）。 */
export type DrawNode = GroupNode | RectNode | ImageNode | TextNode | PathNode | ModelNode | VideoNode | EffectNode

/** マスクにできるもの（形・文字・画像のアルファ）。 */
export type MaskNode = GroupNode | RectNode | ImageNode | TextNode | PathNode

export function linearGradient(angle: number, stops: readonly GradientStop[]): LinearGradient {
  return { type: 'linear', angle, stops }
}

/** 放射のグラデーション。位置と大きさは塗る枠に対する割合。 */
export function radialGradient(
  stops: readonly GradientStop[],
  props: Omit<RadialGradient, 'type' | 'stops'> = {},
): RadialGradient {
  return { type: 'radial', stops, ...props }
}

export function group(children: readonly Node[], common: Common & Pick<GroupNode, 'view'> = {}): GroupNode {
  return { type: 'group', children, ...common }
}

export function rect(props: Omit<RectNode, 'type'>): RectNode {
  return { type: 'rect', ...props }
}

export function image(src: string, props: Omit<ImageNode, 'type' | 'src'> = {}): ImageNode {
  return { type: 'image', src, ...props }
}

export function text(
  lines: string | readonly TextLine[],
  props: Omit<TextNode, 'type' | 'lines'>,
): TextNode {
  const list = typeof lines === 'string' ? [lines] : lines
  return { type: 'text', lines: list, ...props }
}

/** 線で囲んだ形。`d` は SVG の path の書き方。 */
export function path(d: string, props: Omit<PathNode, 'type' | 'd'> = {}): PathNode {
  return { type: 'path', d, ...props }
}

/** 音を置く。`seq` の中なら区間の始まりに合わせて鳴り、区間の外では鳴らない。 */
export function sound(src: string, props: Omit<SoundNode, 'type' | 'src'> = {}): SoundNode {
  if (props.from !== undefined && !Number.isFinite(props.from)) throw new Error(`sound: from が正しくない (${props.from})`)
  if (props.trim) {
    const [s, e] = props.trim
    if (!(s >= 0) || (e !== undefined && !(e > s))) throw new Error(`sound: trim が正しくない ([${s}, ${e}])`)
  }
  return { type: 'sound', src, ...props }
}

/** 3D のモデル。`seq` の中では区間の始まりが `time` の時刻になる。 */
export function model(src: string, props: Omit<ModelNode, 'type' | 'src' | 'at'> = {}): ModelNode {
  return { type: 'model', src, ...props }
}

/** 画面全体の仕上げ（調整レイヤー）。このノードより前に描かれた内容へ仕上げを掛ける。 */
export function effect(props: Omit<EffectNode, 'type'> = {}): EffectNode {
  return { type: 'effect', ...props }
}

/** 動画。`seq` の中では区間の始まりが動画の 0 秒（`trim` があればその始め）になる。 */
export function video(src: string, props: Omit<VideoNode, 'type' | 'src' | 'at'> = {}): VideoNode {
  return { type: 'video', src, ...props }
}

export type SeqOptions = { from?: number; offset?: number }

/** 区間。`seq(90, (f) => …)` は 0〜89 コマ目のあいだ描き、中では f が 0 から数える。 */
export function seq(
  duration: number,
  child: Node | ((frame: number) => Node),
  options: SeqOptions = {},
): SeqNode {
  if (!Number.isFinite(duration) || duration < 0) throw new Error(`seq: duration が正しくない (${duration})`)
  const node: SeqNode = { type: 'seq', from: options.from ?? 0, duration, child }
  return options.offset === undefined ? node : { ...node, offset: options.offset }
}

/** 区間を順に並べる。各区間の `from` は並べる位置で置き換わる。 */
export function series(items: readonly SeqNode[]): SeriesNode {
  const placed: SeqNode[] = []
  let cursor = 0
  for (const item of items) {
    const from = cursor + (item.offset ?? 0)
    placed.push({ ...item, from })
    cursor = from + item.duration
  }
  return { type: 'series', items: placed, duration: cursor }
}
