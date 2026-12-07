#!/bin/bash
# アップデートの E2E（local_app/update.e2e.test.js）が配る「以前の版」を git から取り出す。
#
#   bash scripts/prepare_old_versions.sh [件数（既定 3）]
#
# local_app/version.js を変えたコミット（＝版を出したコミット）を新しい順にたどり、
# 今の作業ツリーの version.js と違うものを、件数ぶん .e2e-versions/<コミット>/ に置く。
# 一覧は .e2e-versions/versions.json（新しい順）。CI では履歴が要る（actions/checkout の fetch-depth: 0）
cd "$(dirname "$0")/.."
set -euo pipefail

COUNT="${1:-3}"
OUT=.e2e-versions
CURRENT_SHA=$(git hash-object local_app/version.js)

rm -rf "$OUT"
mkdir -p "$OUT"

picked=()
while read -r commit; do
    [ "${#picked[@]}" -ge "$COUNT" ] && break
    sha=$(git rev-parse "${commit}:local_app/version.js" 2>/dev/null || true)
    [ -z "$sha" ] && continue
    [ "$sha" = "$CURRENT_SHA" ] && continue
    mkdir -p "$OUT/$commit"
    git archive "$commit" local_app | tar -x -C "$OUT/$commit" --strip-components=1
    picked+=("$commit")
done < <(git log --format=%h -- local_app/version.js)

if [ "${#picked[@]}" -eq 0 ]; then
    echo "以前の版が見つかりません（git の履歴が浅い可能性。CI は fetch-depth: 0 にする）" >&2
    exit 1
fi

{
    printf '['
    for i in "${!picked[@]}"; do
        c=${picked[$i]}
        [ "$i" -gt 0 ] && printf ','
        printf '{"commit":"%s","date":"%s"}' "$c" "$(git log -1 --format=%cI "$c")"
    done
    printf ']\n'
} > "$OUT/versions.json"
echo "以前の版: ${picked[*]}"
