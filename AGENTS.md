# xinema 開発規則

xinema リポジトリの変更作業の標準手順。ユーザーの個別の指示を優先する。短く保つ。決まりは文章でなく機械で止め、止まったら失敗の文言に従う。

## 足す前に

- 機能・コード・試験・文書・決定台帳・この文書のどれでも、足す前に「減らす・既存へ寄せる・共通化する」案を先に考える。
- 遅さ・不安定さは、先に測ってボトルネックを特定してから直す。
- lint・試験で止められる決まりはここに書かず、機械で止める。

## 作業の流れ

- 始める前に `git status --short --branch` と `git worktree list` を見る。既存の未コミット変更・他のブランチと worktree には触れない（stash・破棄・上書きしない）。
- 最新の `main` から作業ごとにブランチと worktree を作る: `git worktree add -b <種別>/<作業名> <メインの作業ディレクトリ>/temporary/worktrees/<作業名> main`。実装・試験・コミットは worktree の中で行い、依頼に要る変更だけを、対象を明示してステージする。
- worktree には `node_modules` が要る（フックの lint が使う）。メインのものへのリンクか `npm ci`。リンクで足したら、`git worktree remove` の前にリンクを外す（外さないとメイン側の中身まで消える）。
- 検証が通ったらコミットする。手元の `main` は **origin/main に追いつかせるだけ**で、`main` へ直接 commit・merge・reset しない（`.githooks/reference-transaction` が断る）。取り込みは worktree のブランチから `git push origin HEAD:main` で出し、そのあと `main` で `git pull --ff-only`。push はユーザーに頼まれたときだけ。断られたら、決まりを回避する `ALLOW_MAIN_UPDATE=1` を付けず、この手順に直す。
- 終わったら worktree を `git worktree remove`、ブランチを `git branch -d` で消す（強制しない）。報告は、変更・検証結果・コミット・main への反映と、残った手順とその理由。

## 構成

- `src/`（ライブラリ本体。TypeScript をそのまま Node が読む）・`tests/`（`node --test` の試験。`tests/helpers/` は共通の道具、`tests/fixtures/` は試験用のフォント）・`scripts/`（フックと lint）・`docs/`（`decisions/`・`specs/`）。
- Node 22.16 以上・npm。本体は TypeScript で書く予定。環境変数は今は無い。

## 試験

- コード変更後は worktree の中で `npm test`。1 本ずつ流すときは `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<名前>.test.ts`。
- 文書だけの変更は、内容と `git diff --check` の確認でよい。
- つまずいたら `docs/specs/repository.md`（フック・決定台帳・CI の仕組み）。

## 使い捨てのもの

- モック・メモ・スクリーンショット・一回きりのスクリプトは、メインの作業ディレクトリの `temporary/` に絶対パスで書く（worktree の中のものは worktree と一緒に消える）。コミットしない。
- コミットするのはコード・試験・今の動きを書いた仕様と決定台帳だけ。

## 決定台帳と分野の仕様

- 人の判断が要る決定だけを `docs/decisions/` に 1 ファイル 1 件で書き、前置きの `enforced_by.reason` に機械で守れない理由を示す。機械で守れる決まりは試験や lint に置く。覆った決定は削除する。
- 現在の仕様は分野ごとに `docs/specs/<分野>.md` 1 本に書く。分野は `docs/decision-areas.json`、決定件数と仕様のバイト数の上限は `docs/decision-limits.json`。検査で差が出たら表示された値に更新する。
- `npm run lint:decisions` で検査する。コミットの末尾には検査が示す `Decision:` を変更ごとに書き、`Why: <理由>` を添える。Git フックはステージ済みの文書を先に、コミットメッセージをその後に検査する（`npm install` が `core.hooksPath` を `.githooks` に設定する）。取り込みは個々のコミットを残し、squash は使わない。
