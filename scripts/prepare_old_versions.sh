#!/bin/bash
# アップデートの E2E（local_app/update.e2e.test.js）が配る「以前の版」を git から取り出す。
#
#   bash scripts/prepare_old_versions.sh
#
# 配るのは本番（https://pado.ash.osaka）へ出したことのある版だけ（UPDATE_FROM_COMMITS。新しい順）。
# 利用者の端末に入っているのは本番へ出した版で、途中のコミットの版は誰の端末にも無い。
# 本番へ出したら、そのコミットを先頭に足す（古いものは残す: 古い版のままの端末が残っている）。
# 今の作業ツリーと version.js が同じもの（＝今の版そのもの）は飛ばす。
# 一覧は .e2e-versions/versions.json（新しい順）。CI では履歴が要る（actions/checkout の fetch-depth: 0）
cd "$(dirname "$0")/.."
set -euo pipefail

# 本番へ出したコミット（git reflog show origin/main の push の記録。新しい順）
UPDATE_FROM_COMMITS="${UPDATE_FROM_COMMITS:-49d8ccf 1a19cfd 6a538cf 1e75266}"
OUT=.e2e-versions
CURRENT_SHA=$(git hash-object local_app/version.js)

rm -rf "$OUT"
mkdir -p "$OUT"

picked=()
for commit in ${UPDATE_FROM_COMMITS}; do
    sha=$(git rev-parse "${commit}:local_app/version.js" 2>/dev/null) || {
        echo "以前の版 ${commit} が git にありません（履歴が浅い可能性。CI は fetch-depth: 0 にする）" >&2
        exit 1
    }
    [ "$sha" = "$CURRENT_SHA" ] && continue
    mkdir -p "$OUT/$commit"
    git archive "$commit" local_app | tar -x -C "$OUT/$commit" --strip-components=1
    picked+=("$commit")
done

if [ "${#picked[@]}" -eq 0 ]; then
    echo "以前の版が見つかりません" >&2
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
