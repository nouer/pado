#!/bin/bash
# 全テスト（ユニット＋E2E＋ユースケース）を期限付きで回す入口。CI もこれを使う。
#
#   bash scripts/test.sh
#
# 環境変数:
#   TEST_TIMEOUT_SEC   1段あたりの期限（既定 900 秒）。超えたら止めて失敗にする
#   E2E_COVERAGE_MIN   E2E での script.js の行の到達率の下限（%、既定 93）。0 で見ない
#   COMPOSE_PROJECT_NAME / PADO_SUBNET / PADO_PORT  他の環境と衝突させないときに指定
cd "$(dirname "$0")/.."
set -euo pipefail

TEST_TIMEOUT_SEC="${TEST_TIMEOUT_SEC:-900}"

cleanup() {
  docker compose down --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

step() {
  local name="$1"; shift
  local started
  started=$(date +%s)
  echo "=== ${name} ==="
  if ! timeout --kill-after=30 "${TEST_TIMEOUT_SEC}" "$@"; then
    echo "!!! ${name} が失敗または ${TEST_TIMEOUT_SEC} 秒の期限切れ" >&2
    exit 1
  fi
  echo "=== ${name}: $(( $(date +%s) - started )) 秒 ==="
}

# 配信ファイルを変えたのに sw.js の版（CACHE_NAME）を上げ忘れていないか。上げ忘れると、入れた端末は古い版を出し続ける
step "Service Worker の版" node tools/check_sw_version.js check
# アップデートの E2E（update.e2e.test.js）が配る以前の版を git から取り出す
step "以前の版の取り出し" bash scripts/prepare_old_versions.sh
step "テスト用コンテナのビルド" docker compose build pado-test pado-app
# Chrome for Testing の版は Dockerfile.test で固定している。どの版で回したかをログに残す
step "ブラウザの版" docker compose run --rm --no-deps pado-test sh -c '"$PUPPETEER_EXECUTABLE_PATH" --version; node --version'
step "E2E のカバレッジの記録を消す" docker compose run --rm --no-deps pado-test node tools/e2e_coverage.js reset
# ユニット（pado.calc.test.js）＋ E2E（e2e.test.js・security.e2e.test.js・decisions.e2e.test.js・update.e2e.test.js）
step "ユニット＋E2E" docker compose run --rm pado-test npm test
# ユースケース（usecases.e2e.test.js）。状態を共有して順に流すので別に回す
step "ユースケース" docker compose run --rm pado-test npm run test:usecases
# E2E 全体（e2e・security・usecases）で script.js の行のどこまでが動いたか。E2E_COVERAGE_MIN を下回れば失敗
step "script.js のカバレッジ（E2E）" docker compose run --rm --no-deps -e E2E_COVERAGE_MIN="${E2E_COVERAGE_MIN:-93}" pado-test node tools/e2e_coverage.js report
