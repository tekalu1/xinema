---
title: リポジトリの開発の仕組み
paths:
  - .githooks/
  - scripts/
  - .github/
---

## Git フック

`npm install` が `scripts/enable-git-hooks.cjs` を通して `core.hooksPath` を `.githooks` に設定する。

- `reference-transaction`: 手元の main を、origin/main に在るコミットへの追いつき以外では動かさない。
- `pre-commit` と `commit-msg`: 同じ `scripts/lint-decisions.mjs` を、ステージ済みの内容とコミットメッセージに流す。
- `pre-push`: PC 全体の `core.hooksPath` に pre-push があれば、同じ引数と標準入力で引き継ぐ。

## 決定台帳

決定は `docs/decisions/` に 1 ファイル 1 件、今の動きの仕様は分野ごとに `docs/specs/` に 1 本書く。分野は `docs/decision-areas.json`、決定の件数と仕様のバイト数の上限は `docs/decision-limits.json` が持つ。台帳を変えるコミットの末尾には、検査が示す `Decision:` 行と `Why:` 行を書く。

## CI

`.github/workflows/ci.yml` の `decision-ledger` が履歴の全コミットを検査し、`test` が `npm test` を流し、`test-summary` が両方の成功を 1 つの名前にまとめる。CI の結果を見る側は `test-summary` だけを見る。`main` は GitHub の ruleset で削除と force push だけを禁じ、必須チェックは付けない（`git push origin HEAD:main` で直に出すため）。
