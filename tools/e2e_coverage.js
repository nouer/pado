'use strict';
/**
 * E2E の間に script.js のどこまでが実際に動いたかを集めて、行の到達率を出す。
 *
 * テスト側:
 *   const cov = require('../tools/e2e_coverage');
 *   await cov.start(page);            // goto の前に
 *   await cov.save(page, 'e2e');      // page / context / browser を閉じる前に
 *
 * 集計（scripts/test.sh が呼ぶ）:
 *   node tools/e2e_coverage.js reset   # 前回の記録を消す
 *   node tools/e2e_coverage.js report  # 行の到達率と、動いていない関数の一覧を出す
 *
 * 環境変数:
 *   E2E_COVERAGE=0        記録しない
 *   E2E_COVERAGE_DIR      記録の置き場（既定 /app/coverage-e2e。docker compose の名前付きボリューム）
 *   E2E_COVERAGE_MIN      行の到達率（%）がこれを下回ったら report を失敗にする
 *
 * 行の数え方（近似）: 空行・コメントだけの行・括弧と区切りだけの行は数えない。
 * 残りの行は、行の中の空白でない文字のどれかが「動いた範囲」に入っていれば到達とする。
 * 範囲は CDP の Profiler.takePreciseCoverage（V8 のブロック単位の記録）の生の記録から作る。
 *
 * 注意: 同じページで2回目以降に読み込んだ script.js は、V8 のキャッシュから関数が戻され、
 * 呼ばれた関数の一部が「ブロック単位の情報なし（関数まるごと1回）」で報告される。
 * それを丸ごと到達とすると catch などの通っていない枝まで到達になり水増しになるので、
 * ブロック単位の情報が無い関数は、関数の頭の行だけを到達とする（少なめに数える）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OUT_DIR = process.env.E2E_COVERAGE_DIR || path.join(__dirname, '..', 'coverage-e2e');
const SCRIPT_PATH = path.join(__dirname, '..', 'local_app', 'script.js');
const TARGET_PATH = '/script.js';
const enabled = () => process.env.E2E_COVERAGE !== '0';
let seq = 0;

/**
 * goto の前に呼ぶ。再読み込みをまたいで記録を続ける。
 * Chrome 158 では、移動で捨てた文書のスクリプトの記録は takePreciseCoverage に残らない
 * （古い Chrome は残していた）。そこで自前の CDP セッションで記録を取り、page.goto・page.reload・
 * page.goBack・page.goForward の前に、それまでの記録を取り出して貯めておく。
 * アプリ自身の location.reload() で捨てた文書の記録は取れない（少なめに数える側に倒れる）
 */
async function start(page) {
    if (!enabled() || !page || page.__padoCoverage) return;
    const client = await page.target().createCDPSession();
    const state = { client, ranges: [], sha1: null, urls: new Map() };
    client.on('Debugger.scriptParsed', (e) => { state.urls.set(e.scriptId, e.url); });
    await client.send('Profiler.enable');
    await client.send('Debugger.enable');
    await client.send('Debugger.setSkipAllPauses', { skip: true });
    await client.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    page.__padoCoverage = state;
    for (const name of ['goto', 'reload', 'goBack', 'goForward']) {
        const original = page[name].bind(page);
        page[name] = async (...args) => {
            await flush(page);
            return original(...args);
        };
    }
}

/** ここまでの script.js の記録を取り出して貯める（V8 の回数は取り出すたびに 0 に戻るが、到達の和を取るので困らない） */
async function flush(page) {
    const state = page && page.__padoCoverage;
    if (!state || page.isClosed()) return;
    let result;
    try {
        ({ result } = await state.client.send('Profiler.takePreciseCoverage'));
    } catch (e) {
        console.warn('[e2e-coverage] 記録を取り出せませんでした:', e.message);
        return;
    }
    for (const script of result) {
        const url = script.url || state.urls.get(script.scriptId) || '';
        let pathname;
        try { pathname = new URL(url).pathname; } catch (e) { continue; }
        if (pathname !== TARGET_PATH) continue;
        let text;
        try {
            ({ scriptSource: text } = await state.client.send('Debugger.getScriptSource', { scriptId: script.scriptId }));
        } catch (e) {
            continue;   // 文書と一緒に捨てられた
        }
        const sha1 = crypto.createHash('sha1').update(text).digest('hex');
        // 古い版を配ったテスト（アップデートの E2E）の script.js は数えない。今の版だけを貯める
        if (state.sha1 && state.sha1 !== sha1) continue;
        if (!state.sha1) {
            const current = crypto.createHash('sha1').update(fs.readFileSync(SCRIPT_PATH, 'utf-8')).digest('hex');
            if (sha1 !== current) continue;
            state.sha1 = sha1;
        }
        state.ranges.push(...usedRanges(text, script.functions));
    }
}

