'use strict';
/**
 * 配信するファイルを変えたのに Service Worker の版（sw.js の CACHE_NAME）を上げ忘れていないかを見る。
 *
 *   node tools/check_sw_version.js hash    # 今の配信ファイルの中身から作る版の印（12桁）を出す
 *   node tools/check_sw_version.js check   # sw.js の CACHE_NAME がその印で終わっていなければ失敗（scripts/test.sh が呼ぶ）
 *
 * なぜ要るか: sw.js は全ファイルをキャッシュから先に返す。sw.js が1バイトも変わらないまま配信を変えると、
 * すでに入れた端末は古い版を出し続け、更新の案内も出ない（2026-03-16 の修正が 12-06 まで届かなかった）。
 * 印は配信ファイル（テスト・version.js を除く。sw.js は CACHE_NAME の行を除く）の中身から作るので、
 * 中身が変われば必ず変わり、変わらなければ同じになる。scripts/generate_version.sh がこの印を CACHE_NAME に書く。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const APP_DIR = process.env.PADO_APP_DIR || path.join(__dirname, '..', 'local_app');
const CACHE_NAME_RE = /const CACHE_NAME = '([^']*)'/;

/** 配信しないファイル（テスト）と、版そのものを書くファイル */
function excluded(rel) {
    return /\.(test|spec)\.js$/.test(rel) || rel === 'version.js';
}

/** git が無視していて配信されないディレクトリ。ここに写しを書き出したまま版を作っても、印が変わらないようにする */
const NOT_SERVED_DIRS = new Set(['test-results', 'coverage', 'node_modules']);

function listFiles(dir, base = dir) {
    const out = [];
    for (const name of fs.readdirSync(dir).sort()) {
        // git が無視する書き出し先（テストの写し・到達率など）とドットファイルは配信されないので、印に入れない
        if (name.startsWith('.') || NOT_SERVED_DIRS.has(name)) continue;
        const full = path.join(dir, name);
        const rel = path.relative(base, full).split(path.sep).join('/');
        if (fs.statSync(full).isDirectory()) out.push(...listFiles(full, base));
        else if (!excluded(rel)) out.push(rel);
    }
    return out;
}

function contentHash(dir = APP_DIR) {
    const h = crypto.createHash('sha256');
    for (const rel of listFiles(dir)) {
        let body = fs.readFileSync(path.join(dir, rel));
        if (rel === 'sw.js') body = Buffer.from(body.toString('utf-8').replace(CACHE_NAME_RE, "const CACHE_NAME = ''"));
        h.update(rel).update('\0').update(body).update('\0');
    }
    return h.digest('hex').slice(0, 12);
}

function check(dir = APP_DIR) {
    const sw = fs.readFileSync(path.join(dir, 'sw.js'), 'utf-8');
    const m = sw.match(CACHE_NAME_RE);
    const hash = contentHash(dir);
    if (!m) return { ok: false, message: 'sw.js に CACHE_NAME がありません' };
    if (!m[1].endsWith(`-${hash}`)) {
        return {
            ok: false,
            message: `配信ファイルが変わったのに Service Worker の版が上がっていません（CACHE_NAME '${m[1]}'、中身の印 ${hash}）。` +
                'bash scripts/generate_version.sh を実行して、version.js・sw.js も一緒にコミットしてください'
        };
    }
    return { ok: true, message: `Service Worker の版は配信ファイルの中身と一致しています（${m[1]}）` };
}

module.exports = { contentHash, check, listFiles };

if (require.main === module) {
    const cmd = process.argv[2];
    const dir = process.argv[3] || APP_DIR;
    if (cmd === 'hash') {
        console.log(contentHash(dir));
    } else if (cmd === 'check') {
        const r = check(dir);
        (r.ok ? console.log : console.error)(r.message);
        process.exit(r.ok ? 0 : 1);
    } else {
        console.error('使い方: node tools/check_sw_version.js hash|check [local_app のディレクトリ]');
        process.exit(2);
    }
}
