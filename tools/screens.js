'use strict';
/**
 * 主要な画面を決まった幅で撮る（見た目の変更の前後を画素で比べるため）。テスト用コンテナの中で動かす。
 *
 *   node tools/screens.js <配る local_app のディレクトリ> <出力先>
 *
 * 撮るもの（幅 375・1280 の両方）: 4つのタブ・各画面（帳票の編集・詳細・削除の確認・取引先と品目の登録と詳細・確認）・
 * 更新のバナー・トースト・印刷（領収書・A4）・マニュアル・紹介・お知らせ・ユースケース紹介。
 * 前後で同じ絵になるよう、version.js の buildTime は固定の値に差し替えて配る。アニメーションは終わるまで待つ。
 * 固定の時間は待たない（起動の印・処理中の印・アニメーションの終わりを待つ）。
 */
const puppeteer = require('puppeteer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startVersionServer } = require('./version_server');

const WIDTHS = [[375, 667], [1280, 800]];

function prepareRoot(src) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pado-screens-'));
    fs.cpSync(src, dir, { recursive: true, filter: (p) => !/\.(test|spec)\.js$/.test(p) });
    fs.writeFileSync(path.join(dir, 'version.js'), 'window.APP_INFO = { version: "1.0.0", buildTime: "SCREENSHOT" };\n');
    return dir;
}

async function settle(page) {
    await page.waitForFunction(() => !document.documentElement.dataset.pending, { polling: 50 });
    await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity), { polling: 50 });
    await page.evaluate(() => document.fonts.ready);
}

/** 撮る場面。open は app を開いた page を受け取り、その場面にする */
const APP_SCENES = [
    ['tab-documents', async () => {}],
    ['tab-partners', (p) => p.evaluate(() => document.querySelector('[data-tab="partners"]').click())],
    ['tab-items', (p) => p.evaluate(() => document.querySelector('[data-tab="items"]').click())],
    ['tab-settings', (p) => p.evaluate(() => document.querySelector('[data-tab="settings"]').click())],
    ['doc-editor-new', async (p) => {
        await p.evaluate(() => { document.querySelector('.sub-tab-btn[data-doc-type="invoice"]').click(); });
        await p.waitForFunction(() => document.getElementById('doc-list').dataset.docType === 'invoice', { polling: 50 });
        await p.evaluate(() => document.getElementById('btn-new-doc').click());
        await p.waitForFunction(() => document.getElementById('doc-number').value === '(自動採番)', { polling: 50 });
    }],
    ['doc-editor-edit', async (p) => {
        await p.evaluate(() => document.querySelector('#doc-list [data-action="doc-edit"]').click());
        await p.waitForFunction(() => getComputedStyle(document.getElementById('doc-editor-overlay')).display !== 'none' && document.getElementById('doc-number').value !== '(自動採番)', { polling: 50 });
    }],
    ['doc-detail', async (p) => {
        await p.evaluate(() => document.querySelector('#doc-list [data-action="doc-detail"]').click());
        await p.waitForFunction(() => getComputedStyle(document.getElementById('doc-detail-overlay')).display !== 'none', { polling: 50 });
    }],
    ['doc-delete-confirm', async (p) => {
        await p.evaluate(() => document.querySelector('#doc-list [data-action="doc-delete"]').click());
        await p.waitForFunction(() => getComputedStyle(document.getElementById('confirm-dialog')).display !== 'none', { polling: 50 });
    }],
    ['partner-form', async (p) => {
        await p.evaluate(() => document.querySelector('[data-tab="partners"]').click());
        await p.evaluate(() => document.getElementById('btn-new-partner').click());
        await p.waitForFunction(() => getComputedStyle(document.getElementById('partner-form-overlay')).display !== 'none', { polling: 50 });
    }],
    ['partner-detail', async (p) => {
        await p.evaluate(() => document.querySelector('[data-tab="partners"]').click());
        await p.waitForFunction(() => !!document.querySelector('[data-action="partner-detail"]'), { polling: 50 });
        await p.evaluate(() => document.querySelector('[data-action="partner-detail"]').click());
        await p.waitForFunction(() => getComputedStyle(document.getElementById('partner-detail-overlay')).display !== 'none', { polling: 50 });
    }],
    ['item-form', async (p) => {
        await p.evaluate(() => document.querySelector('[data-tab="items"]').click());
        await p.evaluate(() => document.getElementById('btn-new-item').click());
        await p.waitForFunction(() => getComputedStyle(document.getElementById('item-form-overlay')).display !== 'none', { polling: 50 });
    }],
    ['item-detail', async (p) => {
        await p.evaluate(() => document.querySelector('[data-tab="items"]').click());
        await p.waitForFunction(() => !!document.querySelector('[data-action="item-detail"]'), { polling: 50 });
        await p.evaluate(() => document.querySelector('[data-action="item-detail"]').click());
        await p.waitForFunction(() => getComputedStyle(document.getElementById('item-detail-overlay')).display !== 'none', { polling: 50 });
    }],
    ['update-banner', (p) => p.evaluate(() => showUpdateBanner())],
    ['toast-error', (p) => p.evaluate(() => showToast('保存できませんでした: 取引先名を入力してください', 'error'))],
    ['print-a4', async (p) => {
        const id = await p.evaluate(() => document.querySelector('#doc-list [data-action="doc-print"]').dataset.id);
        await p.evaluate((i) => printDocument(i), id);
        await p.emulateMediaType('print');
    }],
    ['print-receipt', async (p) => {
        await p.evaluate(() => document.querySelector('.sub-tab-btn[data-doc-type="receipt"]').click());
        await p.waitForFunction(() => document.getElementById('doc-list').dataset.docType === 'receipt' && !!document.querySelector('#doc-list [data-action="doc-print"]'), { polling: 50 });
        const id = await p.evaluate(() => document.querySelector('#doc-list [data-action="doc-print"]').dataset.id);
        await p.evaluate((i) => printDocument(i), id);
        await p.emulateMediaType('print');
    }]
];
const PAGES = ['manual.html', 'promotion.html', 'notify.html', 'usecases_showcase.html'];

