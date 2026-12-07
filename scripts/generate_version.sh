#!/bin/bash
cd "$(dirname "$0")/.."

# Extract version from package.json
if [ -f "package.json" ]; then
    VERSION=$(grep -o '"version": "[^"]*"' package.json | cut -d'"' -f4)
else
    VERSION="unknown"
fi

# NOTE:
# - ビルド環境が alpine 等で tzdata が入っていない場合、`TZ=Asia/Tokyo` が解決できず
#   UTCのままになり「JST表記なのに9時間ズレる」ことがあります。
# - zoneinfo が使える場合は Asia/Tokyo を使い、使えない場合は POSIX TZ 文字列(JST-9)でフォールバックします。
if TZ='Asia/Tokyo' date +%z 2>/dev/null | grep -q '^+0900$'; then
    BUILD_TZ='Asia/Tokyo'
else
    BUILD_TZ='JST-9'
fi

BUILD_TIME=$(TZ="$BUILD_TZ" date "+%Y-%m-%d %H:%M:%S JST")

echo "Generating version.js with Version: $VERSION, Build Time: $BUILD_TIME"

cat > local_app/version.js <<EOF
window.APP_INFO = {
    version: "$VERSION",
    buildTime: "$BUILD_TIME"
};
EOF

# Service Worker の CACHE_NAME を、バージョン＋配信ファイルの中身の印で更新する。
# 中身が変われば必ず変わる（sw.js が変わらないと、入れた端末は古い版を出し続ける）。
# scripts/test.sh の「Service Worker の版」の段が、この印と中身が合っているかを確かめる
CONTENT_HASH=$(node tools/check_sw_version.js hash)
CACHE_NAME="pado-v${VERSION}-${CONTENT_HASH}"
sed -i "s|const CACHE_NAME = 'pado-[^']*'|const CACHE_NAME = '${CACHE_NAME}'|" local_app/sw.js
echo "Updated sw.js CACHE_NAME: ${CACHE_NAME}"
