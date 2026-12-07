# Pado - 帳票管理アプリ

個人事業主・小規模事業者向けの帳票管理アプリ（見積書・発注書・請求書・納品書・売上伝票・仕入伝票・領収書）

## アーキテクチャ

```
local_app/
├── index.html          # SPA メイン画面
├── script.js           # UI操作・IndexedDB操作（アプリの中心）
├── pado.calc.js        # 計算ロジック（純粋関数のみ）
├── pado.calc.test.js   # ユニットテスト
├── e2e.test.js         # E2Eテスト
├── security.e2e.test.js # セキュリティ・不具合修正のE2E（テストごとに新しいコンテキスト）
├── usecases.e2e.test.js # ユースケースE2Eテスト
├── decisions.e2e.test.js # 依頼者の決定（帳票番号・印紙の直し・DB のやり直し・更新の確認・トースト）の E2E
├── update.e2e.test.js  # 古い版を入れた端末が新しい版に移る流れの E2E（以前の版は scripts/prepare_old_versions.sh が git から取り出す）
├── sw.js               # Service Worker（PWAキャッシュ）
├── version.js          # ビルドバージョン・日時（自動生成）
├── style.css           # スタイル
├── manifest.json       # PWAマニフェスト
├── notify.html         # リリース通知ページ
├── usecases_showcase.html # ユースケース紹介ページ
├── promotion.html      # プロモーションページ
└── vercel.json         # 本番の応答ヘッダー（CSP 等）とテストのファイルの redirects
nginx/default.conf      # 検証用の配信。ヘッダーは vercel.json と同じ値にする
docs/                   # 設計・仕様ドキュメント
scripts/                # ビルド・デプロイスクリプト
tasks/                  # タスク管理・lessons learned
```

## 開発コマンド

```bash
# セットアップ
npm install

# Docker ビルド＆起動（ポート 8087）
bash scripts/build.sh

# 強制リビルド
bash scripts/rebuild.sh

# 全テスト（ビルド→ユニット＋E2E→ユースケース→script.js のカバレッジ。段ごとに期限 TEST_TIMEOUT_SEC、既定900秒）。CI も同じ
# E2E での script.js の行の到達率が E2E_COVERAGE_MIN（既定93%）を下回ると失敗する
bash scripts/test.sh

# 配信ファイル（local_app のテスト以外）を変えたら、同じコミットで版を更新する（sw.js の CACHE_NAME は中身の印）。
# 上げ忘れると test.sh の最初の段「Service Worker の版」で止まる。上げ忘れたまま配ると、入れた端末は古い版を出し続ける
bash scripts/generate_version.sh

# 本番へ出したら、そのコミットを scripts/prepare_old_versions.sh の UPDATE_FROM_COMMITS の先頭に足す
# （update.e2e.test.js が、本番へ出した版を入れた端末から今の版へ移れるかを確かめる）

# 個別に（Docker内で実行）
docker compose run --rm pado-test npm test               # ユニット＋E2E
docker compose run --rm pado-test npm run test:usecases  # ユースケースE2E
```

### テスト用イメージの版を更新する

固定しているものは3つ。上げるときは1つずつ変え、`flock <ロック> bash scripts/test.sh` が通ることを確かめてから、その版だけを変えるコミットにする。

| 何 | どこ | 上げ方 |
|---|---|---|
| 配信の `nginx:alpine` | `Dockerfile` の `FROM` | `docker buildx imagetools inspect nginx:alpine` の `Digest:` の `sha256:…` に書き換える |
| テストの `node:22-bookworm-slim` | `Dockerfile.test` の `FROM` | `docker buildx imagetools inspect node:22-bookworm-slim` の `Digest:` に書き換える |
| ブラウザ（Chrome for Testing） | `Dockerfile.test` の `ARG CHROME_VERSION` | [Chrome for Testing の Stable](https://googlechromelabs.github.io/chrome-for-testing/) の版に書き換える。`npx @puppeteer/browsers install chrome@<版>` で入る版であること。puppeteer（`package.json`）がその版で動くかを全テストで確かめ、動かなければ puppeteer も上げて `npm install` で `package-lock.json` を更新する |

`scripts/test.sh` の「ブラウザの版」の段が、実際に動いた Chrome と Node の版をログに出す。ここが `CHROME_VERSION` と同じであることを確かめる。CI（`.github/workflows/test.yml`）も同じ `scripts/test.sh` で同じイメージを使う。CI の actions はコミット SHA で固定し、行末に版をコメントで残す（`gh api repos/actions/checkout/git/ref/tags/<版>` で SHA を引く）。

Chrome を上げると E2E の到達率の測り方に影響が出ることがある（Chrome 158 では、移動で捨てた文書の記録が残らなくなった）。到達率が急に下がったら、まず `tools/e2e_coverage.js` の取り方を疑う。

## コーディング規約

- `pado.calc.js` には純粋関数のみ（DOM操作・IndexedDB操作禁止）
- `script.js` にUI操作・DB操作を集約
- 外部ライブラリ追加禁止（vanilla JSのみ）
- HTML特殊文字は必ず `escapeHtml()` でエスケープ（属性値も）
- インラインの `onclick` は使わない（CSP で動かない）。ボタンは `data-action`・`data-id` を付け、`script.js` の `ACTION_HANDLERS` に足す
- IndexedDB への複数の書き込みは `runWriteTx` の1トランザクションで行い、読み出し・確認・書き込みを同じトランザクションの中で済ませる

## ドキュメント更新ルール

- バリデーションルール、フィールドの必須/任意、UI挙動を変更した場合は、必ず `docs/` 配下の該当ドキュメントも同時に更新する
- 対象ドキュメントと更新基準:
  - `docs/requirements_definition.md` — フィールドの追加/削除/必須変更、機能要件の変更
  - `docs/detailed_design.md` — バリデーションルール変更、UI要素の追加/変更、画面構成の変更
  - `docs/test_specification.md` — テストケースの追加/変更/削除
  - `docs/algorithm_logic.md` — 計算ロジック、アルゴリズムの変更
- コミット前にドキュメントの更新漏れがないか確認する

## コミットメッセージ

- 日本語で記述し、英語プレフィックスを付ける: `feat:`, `fix:`, `docs:`, `style:`, `refactor:`, `perf:`, `test:`, `chore:`
- 変更内容を具体的に、箇条書き（`- `）で複数の変更点をリストアップ
- 大きな変更がある場合は、複数のコミットに分割することを提案する
