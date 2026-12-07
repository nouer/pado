/**
 * update.e2e.test.js - 古い版を入れた端末が、新しい版に移る流れの E2E（2026-12-07 依頼者「アップデート周りはなにかおかしい」）
 *
 * ほかの E2E は毎回まっさらなブラウザで動くので、「古い版を入れた端末が新しい版に移る」流れを確かめていなかった。
 * ここでは本番と同じ形の配信（tools/version_server.js。Vercel と同じヘッダー・Cache-Control・ETag）で、
 *   1. 以前の版（scripts/prepare_old_versions.sh が git から取り出した直近の版。.e2e-versions/）を配り、
 *      同じプロファイル（userDataDir）で開いて Service Worker とキャッシュを入れ、データも入れる
 *   2. 配信を今の版に替え、開き直す・タブを戻す・「更新を確認」を押す・2つのタブ・つながらないとき、の各場面で
 *      バナー・再読込・表示される版・読み込んだファイル（新旧が混ざっていないか）・データを確かめる
 * 今の版から「次の版」（今の版の CACHE_NAME と buildTime だけを変えた写し）への移り方も確かめる。
 * これは今の版の更新の処理（registerServiceWorker・applyUpdate）がそのまま次の移り方を決めるため。
 *
 * 各テストは自分のプロファイルと配信で始め、ほかのテストに頼らない。
 * 仕様トレーサビリティ: docs/test_specification.md（3.14 アップデート）
 */