/** 記録を止めて、script.js の動いた範囲をファイルへ書く。閉じる前に呼ぶ */
async function save(page, label) {
    const state = page && page.__padoCoverage;
    if (!state) return;
    await flush(page);
    page.__padoCoverage = null;
    if (!page.isClosed()) {
        await state.client.send('Profiler.stopPreciseCoverage').catch(() => {});
        await state.client.detach().catch(() => {});
    }
    if (!state.sha1) return;
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, `${label}-${process.pid}-${++seq}.json`);
    fs.writeFileSync(file, JSON.stringify({ sha1: state.sha1, ranges: state.ranges }));
}

/**
 * V8 の関数ごとの記録（入れ子の範囲と回数）から、実行された範囲 [start,end) の並びを作る。
 * 範囲は入れ子なので、外側から順に塗り、内側の回数で上書きする。
 * ブロック単位の情報が無い関数は、中身を未到達として塗り、頭の行だけを到達にする。
 */
function usedRanges(text, functions) {
    const paint = [];
    for (const fn of functions) {
        if (fn.isBlockCoverage) {
            for (const r of fn.ranges) paint.push(r);
            continue;
        }
        const whole = fn.ranges[0];
        if (!whole || fn.ranges.length > 1) {
            for (const r of fn.ranges) paint.push(r);
            continue;
        }
        if (whole.startOffset === 0 && whole.endOffset >= text.length) {
            paint.push(whole);   // スクリプトのトップレベル（読み込んだ時点で必ず1回動く）
            continue;
        }
        paint.push({ startOffset: whole.startOffset, endOffset: whole.endOffset, count: 0 });
        if (whole.count > 0) {
            const nl = text.indexOf('\n', whole.startOffset);
            const headEnd = nl === -1 ? whole.endOffset : Math.min(nl, whole.endOffset);
            paint.push({ startOffset: whole.startOffset, endOffset: headEnd, count: whole.count, head: true });
        }
    }
    // 外側（長い範囲）から塗る。同じ長さなら頭の行の印を後に
    paint.sort((a, b) => (b.endOffset - b.startOffset) - (a.endOffset - a.startOffset) || (a.head ? 1 : 0) - (b.head ? 1 : 0));
    const counts = new Uint8Array(text.length);
    for (const r of paint) counts.fill(r.count > 0 ? 1 : 0, Math.max(0, r.startOffset), Math.min(text.length, r.endOffset));
    const out = [];
    let start = -1;
    for (let i = 0; i <= text.length; i++) {
        const on = i < text.length && counts[i] === 1;
        if (on && start === -1) start = i;
        if (!on && start !== -1) { out.push({ start, end: i }); start = -1; }
    }
    return out;
}

/** 数えない行か（空行・コメント・括弧と区切りだけ） */
function isIgnorableLine(trimmed, inBlockComment) {
    if (inBlockComment) return true;
    if (trimmed === '') return true;
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) return true;
    return /^[{}()[\];,]*$/.test(trimmed);
}

/** 動いた範囲（[start,end) の並び）を、文字ごとの到達の印にする */
function markCovered(length, files) {
    const covered = new Uint8Array(length);
    for (const f of files) {
        for (const r of f.ranges) {
            for (let i = Math.max(0, r.start); i < Math.min(length, r.end); i++) covered[i] = 1;
        }
    }
    return covered;
}

