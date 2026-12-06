# xinema

コードで場面を組み、ブラウザーの `<canvas>` でのプレビューと Node（Skia）での書き出しを同じ Canvas2D の描画コードで動かす動画描画ライブラリ。

Chrome を同梱せずに動き、GPU があれば使い、GPU の無い Linux サーバーでも高速に書き出すことを目指す。

## 状態

開発中（npm 未公開・`package.json` は `"private": true`）。

## 実装の方針

- **独立した実装:** Remotion などの既存ライブラリのソースコードは参照せず、Canvas2D API と公開の数学式（減衰振動のばねなど）から独自に実装する。
- **同じ描画コード:** ブラウザーの `<canvas>` と Node の Skia（`@napi-rs/canvas`）の両方で同じ描画の核を動かす。

## ライセンスと開発

- ライセンス: [MIT](LICENSE)
- 開発への参加: [CONTRIBUTING.md](CONTRIBUTING.md)
- セキュリティ報告: [SECURITY.md](SECURITY.md)