const puppeteer = require('puppeteer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { startVersionServer } = require('../tools/version_server');
// 配った版の CSP の違反が1件でもあれば、そのテストを失敗にする
const csp = require('../tools/csp_guard');

const CURRENT_DIR = __dirname;
const VERSIONS_DIR = process.env.E2E_VERSIONS_DIR || path.join(__dirname, '..', 'e2e-versions');
const TRACKED = ['/index.html', '/script.js', '/style.css', '/version.js', '/pado.calc.js'];
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pado-update-'));

const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

/** 以前の版の一覧（新しい順）。無ければテストを失敗にする（黙って飛ばさない） */
function oldVersions() {
    const list = path.join(VERSIONS_DIR, 'versions.json');
    if (!fs.existsSync(list)) throw new Error(`以前の版がありません: ${list}（scripts/prepare_old_versions.sh を先に実行する）`);
    return JSON.parse(fs.readFileSync(list, 'utf-8')).map(v => ({ name: v.commit, dir: path.join(VERSIONS_DIR, v.commit) }));
}

/** 今の版の写しを作り、sw.js の CACHE_NAME と version.js の buildTime だけを変えた「次の版」にする */
function makeNextVersion() {
    const dir = path.join(TMP, 'next');
    fs.cpSync(CURRENT_DIR, dir, { recursive: true, filter: (src) => !/\.(test|spec)\.js$/.test(src) });
    const sw = fs.readFileSync(path.join(dir, 'sw.js'), 'utf-8');
    fs.writeFileSync(path.join(dir, 'sw.js'), sw.replace(/const CACHE_NAME = '([^']*)'/, "const CACHE_NAME = '$1-next'"));
    const ver = fs.readFileSync(path.join(dir, 'version.js'), 'utf-8');
    fs.writeFileSync(path.join(dir, 'version.js'), ver.replace(/buildTime: "[^"]*"/, 'buildTime: "E2E-NEXT"'));
    return { name: 'next', dir };
}

/** 版のディレクトリの、追うファイルの中身の印 → その中身を持つ版の名前（'|' つなぎ。中身が同じ版は両方入る） */
function labelsOf(versions) {
    const labels = {};
    for (const v of versions) {
        for (const f of TRACKED) {
            const key = sha1(fs.readFileSync(path.join(v.dir, f)));
            labels[key] = labels[key] ? `${labels[key]}|${v.name}` : v.name;
        }
    }
    return labels;
}
const buildTimeOf = (dir) => fs.readFileSync(path.join(dir, 'version.js'), 'utf-8').match(/buildTime: "([^"]*)"/)[1];

describe('アップデート E2E（古い版→新しい版）', () => {
    jest.setTimeout(180000);
    let server;
    const browsers = [];
    const trackedPages = [];

    beforeAll(async () => { server = await startVersionServer(CURRENT_DIR); });
    afterEach(async () => {
        const violations = trackedPages.splice(0).flatMap(p => csp.take(p));
        while (browsers.length) await browsers.pop().close().catch(() => {});
        server.setDown(false);
        if (violations.length > 0) throw new Error(`CSP の違反が ${violations.length} 件ありました:\n${violations.join('\n')}`);
    });
    afterAll(async () => {
        if (server) await server.close();
        fs.rmSync(TMP, { recursive: true, force: true });
    });

    async function launch(profile) {
        const browser = await puppeteer.launch({
            headless: 'new', userDataDir: profile, timeout: 60000, protocolTimeout: 90000,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
        });
        browsers.push(browser);
        return browser;
    }
    async function closeBrowser(browser) {
        browsers.splice(browsers.indexOf(browser), 1);
        await browser.close();
    }

    /** ページを開き、読み込んだファイルの版・移動の回数・ページのエラーを記録する */
    async function openTracked(browser, labels) {
        const page = await browser.newPage();
        page.setDefaultTimeout(30000);
        await csp.attach(page);
        trackedPages.push(page);
        const rec = { files: {}, navigations: 0, errors: [], csp: [] };
        page.on('framenavigated', (f) => { if (f === page.mainFrame()) rec.navigations++; });
        page.on('pageerror', (e) => rec.errors.push(e.message));
        page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) rec.csp.push(m.text()); });
        page.on('response', async (res) => {
            const url = new URL(res.url());
            const p = url.pathname === '/' ? '/index.html' : url.pathname;
            if (!TRACKED.includes(p) || url.search) return;
            try { rec.files[p] = labels[sha1(await res.buffer())] || '不明'; } catch (e) { rec.files[p] = '読めない'; }
        });
        // お知らせ・印刷の別タブを開かない
        await page.evaluateOnNewDocument(() => { window.open = () => null; });
        return { page, rec };
    }
    const waitReady = (page) => page.waitForFunction(() => document.body && document.body.dataset.appReady === 'true', { polling: 100 });
    const bannerShown = (page) => page.evaluate(() => getComputedStyle(document.getElementById('update-banner')).display !== 'none');
    const waitBanner = (page) => page.waitForFunction(() => getComputedStyle(document.getElementById('update-banner')).display !== 'none', { polling: 100 });
    /** Service Worker の状態が落ち着く（入れ替え待ち・導入中が無く、ページを受け持っている）のを待つ */
    const waitSwSettled = (page) => page.waitForFunction(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        return !!(reg && reg.active && reg.active.state === 'activated' && !reg.installing && !reg.waiting && navigator.serviceWorker.controller);
    }, { polling: 100 });
    const waitWaiting = (page) => page.waitForFunction(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        return !!(reg && reg.waiting);
    }, { polling: 100 });
    const pageState = (page) => page.evaluate(async () => ({
        buildTime: window.APP_INFO && window.APP_INFO.buildTime,
        caches: (await caches.keys()).filter(k => k.startsWith('pado-')),
        partner: await new Promise((resolve) => {
            const r = indexedDB.open('PadoDB');
            r.onsuccess = () => {
                const q = r.result.transaction('partners').objectStore('partners').get('p-upd');
                q.onsuccess = () => { r.result.close(); resolve(q.result ? q.result.name : null); };
            };
            r.onerror = () => resolve('開けない');
        })
    }));
    /** 読み込んだファイルごとに、name の版の中身なら name、違えば実際の版の名前（失敗したときに何が混ざったか読める） */
    const filesAs = (rec, name) => Object.fromEntries(TRACKED.map(f => [f, (rec.files[f] || '読んでいない').split('|').includes(name) ? name : rec.files[f] || '読んでいない']));
    const allOf = (name) => Object.fromEntries(TRACKED.map(f => [f, name]));

    /** 古い版を配って新しいプロファイルで開き、Service Worker が受け持つまで待ち、データを入れる */
    async function installVersion(version, labels) {
        const profile = fs.mkdtempSync(path.join(TMP, 'profile-'));
        server.setRoot(version.dir);
        const browser = await launch(profile);
        const { page, rec } = await openTracked(browser, labels);
        await page.goto(server.url, { waitUntil: 'domcontentloaded' });
        await waitReady(page);
        await waitSwSettled(page);
        await page.evaluate(() => new Promise((resolve, reject) => {
            const r = indexedDB.open('PadoDB');
            r.onsuccess = () => {
                const tx = r.result.transaction('partners', 'readwrite');
                tx.objectStore('partners').put({ id: 'p-upd', partnerCode: 'P9901', name: '更新前の取引先', partnerType: 'customer' });
                tx.oncomplete = () => { r.result.close(); resolve(); };
                tx.onerror = () => reject(tx.error);
            };
        }));
        return { profile, browser, page, rec };
    }

    /** バナーの「更新」を押し、1回だけ再読み込みして新しい版で起動するのを確かめる */
    async function applyAndCheck(page, rec, to) {
        const before = rec.navigations;
        rec.files = {};
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
            page.evaluate(() => document.getElementById('update-banner-btn').click())
        ]);
        await waitReady(page);
        await waitSwSettled(page);
        await page.waitForFunction(() => !document.documentElement.dataset.pending, { polling: 50 });
        expect(rec.navigations - before).toBe(1);
        expect(filesAs(rec, to.name)).toEqual(allOf(to.name));
        const st = await pageState(page);
        expect(st.buildTime).toBe(buildTimeOf(to.dir));
        expect(st.caches).toHaveLength(1);
        expect(st.partner).toBe('更新前の取引先');
        expect(await bannerShown(page)).toBe(false);
    }

    const scenarios = () => {
        const olds = oldVersions();
        const current = { name: 'current', dir: CURRENT_DIR };
        const next = makeNextVersion();
        return [
            ...olds.map(o => ({ from: o, to: current })),
            { from: current, to: next }
        ];
    };
    // describe の組み立て時に一覧を作る（以前の版が無ければここで失敗する）
    const SCENARIOS = scenarios();

    for (const { from, to } of SCENARIOS) {
        const labels = labelsOf([from, to]);
        describe(`${from.name} → ${to.name}`, () => {
            test(`UPG-001: ${from.name} を入れて閉じ、${to.name} を配って開き直すと、古い版で起動してバナーが出る。押すと1回だけ再読み込みして全ファイルが ${to.name} になり、データは残る。もう一度開き直してもバナーは出ない`, async () => {
                const inst = await installVersion(from, labels);
                await closeBrowser(inst.browser);

                server.setRoot(to.dir);
                const browser = await launch(inst.profile);
                const { page, rec } = await openTracked(browser, labels);
                await page.goto(server.url, { waitUntil: 'domcontentloaded' });
                await waitReady(page);
                // 開いた直後は、入れてあった古い版がそのまま動く（混ざらない）
                expect(filesAs(rec, from.name)).toEqual(allOf(from.name));
                await waitBanner(page);
                await applyAndCheck(page, rec, to);
                expect(rec.errors).toEqual([]);
                await closeBrowser(browser);

                const again = await launch(inst.profile);
                const o = await openTracked(again, labels);
                await o.page.goto(server.url, { waitUntil: 'domcontentloaded' });
                await waitReady(o.page);
                await waitSwSettled(o.page);
                expect(filesAs(o.rec, to.name)).toEqual(allOf(to.name));
                expect(await bannerShown(o.page)).toBe(false);
                expect(o.rec.navigations).toBe(1);
            });

            test(`UPG-002: ${from.name} を開いたまま ${to.name} を配り、画面に戻ると（visibilitychange）バナーが出て、押すと ${to.name} になる`, async () => {
                const { page, rec } = await installVersion(from, labels);
                server.setRoot(to.dir);
                await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
                await waitWaiting(page);
                await waitBanner(page);
                await applyAndCheck(page, rec, to);
            });

            test(`UPG-003: ${from.name} を開いたまま ${to.name} を配り、「更新を確認」で見つけてバナーから ${to.name} になる`, async () => {
                const { page, rec } = await installVersion(from, labels);
                server.setRoot(to.dir);
                await page.evaluate(() => {
                    document.querySelector('[data-tab="settings"]').click();
                    document.getElementById('check-update-btn').click();
                });
                await page.waitForFunction(() => document.getElementById('update-check-status').textContent === '新しいバージョンを検出しました'
                    || getComputedStyle(document.getElementById('update-banner')).display !== 'none', { polling: 100 });
                await waitBanner(page);
                await applyAndCheck(page, rec, to);
            });

            test(`UPG-004: ${from.name} を入れた後、つながらない状態で開き直しても ${from.name} で起動しデータが使える。つながってから確認すると ${to.name} になる`, async () => {
                const inst = await installVersion(from, labels);
                await closeBrowser(inst.browser);
                server.setRoot(to.dir);
                server.setDown(true);
                const browser = await launch(inst.profile);
                const { page, rec } = await openTracked(browser, labels);
                await page.goto(server.url, { waitUntil: 'domcontentloaded' });
                await waitReady(page);
                expect(filesAs(rec, from.name)).toEqual(allOf(from.name));
                expect((await pageState(page)).partner).toBe('更新前の取引先');
                await page.evaluate(() => {
                    document.querySelector('[data-tab="settings"]').click();
                    document.getElementById('check-update-btn').click();
                });
                await page.waitForFunction(() => document.getElementById('update-check-status').textContent === '確認に失敗しました', { polling: 100 });
                expect(await bannerShown(page)).toBe(false);

                server.setDown(false);
                await page.evaluate(() => document.getElementById('check-update-btn').click());
                await waitBanner(page);
                await applyAndCheck(page, rec, to);
            });
        });
    }

    // ============================================================
    // 2つのタブ: 今の版の処理で決まるので、今の版 → 次の版で確かめる
    // ============================================================
    test('UPG-005: 2つのタブで開いているとき、片方で更新すると、もう片方にも（バナーを閉じていても）新しい版に切り替わったことを示し、押せば新しい版になる', async () => {
        const current = { name: 'current', dir: CURRENT_DIR };
        const next = SCENARIOS[SCENARIOS.length - 1].to;
        const labels = labelsOf([current, next]);
        const a = await installVersion(current, labels);
        const b = await openTracked(a.browser, labels);
        await b.page.goto(server.url, { waitUntil: 'domcontentloaded' });
        await waitReady(b.page);
        server.setRoot(next.dir);

        await a.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await waitBanner(a.page);
        // タブB はバナーを閉じておく（閉じても、ほかのタブで切り替わったら知らせる）
        await waitBanner(b.page);
        await b.page.evaluate(() => document.getElementById('update-banner-close').click());
        expect(await bannerShown(b.page)).toBe(false);

        await applyAndCheck(a.page, a.rec, next);
        // タブB は古い版のまま動いているので、切り替わったことを示す
        await waitBanner(b.page);
        expect(await b.page.evaluate(() => window.APP_INFO.buildTime)).toBe(buildTimeOf(CURRENT_DIR));
        await applyAndCheck(b.page, b.rec, next);
    });

    test('UPG-006: 最初に入れたタブ（開いた時点で受け持つ worker が無かった）でも、あとでほかのタブが更新すれば知らせる', async () => {
        const current = { name: 'current', dir: CURRENT_DIR };
        const next = SCENARIOS[SCENARIOS.length - 1].to;
        const labels = labelsOf([current, next]);
        // タブA は最初の導入（clients.claim で受け持たれる）。そのあと次の版を配り、タブB を開く
        const a = await installVersion(current, labels);
        server.setRoot(next.dir);
        const b = await openTracked(a.browser, labels);
        await b.page.goto(server.url, { waitUntil: 'domcontentloaded' });
        await waitReady(b.page);
        await waitBanner(b.page);
        await waitBanner(a.page);
        await a.page.evaluate(() => document.getElementById('update-banner-close').click());
        expect(await bannerShown(a.page)).toBe(false);

        await applyAndCheck(b.page, b.rec, next);
        await waitBanner(a.page);
        await applyAndCheck(a.page, a.rec, next);
    });
});