/** 行ごとに { line, text, counted, reached } を返す */
function analyseLines(source, covered) {
    const lines = [];
    let offset = 0;
    let inBlock = false;
    for (const [idx, text] of source.split('\n').entries()) {
        const trimmed = text.trim();
        const startsBlock = !inBlock && trimmed.startsWith('/*');
        const counted = !isIgnorableLine(trimmed, inBlock);
        if (startsBlock && !trimmed.includes('*/')) inBlock = true;
        else if (inBlock && trimmed.includes('*/')) inBlock = false;
        let reached = false;
        if (counted) {
            for (let i = 0; i < text.length; i++) {
                if (!/\s/.test(text[i]) && covered[offset + i]) { reached = true; break; }
            }
        }
        lines.push({ line: idx + 1, text, counted, reached });
        offset += text.length + 1;
    }
    return lines;
}

/** トップレベルの関数ごとの到達（関数の始まりの行から、次の関数の手前まで） */
function functionsSummary(lines) {
    const starts = [];
    for (const l of lines) {
        const m = l.text.match(/^(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/);
        if (m) starts.push({ name: m[1], line: l.line });
    }
    return starts.map((s, i) => {
        const end = i + 1 < starts.length ? starts[i + 1].line : lines.length + 1;
        const body = lines.slice(s.line - 1, end - 1).filter(l => l.counted);
        const reached = body.filter(l => l.reached).length;
        return { name: s.name, line: s.line, total: body.length, reached };
    });
}

function report() {
    const source = fs.readFileSync(SCRIPT_PATH, 'utf-8');
    const sha1 = crypto.createHash('sha1').update(source).digest('hex');
    const files = fs.existsSync(OUT_DIR)
        ? fs.readdirSync(OUT_DIR).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf-8')))
        : [];
    const usable = files.filter(f => f.sha1 === sha1);
    if (usable.length === 0) {
        console.error(`[e2e-coverage] script.js の記録がありません（記録 ${files.length} 件、うち今の script.js と一致 0 件）`);
        return 1;
    }
    if (usable.length !== files.length) {
        console.warn(`[e2e-coverage] 今の script.js と中身が違う記録 ${files.length - usable.length} 件を除きました`);
    }
    const lines = analyseLines(source, markCovered(source.length, usable));
    const counted = lines.filter(l => l.counted);
    const reached = counted.filter(l => l.reached);
    const pct = (reached.length / counted.length) * 100;
    console.log(`script.js の行の到達率（E2E）: ${pct.toFixed(1)}% （${reached.length} / ${counted.length} 行、記録 ${usable.length} 件）`);

    const fns = functionsSummary(lines);
    const notRun = fns.filter(f => f.total > 0 && f.reached === 0);
    const partial = fns.filter(f => f.reached > 0 && f.reached < f.total)
        .sort((a, b) => (a.reached / a.total) - (b.reached / b.total));
    console.log(`\n一度も動いていない関数（${notRun.length} 件）:`);
    for (const f of notRun) console.log(`  ${f.name}  (L${f.line}, ${f.total} 行)`);
    console.log('\n一部だけ動いた関数（到達の低い順・上位30件）:');
    for (const f of partial.slice(0, 30)) {
        console.log(`  ${f.name}  (L${f.line}) ${f.reached}/${f.total} 行 ${((f.reached / f.total) * 100).toFixed(0)}%`);
    }
    if (process.env.E2E_COVERAGE_VERBOSE === '1') {
        console.log('\n到達していない行:');
        for (const l of counted.filter(x => !x.reached)) console.log(`  L${l.line}: ${l.text.trim().slice(0, 100)}`);
    }

    const min = Number(process.env.E2E_COVERAGE_MIN || 0);
    if (min > 0 && pct < min) {
        console.error(`\n!!! 行の到達率 ${pct.toFixed(1)}% が下限 ${min}% を下回りました`);
        return 1;
    }
    return 0;
}

function reset() {
    // 置き場はボリュームのマウント先なので、置き場そのものは消さず中の記録だけを消す
    fs.mkdirSync(OUT_DIR, { recursive: true });
    for (const f of fs.readdirSync(OUT_DIR)) {
        if (f.endsWith('.json')) fs.rmSync(path.join(OUT_DIR, f), { force: true });
    }
    return 0;
}

module.exports = { start, save, flush, usedRanges, analyseLines, markCovered, functionsSummary };

if (require.main === module) {
    const cmd = process.argv[2];
    const code = cmd === 'reset' ? reset() : cmd === 'report' ? report() : (console.error('使い方: node tools/e2e_coverage.js reset|report'), 2);
    process.exit(code);
}
