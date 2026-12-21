import type { Node, DrawNode, MaskNode, Paint } from './nodes.ts'

export type FontSpec = {
  /** 描画のコードで `font` に書く名前。 */
  family: string
  /** 読み込み元。URL か、Node ならファイルのパス。 */
  src: string
  weight?: number
  style?: 'normal' | 'italic'
}

export type CompositionConfig<P> = {
  width: number
  height: number
  fps: number
  /** 全体の長さ（コマ）。props から決めるなら関数。 */
  duration: number | ((props: P) => number)
  /** 画面の下地。既定は黒。 */
  background?: Paint
  /** 使うフォント。props から選ぶなら関数。 */
  fonts?: readonly FontSpec[] | ((props: P) => readonly FontSpec[])
  /** 場面の木。コマの時間は `seq`・`series` の中で解かれる。 */
  render: (props: P) => Node | readonly Node[]
}

export type Composition<P> = CompositionConfig<P> & { readonly kind: 'composition' }

export type CompositionMeta = { width: number; height: number; fps: number; durationInFrames: number }

/** 場面の定義。`drawFrame`（描く）・`resolveFrame`（コマの木を取り出す）にそのまま渡す。 */
export function composition<P = Record<string, never>>(config: CompositionConfig<P>): Composition<P> {
  if (!(config.width > 0 && config.height > 0)) throw new Error('composition: width と height は正の数')
  if (!(config.fps > 0)) throw new Error('composition: fps は正の数')
  return { kind: 'composition', ...config }
}

export function compositionMeta<P>(comp: Composition<P>, props: P): CompositionMeta {
  const d = typeof comp.duration === 'function' ? comp.duration(props) : comp.duration
  if (!Number.isInteger(d) || d < 0) throw new Error(`composition: duration は 0 以上の整数 (${d})`)
  return { width: comp.width, height: comp.height, fps: comp.fps, durationInFrames: d }
}

/** この props で読み込むフォントの一覧。 */
export function compositionFonts<P>(comp: Composition<P>, props: P): readonly FontSpec[] {
  return typeof comp.fonts === 'function' ? comp.fonts(props) : (comp.fonts ?? [])
}

export const framesToSeconds = (frames: number, fps: number): number => frames / fps
export const secondsToFrames = (seconds: number, fps: number): number => Math.round(seconds * fps)

/** 場面の木（時間の区間を含む）。 */
export function renderTree<P>(comp: Composition<P>, props: P): readonly Node[] {
  const out = comp.render(props)
  return Array.isArray(out) ? (out as readonly Node[]) : [out as Node]
}

/**
 * コマ `frame`（0 始まり）に見えるものを、下から上の順に並べて返す。
 * `seq` は範囲の外なら消え、中では 0 から数える。`group` は子の解き方を引き継ぐ。
 */
export function resolveFrame<P>(comp: Composition<P>, props: P, frame: number): DrawNode[] {
  return resolveNodes(renderTree(comp, props), frame)
}

/** 作った木（`renderTree` の結果）から、コマ `frame` に見えるものを取り出す。何コマも解くとき、木を 1 回だけ作れば済む。 */
export function resolveNodes(nodes: readonly Node[], frame: number): DrawNode[] {
  const out: DrawNode[] = []
  for (const n of nodes) resolveNode(n, frame, out)
  return out
}

function resolveNode(node: Node, frame: number, out: DrawNode[]): void {
  switch (node.type) {
    case 'seq': {
      const local = frame - node.from
      if (local < 0 || local >= node.duration) return
      const child = typeof node.child === 'function' ? node.child(local) : node.child
      resolveNode(child, local, out)
      return
    }
    case 'series':
      for (const item of node.items) resolveNode(item, frame, out)
      return
    case 'group': {
      const children: DrawNode[] = []
      for (const c of node.children) resolveNode(c, frame, children)
      out.push(withMask({ ...node, children }, frame))
      return
    }
    case 'sound':
      return // 音は描かない（audioTracks が受け持つ）
    default:
      out.push(withMask(node.type === 'video' || node.type === 'model' ? { ...node, at: frame } : node, frame))
  }
}

/** マスクが group なら、その子の区間も同じコマで解く。 */
function withMask(node: DrawNode, frame: number): DrawNode {
  if (!('mask' in node) || !node.mask) return node
  return { ...node, mask: resolveNodes([node.mask], frame)[0] as MaskNode }
}

/** コマの木から、使う画像の URL を集める。 */
export function collectImageSources(nodes: readonly DrawNode[], into: Set<string> = new Set()): Set<string> {
  for (const n of nodes) {
    if (n.type === 'image') into.add(n.src)
    else if (n.type === 'group') collectImageSources(n.children as DrawNode[], into)
    if ('mask' in n && n.mask) collectImageSources([n.mask], into)
  }
  return into
}

/** コマの木から、使う動画の URL を集める。 */
export function collectVideoSources(nodes: readonly DrawNode[], into: Set<string> = new Set()): Set<string> {
  for (const n of nodes) {
    if (n.type === 'video') into.add(n.src)
    else if (n.type === 'group') collectVideoSources(n.children as DrawNode[], into)
  }
  return into
}

/** コマの木から、使う 3D モデルの URL を集める。 */
export function collectModelSources(nodes: readonly DrawNode[], into: Set<string> = new Set()): Set<string> {
  for (const n of nodes) {
    if (n.type === 'model') into.add(n.src)
    else if (n.type === 'group') collectModelSources(n.children as DrawNode[], into)
  }
  return into
}
