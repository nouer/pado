/**
 * csp.e2e.test.js - 本番と同じ CSP（style-src 'self'。'unsafe-inline' なし）の下で、全画面を開いて違反が無いことを確かめる
 * 配信は nginx（pado-app）。CSP の値は local_app/vercel.json と同じであること（本番の Vercel と揃える）も確かめる。
 * 画面は tools/screens.js の場面の一覧（4つのタブ・各画面・更新のバナー・トースト・印刷）と、
 * 配る HTML（マニュアル・紹介・お知らせ・ユースケース紹介）。各場面は新しいコンテキストで開き、ほかに頼らない。
 *
 * 仕様トレーサビリティ: docs/test_specification.md（3.15 CSP）
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { createHarness, BASE_URL } = require('../tools/e2e_helpers');
const { APP_SCENES, PAGES } = require('../tools/screens');
const csp = require('../tools/csp_guard');

const VERCEL_JSON = JSON.parse(fs.readFileSync(path.join(__dirname, 'vercel.json'), 'utf-8'));
const EXPECTED_CSP = VERCEL_JSON.headers[0].headers.find(h => h.key === 'Content-Security-Policy').value;

function headersOf(url) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: 15000 }, (res) => { res.resume(); res.on('end', () => resolve(res.headers)); });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

describe('CSP E2E（style-src から unsafe-inline を外した状態）', () => {
    const h = createHarness({ label: 'csp' });
    jest.setTimeout(120000);
    beforeAll(h.launch, 90000);
    afterAll(h.close);
    afterEach(h.closeContext);

    test('CSP-001: 本番（vercel.json）の CSP は style-src \'self\' で unsafe-inline を含まず、nginx も同じ CSP を全ファイルで返す', async () => {
        expect(EXPECTED_CSP).toMatch(/(^|;)\s*style-src 'self';/);
        expect(EXPECTED_CSP).not.toMatch(/unsafe-inline/);
        for (const p of ['/', '/index.html', '/script.js', '/style.css', '/sw.js', '/manual.html', '/promotion.html', '/notify.html', '/usecases_showcase.html', '/docs.css', '/notify.css']) {
            const headers = await headersOf(`${BASE_URL}${p}`);
            expect({ p, csp: headers['content-security-policy'] }).toEqual({ p, csp: EXPECTED_CSP });
        }
    });

    for (const [width, height] of [[375, 667], [1280, 800]]) {
        for (const [name, open] of APP_SCENES) {
            test(`CSP-002: ${width}px「${name}」を開いても CSP の違反が無い`, async () => {
                await h.openFreshPage({ viewport: { width, height } });
                await h.page.waitForFunction(() => !!document.querySelector('#doc-list [data-action="doc-detail"]'), { polling: 50 });
                await open(h.page);
                await h.waitIdle();
                csp.expectNone(h.page, name);
            });
        }
        for (const html of PAGES) {
            test(`CSP-003: ${width}px ${html} を開いても CSP の違反が無く、外の CSS が効いている`, async () => {
                await h.openFreshPage({ url: `${BASE_URL}/${html}`, viewport: { width, height }, waitApp: false, allowNotify: true });
                await h.page.waitForFunction(() => document.readyState === 'complete', { polling: 50 });
                expect(await h.page.evaluate(() => document.querySelectorAll('style').length)).toBe(0);
                expect(await h.page.evaluate(() => document.styleSheets.length)).toBeGreaterThan(0);
                csp.expectNone(h.page, html);
            });
        }
    }

    test('CSP-004: 配る HTML に style 要素・style 属性が無い（JS が組み立てる HTML の style 属性も無い）', () => {
        const files = fs.readdirSync(__dirname).filter(f => f.endsWith('.html'));
        for (const f of files) {
            const text = fs.readFileSync(path.join(__dirname, f), 'utf-8');
            expect({ f, style: /<style[\s>]/i.test(text), attr: /\sstyle\s*=/i.test(text) }).toEqual({ f, style: false, attr: false });
        }
        const js = fs.readFileSync(path.join(__dirname, 'script.js'), 'utf-8');
        expect(js.match(/style\s*=\s*["'\\]/g) || []).toEqual([]);
        expect(js).not.toMatch(/setAttribute\(\s*['"]style['"]/);
    });
});