async function main(src, out) {
    fs.mkdirSync(out, { recursive: true });
    const root = prepareRoot(src);
    const server = await startVersionServer(root);
    const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--font-render-hinting=none'] });
    const shots = [];
    try {
        for (const [width, height] of WIDTHS) {
            for (const [name, open] of APP_SCENES) {
                const context = await browser.createIncognitoBrowserContext();
                const page = await context.newPage();
                await page.setViewport({ width, height });
                await page.evaluateOnNewDocument(() => { window.print = () => {}; window.open = () => null; });
                await page.setRequestInterception(true);
                page.on('request', r => (new URL(r.url()).pathname === '/notify.html' && r.resourceType() === 'fetch') ? r.abort() : r.continue());
                await page.goto(server.url, { waitUntil: 'domcontentloaded' });
                await page.waitForFunction(() => document.body.dataset.appReady === 'true', { polling: 50 });
                await settle(page);
                // 起動のお知らせ（サンプルの取り込み）は閉じてから撮る
                await page.evaluate(() => { const t = document.getElementById('toast'); if (t.style.display !== 'none') document.getElementById('toast-close').click(); });
                await page.waitForFunction(() => !!document.querySelector('#doc-list [data-action="doc-detail"]'), { polling: 50 });
                await open(page);
                await settle(page);
                const file = path.join(out, `${name}-${width}.png`);
                await page.screenshot({ path: file, fullPage: name.startsWith('tab-') || name.startsWith('print-') });
                shots.push(file);
                await context.close();
            }
            for (const html of PAGES) {
                const context = await browser.createIncognitoBrowserContext();
                const page = await context.newPage();
                await page.setViewport({ width, height });
                await page.goto(`${server.url}/${html}`, { waitUntil: 'load' });
                await settle(page);
                const file = path.join(out, `${html.replace('.html', '')}-${width}.png`);
                await page.screenshot({ path: file, fullPage: true });
                shots.push(file);
                await context.close();
            }
        }
    } finally {
        await browser.close();
        await server.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
    console.log(`${shots.length} 枚を ${out} に撮りました`);
}

module.exports = { APP_SCENES, PAGES, main };

if (require.main === module) {
    const [src, out] = process.argv.slice(2);
    if (!src || !out) { console.error('使い方: node tools/screens.js <local_app のディレクトリ> <出力先>'); process.exit(2); }
    main(src, out).catch((e) => { console.error(e); process.exit(1); });
}
