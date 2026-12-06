# xinema

コードで場面を組み、ブラウザーの `<canvas>` でのプレビューと Node（Skia）での書き出しを同じ Canvas2D の描画コードで動かす動画描画ライブラリ。

Chrome を同梱せずに動き、GPU があれば使い、GPU の無い Linux サーバーでも高速に書き出すことを目指す。

## 状態

開発中（npm 未公開・`package.json` は `"private": true`）。

## 実装の方針

- **独立した実装:** Remotion などの既存ライブラリのソースコードは参照せず、Canvas2D API と公開の数学式（減衰振動のばねなど）から独自に実装する。
- **同じ描画コード:** ブラウザーの `<canvas>` と Node の Skia（`@napi-rs/canvas`）の両方で同じ描画の核を動かす。

## 音の扱い（書き出しと再生機）

- **書き出し（`xinema/node`）:** 場面の木に `sound` または `video({ muted: false })` があり、`renderVideo` の `audio` と `range` を省くと、自動で音を合成（`renderAudio`）して映像に mux する。無音にしたいときは `audio: false`。`range` で分けて書き出した mp4 に音を付けるときは `joinChunks(files, out, { audio })` を使う。
- **再生機（`xinema/browser`・`xinema/react`）:** `createPlayer` と `<Preview>` の `audio` に `AudioContext` または `true` を渡すと Web Audio で鳴る（既定は鳴らさない）。ブラウザーの自動再生の規則で `AudioContext` が止まっているときは、呼ぶ側（利用者の操作の中）で `ctx.resume()` を行う前提。`playbackRate` が `1` 以外のときは音を鳴らさない（消音）。

## ライセンスと開発

- ライセンス: [MIT](LICENSE)
- 開発への参加: [CONTRIBUTING.md](CONTRIBUTING.md)
- セキュリティ報告: [SECURITY.md](SECURITY.md)
