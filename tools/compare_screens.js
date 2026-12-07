'use strict';
/**
 * tools/screens.js で撮った前後の写しを画素で比べる。
 *
 *   node tools/compare_screens.js <前のディレクトリ> <後のディレクトリ> <差の画像の出力先>
 *
 * 1枚ごとに「違う画素の数・割合・大きさの違い」を出し、差があれば赤で印を付けた画像を書く。
 * 差の有無で終了コードは変えない（差は目で見て、意図した差かを確かめる）。
 */
const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');
const pixelmatch = require('pixelmatch');

function compare(beforeDir, afterDir, diffDir) {
    fs.mkdirSync(diffDir, { recursive: true });
    const names = fs.readdirSync(beforeDir).filter(f => f.endsWith('.png')).sort();
    const rows = [];
    for (const name of names) {
        const afterFile = path.join(afterDir, name);
        if (!fs.existsSync(afterFile)) { rows.push({ name, result: '後の写しが無い' }); continue; }
        const a = PNG.sync.read(fs.readFileSync(path.join(beforeDir, name)));
        const b = PNG.sync.read(fs.readFileSync(afterFile));
        if (a.width !== b.width || a.height !== b.height) {
            rows.push({ name, result: `大きさが違う ${a.width}x${a.height} → ${b.width}x${b.height}` });
            continue;
        }
        const diff = new PNG({ width: a.width, height: a.height });
        const n = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1 });
        if (n > 0) fs.writeFileSync(path.join(diffDir, name), PNG.sync.write(diff));
        rows.push({ name, result: n === 0 ? '差なし' : `${n} 画素（${((n / (a.width * a.height)) * 100).toFixed(3)}%）` });
    }
    for (const f of fs.readdirSync(afterDir).filter(f => f.endsWith('.png'))) {
        if (!names.includes(f)) rows.push({ name: f, result: '前の写しが無い' });
    }
    return rows;
}

if (require.main === module) {
    const [beforeDir, afterDir, diffDir] = process.argv.slice(2);
    if (!beforeDir || !afterDir || !diffDir) {
        console.error('使い方: node tools/compare_screens.js <前> <後> <差の出力先>');
        process.exit(2);
    }
    for (const r of compare(beforeDir, afterDir, diffDir)) console.log(`${r.name}\t${r.result}`);
}

module.exports = { compare };
