/**
 * security.e2e.test.js - インポート検証・描画の安全化・配信ヘッダー・不具合修正の E2E テスト
 * 各テストは新しいブラウザコンテキスト（IndexedDB・Service Worker が空）で動かす。
 * 本番の HTML のまま動かし、テストの側で要素を足さない。
 *
 * 仕様トレーサビリティ: docs/test_specification.md（3.12 セキュリティ・不具合修正）
 */
const puppeteer = require('puppeteer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
// script.js のどこまでが動いたかを記録する（scripts/test.sh の最後に集計する）
const coverage = require('../tools/e2e_coverage');
const { installManualClock: installRetryClock } = require('../tools/e2e_helpers');
// CSP の違反が1件でもあれば、そのテストを失敗にする
const csp = require('../tools/csp_guard');

const BASE_URL = `http://${process.env.E2E_APP_HOST || 'pado-app'}:80`;
const VERCEL_JSON = JSON.parse(fs.readFileSync(path.join(__dirname, 'vercel.json'), 'utf-8'));
const EXPECTED_HEADERS = Object.fromEntries(VERCEL_JSON.headers[0].headers.map(h => [h.key.toLowerCase(), h.value]));
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pado-sec-'));
const STORES = ['partners', 'items', 'documents', 'doc_sequences', 'app_settings'];

function writeTmp(name, content) {
    const file = path.join(TMP_DIR, name);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
}

function httpGet(url) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: 15000 }, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * 配信（pado-app）の前に立つテスト用の配信。state.next を 1 以上にすると、sw.js の CACHE_NAME と
 * version.js の buildTime を「次の版」に書き換えて返す（新しい版を配った状態を作る）。
 * Service Worker の取得はページの要求ではないので、page.setRequestInterception では差し替えられない。
 * お知らせ（notify.html）はトーストを奪うので 404 を返す。state.swStatus を入れると sw.js をその状態で返す。
 * state.swHold に Promise を入れると、sw.js の応答をそれが解決するまで止める（確認中の状態を作る）。
 * 127.0.0.1 は安全なオリジンなので、Service Worker がそのまま動く。
 */
function startSwapServer() {
    const state = { next: 0, swStatus: 0, swHold: null };
    const upstream = new URL(BASE_URL);
    const server = http.createServer(async (req, res) => {
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (pathname === '/notify.html') { res.writeHead(404); res.end(); return; }
        if (pathname === '/sw.js' && state.swHold) await state.swHold;
        if (pathname === '/sw.js' && state.swStatus) { res.writeHead(state.swStatus); res.end(); return; }
        const swap = state.next > 0 && (pathname === '/sw.js' || pathname === '/version.js');
        const headers = { ...req.headers, host: upstream.host };
        delete headers['accept-encoding'];   // 書き換えるので圧縮させない
        if (swap) { delete headers['if-none-match']; delete headers['if-modified-since']; }
        const upReq = http.request({
            hostname: upstream.hostname, port: upstream.port || 80, path: req.url, method: req.method, headers
        }, (upRes) => {
            if (!swap) { res.writeHead(upRes.statusCode, upRes.headers); upRes.pipe(res); return; }
            let body = '';
            upRes.setEncoding('utf8');
            upRes.on('data', (chunk) => { body += chunk; });
            upRes.on('end', () => {
                const next = pathname === '/sw.js'
                    ? body.replace(/const CACHE_NAME = '[^']*'/, `const CACHE_NAME = 'pado-e2e-next-${state.next}'`)
                    : body.replace(/buildTime: "[^"]*"/, `buildTime: "E2E-NEXT-${state.next}"`);
                if (next === body) { res.writeHead(500); res.end('差し替える箇所がありません'); return; }
                const outHeaders = { ...upRes.headers };
                delete outHeaders['content-length'];
                delete outHeaders.etag;
                delete outHeaders['last-modified'];
                res.writeHead(upRes.statusCode, outHeaders);
                res.end(next);
            });
        });
        upReq.on('error', (e) => { res.writeHead(502); res.end(e.message); });
        req.pipe(upReq);
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        server, state, url: `http://127.0.0.1:${server.address().port}`
    })));
}

describe('セキュリティ・不具合修正 E2E', () => {
    let browser;
    let context;
    let page;
    let pageErrors;
    let cspViolations;
    // CSP の違反を見るページ（主ページと、テストが開いた別タブ）。afterEach でまとめて確かめる
    const cspPages = [];
    /** 別タブなど追加で開いたページも CSP の違反を見る */
    const watchCsp = async (p) => { await csp.attach(p); cspPages.push(p); return p; };
    let swap;

    jest.setTimeout(120000);

    beforeAll(async () => {
        browser = await puppeteer.launch({
            headless: 'new',
            timeout: 60000,
            protocolTimeout: 90000,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu',
                `--unsafely-treat-insecure-origin-as-secure=${BASE_URL}`
            ]
        });
        swap = await startSwapServer();
    }, 90000);

    afterAll(async () => {
        if (browser) await browser.close();
        if (swap) {
            swap.server.closeAllConnections();
            await new Promise(r => swap.server.close(r));
        }
        try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch (e) { /* 無視 */ }
    });

    afterEach(async () => {
        // 閉じるときの失敗（ブラウザ側で既に破棄済みなど）で次のテストを落とさない
        const violations = cspPages.splice(0).flatMap(p => csp.take(p));
        await coverage.save(page, 'security');
        if (context) await context.close().catch(e => console.warn('context.close:', e.message));
        context = null;
        if (violations.length > 0) throw new Error(`CSP の違反が ${violations.length} 件ありました:\n${violations.join('\n')}`);
    });

    /**
     * 新しいコンテキストでアプリを開く。お知らせ（notify.html）は既定で止める（トーストを奪うため）。
     * @param {object} [opts]
     * @param {string} [opts.url]
     * @param {boolean} [opts.allowNotify]
     * @param {Function} [opts.beforeLoad] - page を受け取り、goto の前に呼ぶ
     */
    async function openFreshPage({ url = BASE_URL, allowNotify = false, beforeLoad } = {}) {
        // 直前のコンテキストの破棄（Service Worker の停止）と重なると一度だけ失敗することがあるので、1回だけやり直す
        context = await browser.createIncognitoBrowserContext()
            // 固定の待ちを残す: 失敗したときだけ、ブラウザ側の破棄が進むのを少し置いてからやり直す。
            // 待つ相手はブラウザ内部の後始末で、ページから見える条件が無い
            .catch(async () => { await sleep(500); return browser.createIncognitoBrowserContext(); });
        page = await context.newPage();
        await coverage.start(page);
        await watchCsp(page);
        page.setDefaultTimeout(20000);
        await page.setViewport({ width: 1280, height: 900 });
        pageErrors = [];
        cspViolations = [];
        page.on('pageerror', e => pageErrors.push(e.message));
        page.on('console', msg => {
            const text = msg.text();
            if (/Content Security Policy|Refused to (execute|load|apply)/i.test(text)) cspViolations.push(text);
        });
        page._dialogAnswers = [];
        page.on('dialog', async d => {
            const answer = page._dialogAnswers.shift();
            if (answer === undefined) await d.dismiss();
            else await d.accept(answer);
        });
        if (!allowNotify) {
            await page.setRequestInterception(true);
            page.on('request', req => {
                if (new URL(req.url()).pathname === '/notify.html') req.abort();
                else req.continue();
            });
        }
        await page.evaluateOnNewDocument(() => {
            window.__x = [];
            window.__csp = [];
            window.__printed = 0;
            document.addEventListener('securitypolicyviolation', e => {
                window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`);
            });
            // 印刷ダイアログ・別タブで止まらないようにする（アプリの関数は差し替えない）
            window.print = () => { window.__printed++; };
            window.open = () => null;
        });
        if (beforeLoad) await beforeLoad(page);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        if (url === BASE_URL) await waitReady();
    }

    async function waitReady() {
        await page.waitForFunction(() => document.body && document.body.dataset.appReady === 'true', { timeout: 30000, polling: 100 });
    }

    async function reload() {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitReady();
    }

    /** JS の click()。実マウスのクリックは、残ったトーストや固定ヘッダーに当たることがある */
    const click = (selector) => page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error('要素がありません: ' + sel);
        el.click();
    }, selector);

    const clickTab = async (tab) => {
        await page.evaluate(t => document.querySelector(`#main-tab-nav .tab-btn[data-tab="${t}"]`).click(), tab);
        await page.waitForFunction(t => document.getElementById(`tab-${t}`).classList.contains('active'), { polling: 100 }, tab);
    };

    const clickSubTab = async (docType) => {
        await clickTab('documents');
        await page.evaluate(t => document.querySelector(`#doc-sub-tab-nav .sub-tab-btn[data-doc-type="${t}"]`).click(), docType);
        await page.waitForFunction(t => document.querySelector(`#doc-sub-tab-nav .sub-tab-btn[data-doc-type="${t}"]`).classList.contains('active'), { polling: 100 }, docType);
    };

    /** これから出るトーストを待つために、今のトーストの文言を消しておく */
    const resetToast = () => page.evaluate(() => { document.getElementById('toast-text').textContent = ''; });

    const waitToast = (pattern) => page.waitForFunction(
        (src) => new RegExp(src).test(document.getElementById('toast-text').textContent),
        { timeout: 30000, polling: 100 }, pattern.source || pattern
    );

    const toastText = () => page.$eval('#toast-text', el => el.textContent);

    /** アプリの DB の読み書き・fetch と、その後の描画が終わるのを待つ（script.js の trackPending が付ける印） */
    const waitIdle = () => page.waitForFunction(
        () => !document.documentElement.dataset.pending,
        { timeout: 20000, polling: 50 }
    );

    /** DB を直接読む（アプリの関数は使わない） */
    const dbAll = (store) => page.evaluate((s) => new Promise((resolve, reject) => {
        const r = indexedDB.open('PadoDB');
        r.onsuccess = () => {
            const q = r.result.transaction(s, 'readonly').objectStore(s).getAll();
            q.onsuccess = () => { r.result.close(); resolve(q.result); };
            q.onerror = () => reject(q.error);
        };
        r.onerror = () => reject(r.error);
    }), store);

    const dbCounts = async () => {
        const out = {};
        for (const s of STORES) out[s] = (await dbAll(s)).length;
        return out;
    };

    /** DB に直接書く（壊れた既存データの再現用） */
    const dbPut = (store, records) => page.evaluate((s, recs) => new Promise((resolve, reject) => {
        const r = indexedDB.open('PadoDB');
        r.onsuccess = () => {
            const tx = r.result.transaction(s, 'readwrite');
            recs.forEach(rec => tx.objectStore(s).put(rec));
            tx.oncomplete = () => { r.result.close(); resolve(); };
            tx.onerror = () => reject(tx.error);
        };
        r.onerror = () => reject(r.error);
    }), store, records);

    const dbDelete = (store, id) => page.evaluate((s, key) => new Promise((resolve, reject) => {
        const r = indexedDB.open('PadoDB');
        r.onsuccess = () => {
            const tx = r.result.transaction(s, 'readwrite');
            tx.objectStore(s).delete(key);
            tx.oncomplete = () => { r.result.close(); resolve(); };
            tx.onerror = () => reject(tx.error);
        };
        r.onerror = () => reject(r.error);
    }), store, id);

    /** 確認ダイアログ（アプリ内のもの）で OK / キャンセル */
    const waitConfirm = () => page.waitForFunction(() => document.getElementById('confirm-dialog').style.display === 'flex', { polling: 100 });
    const confirmOk = async () => { await waitConfirm(); await click('#btn-confirm-ok'); };

    /** ファイルを選んで取り込む。expectConfirm なら確認ダイアログで OK を押す */
    async function importJson(obj, { expectConfirm = true } = {}) {
        await clickTab('settings');
        await resetToast();
        const file = writeTmp(`import-${Date.now()}-${Math.random().toString(36).slice(2)}.json`, obj);
        const input = await page.$('#import-file');
        await input.uploadFile(file);
        if (expectConfirm) {
            await confirmOk();
            await waitToast(/インポート/);
        } else {
            await waitToast(/インポート/);
        }
        return toastText();
    }

    /** 新しい帳票のエディタを開き、1行目を入れる */
    async function openNewDoc(docType, { name = 'テスト品目', qty = '1', price = '1000', lines } = {}) {
        await clickSubTab(docType);
        await click('#btn-new-doc');
        await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        await page.waitForFunction(() => document.getElementById('doc-number').value === '(自動採番)', { polling: 100 });
        const rows = lines || [{ name, qty, price }];
        for (let i = 0; i < rows.length; i++) {
            if (i > 0) await click('#btn-add-line');
            await page.evaluate((idx, row) => {
                const tr = document.querySelectorAll('#line-items-body tr')[idx];
                const set = (sel, v) => {
                    const el = tr.querySelector(sel);
                    el.value = v;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                };
                set('.line-name', row.name || 'テスト品目');
                set('.line-qty', row.qty || '1');
                set('.line-price', row.price || '1000');
                if (row.tax) set('.line-tax', row.tax);
            }, i, rows[i]);
        }
    }

    async function saveDoc() {
        await resetToast();
        await click('#btn-save-doc');
        await waitToast(/保存/);
        return toastText();
    }

    const docsOf = async (docType) => (await dbAll('documents')).filter(d => d.docType === docType);

    const validPartner = (over = {}) => ({ id: 'p-sec', partnerCode: 'P8001', name: '検証用取引先', partnerType: 'customer', ...over });
    const validDoc = (over = {}) => ({
        id: 'd-sec', docType: 'estimate', docNumber: 'QT-2026-9001', status: 'draft', issueDate: '2026-05-01',
        partnerId: 'p-sec', partnerSnapshot: { name: '検証用取引先', honorific: '御中' },
        lineItems: [{ id: 'l1', sortOrder: 1, name: '作業', description: '', quantity: 1, unit: '式', unitPrice: 1000, taxRateType: 'standard', amount: 1000 }],
        taxSummary: { subtotal: 1000, taxDetails: [{ rateType: 'standard', rate: 0.1, taxableAmount: 1000, taxAmount: 100 }], totalTax: 100, total: 1100 },
        notes: '', internalMemo: '', childDocIds: [], ...over
    });

    // ============================================================
    // インポートの検証
    // ============================================================
    test('SEC-001: 悪意あるJSON（id・ステータス・数量・表示順・桁数に HTML / JS）は拒否され、DB は変わらず、スクリプトは動かない', async () => {
        await openFreshPage();
        const before = await dbCounts();
        const evil = {
            appName: 'pado',
            partners: [{ id: "p1');__x.push('pid');('", partnerCode: 'P9001', name: 'onclick', partnerType: 'customer' }],
            items: [{ id: 'i-evil', itemCode: 'I9001', name: '品目', taxRateType: 'standard', sortOrder: '<img src=x onerror=__x.push("sort")>' }],
            documents: [{
                id: 'd-evil', docType: 'estimate', docNumber: 'QT-EVIL', status: '"><img src=x onerror=__x.push("status")>',
                issueDate: '2026-05-01', lineItems: [{ id: 'l1', name: 'a', quantity: '<img src=x onerror=__x.push("qty")>', unitPrice: 1, taxRateType: 'standard', amount: 1 }]
            }],
            settings: { number_format: { estimate: { prefix: 'QT', separator: '-', includeYear: true, digits: 1e9 } } }
        };
        const msg = await importJson(evil, { expectConfirm: false });
        expect(msg).toMatch(/インポートに失敗しました/);
        expect(await dbCounts()).toEqual(before);
        await clickSubTab('estimate');
        await page.waitForFunction(() => document.getElementById('doc-list').dataset.docType === 'estimate', { polling: 50 });
        await waitIdle();
        // 描き終えた一覧に、属性として入ったスクリプトが無い
        expect(await page.evaluate(() => document.querySelectorAll('#doc-list [onerror], #doc-list [onclick]').length)).toBe(0);
        expect(await page.evaluate(() => window.__x)).toEqual([]);
        expect(pageErrors).toEqual([]);
    });

    test('SEC-002: 1件だけ不正なファイルは全体を拒否し、正常な行も書き込まない', async () => {
        await openFreshPage();
        const before = await dbCounts();
        const msg = await importJson({
            appName: 'pado',
            partners: [validPartner()],
            documents: [validDoc(), validDoc({ id: 'd-bad', lineItems: [{ quantity: 1, unitPrice: 100.5 }] })]
        }, { expectConfirm: false });
        expect(msg).toMatch(/インポートに失敗しました/);
        expect(await dbCounts()).toEqual(before);
    });

    test('SEC-003: 壊れた表示設定・連番の桁数を持つファイルは拒否され、再読込しても起動できる', async () => {
        await openFreshPage();
        const msg = await importJson({
            appName: 'pado',
            settings: { display_settings: { defaultDocType: '"]x', hiddenDocTypes: 'estimate' } }
        }, { expectConfirm: false });
        expect(msg).toMatch(/インポートに失敗しました/);
        await reload();
        expect(await page.$$eval('.doc-card', els => els.length)).toBeGreaterThan(0);
        expect(pageErrors).toEqual([]);
    });

    test('SEC-004: 既に壊れた設定が DB にあっても起動し、設定タブ・エクスポート・全削除が使える', async () => {
        await openFreshPage();
        await dbPut('app_settings', [
            { id: 'display_settings', value: { defaultDocType: '"]x', hiddenDocTypes: 'estimate', estimateValidDays: 'x' } },
            { id: 'number_format', value: { estimate: { digits: 1e9, separator: 5 } } }
        ]);
        await reload();
        expect(await page.$$eval('.doc-card', els => els.length)).toBeGreaterThan(0);
        await clickTab('settings');
        await page.waitForFunction(() => document.querySelectorAll('#number-format-settings .number-format-item').length === 7, { polling: 100 });
        await click('#btn-delete-all');
        await confirmOk();
        await waitToast(/削除しました/);
        expect((await dbCounts()).documents).toBe(0);
        expect(pageErrors).toEqual([]);
    });

    test('SEC-005: 名前に引用符・HTMLを含む取引先・品目は文字として表示され、削除もできる', async () => {
        await openFreshPage();
        const evilName = `O'Brien ');__x.push('name');// <b>"太字"</b>`;
        await importJson({
            appName: 'pado',
            partners: [validPartner({ name: evilName })],
            items: [{ id: 'i-sec', itemCode: 'I8001', name: evilName, taxRateType: 'standard', defaultUnitPrice: 100 }]
        });
        await clickTab('partners');
        await page.waitForFunction(n => document.getElementById('partner-list').textContent.includes(n), { polling: 100 }, evilName);
        expect(await page.$$eval('#partner-list b', els => els.length)).toBe(0);
        // 取引先の削除
        await page.evaluate(n => {
            const card = [...document.querySelectorAll('.partner-card')].find(c => c.textContent.includes(n));
            card.querySelector('.btn-danger').click();
        }, evilName);
        await confirmOk();
        await page.waitForFunction(n => !document.getElementById('partner-list').textContent.includes(n), { polling: 100 }, evilName);
        // 品目の削除
        await clickTab('items');
        await page.waitForFunction(n => document.getElementById('item-table-body').textContent.includes(n), { polling: 100 }, evilName);
        await page.evaluate(n => {
            const row = [...document.querySelectorAll('#item-table-body tr')].find(r => r.textContent.includes(n));
            row.querySelector('.btn-danger').click();
        }, evilName);
        await confirmOk();
        await page.waitForFunction(n => !document.getElementById('item-table-body').textContent.includes(n), { polling: 100 }, evilName);
        expect((await dbAll('partners')).some(p => p.id === 'p-sec')).toBe(false);
        expect((await dbAll('items')).some(i => i.id === 'i-sec')).toBe(false);
        expect(await page.evaluate(() => window.__x)).toEqual([]);
        expect(pageErrors).toEqual([]);
    });

    test('SEC-006: CSP の下でアプリを一通り操作しても違反が出ない（インラインの onclick が無い）', async () => {
        await openFreshPage();
        await clickSubTab('estimate');
        await page.waitForSelector('.doc-card');
        // 詳細 → 閉じる
        await click('.doc-card .doc-card-actions .btn-secondary');
        await page.waitForFunction(() => document.getElementById('doc-detail-overlay').style.display !== 'none', { polling: 100 });
        await click('#btn-detail-close');
        // 編集 → 行を足して消す → キャンセル
        await click('.doc-card .doc-card-actions .btn-outline-primary');
        await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        await click('#btn-add-line');
        const rows = await page.$$eval('#line-items-body tr', els => els.length);
        await click('#line-items-body tr:last-child .btn-remove-line');
        expect(await page.$$eval('#line-items-body tr', els => els.length)).toBe(rows - 1);
        await click('#btn-cancel-doc');
        // 印刷
        await page.evaluate(() => [...document.querySelectorAll('.doc-card .doc-card-actions button')].find(b => b.textContent === '印刷').click());
        await page.waitForFunction(() => window.__printed > 0, { polling: 100 });
        // 変換（prompt で 1 番を選ぶ）→ キャンセル
        page._dialogAnswers.push('1');
        await page.evaluate(() => [...document.querySelectorAll('.doc-card .doc-card-actions button')].find(b => b.textContent === '変換').click());
        await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        await click('#btn-cancel-doc');
        // 取引先・品目の詳細と編集
        await clickTab('partners');
        await click('.partner-card-actions .btn-secondary');
        await page.waitForFunction(() => document.getElementById('partner-detail-overlay').style.display !== 'none', { polling: 100 });
        await click('#btn-partner-detail-edit');
        await page.waitForFunction(() => document.getElementById('partner-form-overlay').style.display === 'flex', { polling: 100 });
        await click('#btn-cancel-partner');
        await clickTab('items');
        await click('#item-table-body .btn-secondary');
        await page.waitForFunction(() => document.getElementById('item-detail-overlay').style.display !== 'none', { polling: 100 });
        await click('#btn-item-detail-edit');
        await page.waitForFunction(() => document.getElementById('item-form-overlay').style.display === 'flex', { polling: 100 });
        await click('#btn-cancel-item');
        expect(await page.$$eval('[onclick]', els => els.length)).toBe(0);
        expect(await page.evaluate(() => window.__csp)).toEqual([]);
        expect(cspViolations).toEqual([]);
        expect(pageErrors).toEqual([]);
    });

    test.each(['/manual.html', '/promotion.html', '/notify.html', '/usecases_showcase.html'])('SEC-007: %s も CSP 違反なく表示できる', async (p) => {
        await openFreshPage({ url: `${BASE_URL}${p}`, allowNotify: true });
        await page.waitForFunction(() => document.readyState === 'complete', { polling: 100 });
        expect(await page.evaluate(() => window.__csp)).toEqual([]);
        expect(cspViolations).toEqual([]);
    });

    // ============================================================
    // 配信のヘッダー
    // ============================================================
    test.each(['/', '/index.html', '/script.js', '/style.css', '/manifest.json', '/notify.html', '/sw.js'])('SEC-010: %s にセキュリティヘッダーが付く（vercel.json と同じ値）', async (p) => {
        const res = await httpGet(`${BASE_URL}${p}`);
        expect(res.status).toBe(200);
        for (const [key, value] of Object.entries(EXPECTED_HEADERS)) {
            expect(res.headers[key]).toBe(value);
        }
    });

    test('SEC-011: テストのファイルは配信しない', async () => {
        for (const f of ['/pado.calc.test.js', '/e2e.test.js', '/usecases.e2e.test.js', '/security.e2e.test.js', '/e2e-empty-save.spec.js']) {
            expect({ f, status: (await httpGet(`${BASE_URL}${f}`)).status }).toEqual({ f, status: 404 });
        }
    });

    // ============================================================
    // 不具合修正
    // ============================================================
    test('BUG-001: 帳票の保存を連打しても1件だけ作られる', async () => {
        await openFreshPage();
        const before = (await docsOf('estimate')).length;
        await openNewDoc('estimate');
        await resetToast();
        await page.evaluate(() => {
            const btn = document.getElementById('btn-save-doc');
            btn.click(); btn.click(); btn.click();
        });
        await waitToast(/保存しました/);
        // 3回の押下で始まった保存がすべて終わる（DB の書き込みが残っていない）まで待ってから数える
        await waitIdle();
        expect((await docsOf('estimate')).length).toBe(before + 1);
    });

    test('BUG-002: 画面で選べる「受領済」「無効」で保存でき、一覧に表示名が出る', async () => {
        await openFreshPage();
        await openNewDoc('invoice', { name: '受領済の請求' });
        await page.select('#doc-status', 'accepted');
        expect(await saveDoc()).toBe('保存しました');
        const doc = (await docsOf('invoice')).find(d => (d.lineItems || [])[0]?.name === '受領済の請求');
        expect(doc.status).toBe('accepted');
        await page.waitForFunction(n => [...document.querySelectorAll('.doc-card')].some(c => c.textContent.includes(n) && c.textContent.includes('受領済')), { polling: 100 }, doc.docNumber);
        await page.evaluate(id => document.querySelector(`.doc-card[data-id="${id}"] .btn-outline-primary`).click(), doc.id);
        await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        await page.select('#doc-status', 'void');
        expect(await saveDoc()).toBe('保存しました');
        expect((await dbAll('documents')).find(d => d.id === doc.id).status).toBe('void');
    });

    test('BUG-003: 変換して保存すると、変換元の情報が残り、変換元の childDocIds に入る', async () => {
        await openFreshPage();
        await clickSubTab('estimate');
        const src = (await docsOf('estimate')).find(d => d.id === 'doc-003') || (await docsOf('estimate'))[0];
        page._dialogAnswers.push('1'); // 1 = 請求書
        await page.evaluate(id => [...document.querySelectorAll(`.doc-card[data-id="${id}"] button`)].find(b => b.textContent === '変換').click(), src.id);
        await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        await page.waitForFunction(() => /から作成されます/.test(document.getElementById('doc-source-link').textContent), { polling: 100 });
        const before = new Set((await docsOf('invoice')).map(d => d.id));
        expect(await saveDoc()).toBe('保存しました');
        const created = (await docsOf('invoice')).find(d => !before.has(d.id));
        expect(created.sourceDocId).toBe(src.id);
        expect(created.sourceDocType).toBe('estimate');
        expect(created.sourceDocNumber).toBe(src.docNumber);
        const parent = (await dbAll('documents')).find(d => d.id === src.id);
        expect(parent.childDocIds).toContain(created.id);
    });

    test('BUG-004: エクスポート→全削除→インポート→新規作成で、帳票番号が重ならない', async () => {
        await openFreshPage();
        const downloadDir = fs.mkdtempSync(path.join(TMP_DIR, 'dl-'));
        const client = await page.target().createCDPSession();
        await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
        // 今年度の請求書を2件作る
        await openNewDoc('invoice', { name: '往復1' });
        await saveDoc();
        await openNewDoc('invoice', { name: '往復2' });
        await saveDoc();
        const numbersBefore = (await docsOf('invoice')).map(d => d.docNumber);
        // エクスポート（実際にダウンロードされたファイルを使う）
        await clickTab('settings');
        await click('#btn-export');
        // ダウンロードのファイルができるまで、期限つきで見に行く（書き出しの終わりはページから見えない）
        let file;
        const deadline = Date.now() + 10000;
        while (!(file = fs.readdirSync(downloadDir).find(f => f.endsWith('.json'))) && Date.now() < deadline) {
            await sleep(100);
        }
        expect(file).toBeTruthy();
        const exported = JSON.parse(fs.readFileSync(path.join(downloadDir, file), 'utf-8'));
        expect(Array.isArray(exported.docSequences)).toBe(true);
        // 全削除 → 再読込 → インポート
        await click('#btn-delete-all');
        await confirmOk();
        await waitToast(/削除しました/);
        await reload();
        expect(await importJson(exported)).toMatch(/インポートが完了しました/);
        // 新しい請求書は既存の番号と重ならない
        await openNewDoc('invoice', { name: '往復3' });
        await saveDoc();
        const created = (await docsOf('invoice')).find(d => (d.lineItems || [])[0]?.name === '往復3');
        expect(numbersBefore).not.toContain(created.docNumber);
        const all = (await dbAll('documents')).map(d => d.docNumber);
        expect(new Set(all).size).toBe(all.length);
    });

    test('BUG-005: 全データ削除の後は、再読込してもサンプルが戻らず、設定欄も空になる', async () => {
        await openFreshPage();
        await clickTab('settings');
        await page.waitForFunction(() => document.getElementById('setting-company-name').value !== '', { polling: 100 });
        await click('#btn-delete-all');
        await confirmOk();
        await waitToast(/削除しました/);
        expect(await page.$eval('#setting-company-name', el => el.value)).toBe('');
        await reload();
        // 起動時のサンプルの自動読み込み（appReady の前）を含め、読み書きが終わってから数える
        await waitIdle();
        const counts = await dbCounts();
        expect(counts.documents).toBe(0);
        expect(counts.partners).toBe(0);
        await clickTab('settings');
        expect(await page.$eval('#setting-company-name', el => el.value)).toBe('');
    });

    test('BUG-006: 数量0.29×単価100は29円、数量0は再編集しても0のまま', async () => {
        await openFreshPage();
        await openNewDoc('estimate', { lines: [{ name: '小数', qty: '0.29', price: '100' }, { name: 'ゼロ', qty: '0', price: '100' }] });
        expect(await page.$eval('#line-items-body tr:first-child .line-amount', el => el.textContent)).toBe('¥29');
        await saveDoc();
        const doc = (await docsOf('estimate')).find(d => d.lineItems.some(l => l.name === '小数'));
        expect(doc.lineItems.find(l => l.name === '小数').amount).toBe(29);
        await page.evaluate(id => document.querySelector(`.doc-card[data-id="${id}"] .btn-outline-primary`).click(), doc.id);
        await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        expect(await page.$$eval('#line-items-body .line-qty', els => els.map(e => e.value))).toEqual(['0.29', '0']);
        await saveDoc();
        expect((await dbAll('documents')).find(d => d.id === doc.id).lineItems.map(l => l.quantity)).toEqual([0.29, 0]);
    });

    test('BUG-007: 品目の単価が負・小数なら保存しない', async () => {
        await openFreshPage();
        const before = (await dbAll('items')).length;
        for (const price of ['-1', '100.5']) {
            await clickTab('items');
            await click('#btn-new-item');
            await page.waitForFunction(() => document.getElementById('item-form-overlay').style.display === 'flex', { polling: 100 });
            await page.evaluate(p => {
                document.getElementById('item-name').value = '不正単価';
                document.getElementById('item-unit-price').value = p;
            }, price);
            await resetToast();
            await click('#btn-save-item');
            await waitToast(/単価/);
            await click('#btn-cancel-item');
        }
        expect((await dbAll('items')).length).toBe(before);
    });

    test('BUG-008: サンプルの取引先をそのまま編集・保存できる', async () => {
        await openFreshPage();
        await clickTab('partners');
        await page.waitForSelector('.partner-card');
        await click('.partner-card .btn-outline-primary');
        await page.waitForFunction(() => document.getElementById('partner-form-overlay').style.display === 'flex', { polling: 100 });
        await click('#btn-save-partner');
        await page.waitForFunction(() => document.getElementById('partner-form-overlay').style.display === 'none', { timeout: 10000, polling: 100 });
    });

    test('BUG-009: Service Worker はお知らせ（クエリ付き）とサンプルをキャッシュに入れない', async () => {
        await openFreshPage({ allowNotify: true });
        await page.evaluate(() => navigator.serviceWorker.ready);
        await reload();
        await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 30000, polling: 100 });
        await page.evaluate(async () => {
            await fetch('/notify.html?_t=' + Date.now());
            await fetch('/notify.html');
            await fetch('/manifest.json');
            // 目印: キャッシュに入れてよく、事前のキャッシュに無いページ。これがキャッシュに入るまで待てば、
            // 先に投げたお知らせの要求も Service Worker が処理し終えている
            await fetch('/promotion.html');
        });
        await page.waitForFunction(async () => {
            for (const name of await caches.keys()) {
                if (await (await caches.open(name)).match('/promotion.html')) return true;
            }
            return false;
        }, { timeout: 10000, polling: 100 });
        const urls = await page.evaluate(async () => {
            const out = [];
            for (const name of await caches.keys()) {
                const cache = await caches.open(name);
                for (const req of await cache.keys()) out.push(new URL(req.url).pathname + new URL(req.url).search);
            }
            return out;
        });
        expect(urls.length).toBeGreaterThan(0);
        expect(urls.filter(u => u.includes('notify') || u.includes('sample_data') || u.includes('?'))).toEqual([]);
    });

    test('BUG-010: 発行日を空にして保存しても、帳票番号の年度が NaN にならない', async () => {
        await openFreshPage();
        await openNewDoc('estimate', { name: '日付なし' });
        await page.evaluate(() => { document.getElementById('doc-issue-date').value = ''; });
        await saveDoc();
        const doc = (await docsOf('estimate')).find(d => (d.lineItems || [])[0]?.name === '日付なし');
        expect(doc.docNumber).not.toMatch(/NaN/);
        expect(doc.docNumber).toMatch(/^QT-\d{4}-\d{4}$/);
    });

    test('BUG-011: 複製・変換で開いたエディタの番号欄は「(自動採番)」、変換元の文言は「作成されます」', async () => {
        await openFreshPage();
        await clickSubTab('estimate');
        await page.waitForSelector('.doc-card');
        await page.evaluate(() => [...document.querySelector('.doc-card').querySelectorAll('button')].find(b => b.textContent === '複製').click());
        await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        await waitIdle();
        expect(await page.$eval('#doc-number', el => el.value)).toBe('(自動採番)');
        await click('#btn-cancel-doc');
        page._dialogAnswers.push('1');
        await page.evaluate(() => [...document.querySelector('.doc-card').querySelectorAll('button')].find(b => b.textContent === '変換').click());
        await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        await waitIdle();
        expect(await page.$eval('#doc-number', el => el.value)).toBe('(自動採番)');
        expect(await page.$eval('#doc-source-link', el => el.textContent)).toMatch(/から作成されます/);
    });

    test('BUG-012: 既存と同じ取引先コードの取引先も取り込め、コードは振り直されて重ならない', async () => {
        await openFreshPage();
        expect(await importJson({ appName: 'pado', partners: [validPartner({ id: 'p-dupcode', partnerCode: 'P0001' })] }))
            .toMatch(/インポートが完了しました/);
        const partners = await dbAll('partners');
        const added = partners.find(p => p.id === 'p-dupcode');
        expect(added.partnerCode).not.toBe('P0001');
        const codes = partners.map(p => p.partnerCode);
        expect(new Set(codes).size).toBe(codes.length);
    });

    test('BUG-013: 確認の間に別タブで取引先が消えたら、インポートは何も書き込まず失敗する', async () => {
        await openFreshPage();
        await dbPut('partners', [{ ...validPartner(), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]);
        const before = await dbCounts();
        await clickTab('settings');
        await resetToast();
        const file = writeTmp('orphan.json', { appName: 'pado', documents: [validDoc()] });
        await (await page.$('#import-file')).uploadFile(file);
        await waitConfirm();
        // 別タブで取引先を消す
        const other = await watchCsp(await context.newPage());
        await other.goto(`${BASE_URL}/manifest.json`);
        await other.evaluate(() => new Promise((resolve) => {
            const r = indexedDB.open('PadoDB');
            r.onsuccess = () => {
                const tx = r.result.transaction('partners', 'readwrite');
                tx.objectStore('partners').delete('p-sec');
                tx.oncomplete = () => { r.result.close(); resolve(); };
            };
        }));
        await other.close();
        await click('#btn-confirm-ok');
        await waitToast(/インポートに失敗しました/);
        const after = await dbCounts();
        expect(after.documents).toBe(before.documents);
        expect((await dbAll('documents')).some(d => d.id === 'd-sec')).toBe(false);
    });

    test('BUG-014: クレジットカード払いの領収書は印紙の案内を出さず、印刷に「クレジットカード利用」と書く', async () => {
        await openFreshPage();
        await openNewDoc('receipt', { name: 'カード払い', price: '60000' });
        await page.select('#doc-payment-method', 'credit_card');
        await page.evaluate(() => document.getElementById('doc-payment-method').dispatchEvent(new Event('change', { bubbles: true })));
        await waitIdle();
        expect(await page.$eval('#stamp-notice', el => el.style.display)).toBe('none');
        await saveDoc();
        const doc = (await docsOf('receipt')).find(d => (d.lineItems || [])[0]?.name === 'カード払い');
        expect(doc.revenueStampRequired).toBe(false);
        expect(doc.revenueStampAmount).toBe(0);
        await page.evaluate(id => [...document.querySelectorAll(`.doc-card[data-id="${id}"] button`)].find(b => b.textContent === '印刷').click(), doc.id);
        await page.waitForFunction(() => window.__printed > 0, { polling: 100 });
        const printed = await page.$eval('#print-area', el => el.innerHTML);
        expect(printed).toContain('クレジットカード利用');
        expect(printed).not.toContain('print-stamp-box');
    });

    test('BUG-015: 登録番号を設定していると、「明細行ごと」を保存していても税率ごとに1回の端数処理になる', async () => {
        await openFreshPage();
        await dbPut('app_settings', [
            { id: 'tax_settings', value: { standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor', calcMethod: 'per_line' } },
            { id: 'company_info', value: { companyName: '適格事業者', invoiceRegNumber: 'T1234567890123', fiscalStartMonth: 4 } }
        ]);
        await reload();
        await openNewDoc('invoice', { lines: [{ name: 'A', qty: '1', price: '999' }, { name: 'B', qty: '1', price: '999' }] });
        await page.waitForFunction(() => document.getElementById('summary-total-tax').textContent === '¥199', { polling: 100, timeout: 5000 });
        await saveDoc();
        const doc = (await docsOf('invoice')).find(d => d.lineItems.length === 2 && (d.lineItems || [])[0]?.name === 'A');
        expect(doc.taxSummary.totalTax).toBe(199);
        await clickTab('settings');
        expect(await page.$eval('#setting-calc-method option[value="per_line"]', el => el.disabled)).toBe(true);
    });

    test('BUG-016: 区切り文字「なし」の設定は、保存した帳票番号にも効く', async () => {
        await openFreshPage();
        await dbPut('app_settings', [{ id: 'number_format', value: { invoice: { prefix: 'INV', separator: '', includeYear: true, digits: 4 } } }]);
        await reload();
        await openNewDoc('invoice', { name: '区切りなし' });
        await saveDoc();
        const doc = (await docsOf('invoice')).find(d => (d.lineItems || [])[0]?.name === '区切りなし');
        expect(doc.docNumber).toMatch(/^INV\d{8}$/);
    });

    test('BUG-017: 日本時間の0時台に新規作成しても、発行日は当日（UTC の前日にならない）', async () => {
        await openFreshPage({
            beforeLoad: async (p) => {
                await p.emulateTimezone('Asia/Tokyo');
                await p.evaluateOnNewDocument(() => {
                    const RealDate = Date;
                    const fixed = new RealDate('2026-03-31T15:30:00Z').getTime(); // JST 2026-04-01 00:30
                    // eslint-disable-next-line no-global-assign
                    Date = class extends RealDate {
                        constructor(...a) { if (a.length === 0) super(fixed); else super(...a); }
                        static now() { return fixed; }
                    };
                });
            }
        });
        await openNewDoc('estimate');
        expect(await page.$eval('#doc-issue-date', el => el.value)).toBe('2026-04-01');
        expect(await page.$eval('#doc-valid-until', el => el.value)).toBe('2026-05-01');
    });

    test('BUG-018: 同じ発行日の帳票は、帳票番号の新しい順に並ぶ', async () => {
        await openFreshPage();
        await importJson({
            appName: 'pado',
            partners: [validPartner()],
            documents: ['QT-2026-9001', 'QT-2026-9003', 'QT-2026-9002'].map((n, i) => validDoc({ id: `d-sort-${i}`, docNumber: n, issueDate: '2099-01-01' }))
        });
        await clickSubTab('estimate');
        await page.waitForFunction(() => document.querySelectorAll('.doc-card').length > 3, { polling: 100 });
        const top = await page.$$eval('.doc-card .doc-card-number', els => els.slice(0, 3).map(e => e.textContent));
        expect(top).toEqual(['QT-2026-9003', 'QT-2026-9002', 'QT-2026-9001']);
    });

    test('BUG-019: 領収書の印紙税は国税庁の表どおり（税抜1,500万円 → 4,000円）', async () => {
        await openFreshPage();
        await openNewDoc('receipt', { name: '高額', price: '15000000' });
        await page.waitForFunction(() => document.getElementById('stamp-notice').style.display === 'block', { polling: 100 });
        expect(await page.$eval('#stamp-notice', el => el.textContent)).toContain('¥4,000');
    });

    /** 別のタブ（同じコンテキストの別ページ）で IndexedDB のレコードを消す */
    async function deleteInOtherTab(store, id) {
        const other = await watchCsp(await context.newPage());
        try {
            await other.goto(`${BASE_URL}/manifest.json`);
            await other.evaluate((s, key) => new Promise((resolve, reject) => {
                const r = indexedDB.open('PadoDB');
                r.onsuccess = () => {
                    const tx = r.result.transaction(s, 'readwrite');
                    tx.objectStore(s).delete(key);
                    tx.oncomplete = () => { r.result.close(); resolve(); };
                    tx.onerror = () => reject(tx.error);
                };
                r.onerror = () => reject(r.error);
            }), store, id);
        } finally {
            await other.close();
        }
    }

    test('BUG-021: 桁あふれの帳票番号を取り込んでも、以後の新規保存が終わる（番号は重ならない）', async () => {
        await openFreshPage();
        await importJson({
            appName: 'pado',
            partners: [validPartner()],
            documents: [validDoc({ id: 'd-huge', docType: 'invoice', docNumber: 'INV-2026-9007199254740991', issueDate: '2026-05-01' })]
        });
        for (const name of ['桁あふれ後1', '桁あふれ後2']) {
            await openNewDoc('invoice', { name });
            await page.evaluate(() => { document.getElementById('doc-issue-date').value = '2026-05-01'; });
            expect(await saveDoc()).toBe('保存しました');
        }
        const numbers = (await dbAll('documents')).map(d => d.docNumber);
        expect(new Set(numbers).size).toBe(numbers.length);
        const created = (await docsOf('invoice')).filter(d => /^桁あふれ後/.test((d.lineItems || [])[0]?.name));
        expect(created.map(d => d.docNumber).every(n => /^INV-2026-\d{4,8}$/.test(n))).toBe(true);
    });

    test('BUG-022: 帳票番号が重なるファイル（ファイルの中・既存と）は取り込まず、DB は変わらない', async () => {
        await openFreshPage();
        const before = await dbCounts();
        const existing = (await dbAll('documents')).find(d => d.docNumber);
        let msg = await importJson({
            appName: 'pado',
            partners: [validPartner()],
            documents: [validDoc({ id: 'd-a', docNumber: 'QT-2026-8001' }), validDoc({ id: 'd-b', docNumber: 'QT-2026-8001' })]
        }, { expectConfirm: false });
        expect(msg).toMatch(/インポートに失敗しました/);
        expect(await dbCounts()).toEqual(before);

        msg = await importJson({
            appName: 'pado',
            partners: [validPartner()],
            documents: [validDoc({ id: 'd-c', docType: existing.docType, docNumber: existing.docNumber })]
        });
        expect(msg).toMatch(/インポートに失敗しました/);
        expect(msg).toContain(existing.docNumber);
        expect(await dbCounts()).toEqual(before);
    });

    test('BUG-023: 保存済みの帳票は、金額に関わらない変更で保存しても金額が変わらず、変わる保存では旧→新の合計を示す', async () => {
        await openFreshPage();
        await dbPut('app_settings', [
            { id: 'tax_settings', value: { standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor', calcMethod: 'per_line' } },
            { id: 'company_info', value: { companyName: '適格事業者', invoiceRegNumber: 'T1234567890123', fiscalStartMonth: 4 } }
        ]);
        // 旧版で per_line のまま保存された請求書（999円×2行、税 99+99=198、合計 2,196円）
        const lines = [1, 2].map(i => ({ id: `l${i}`, sortOrder: i, name: `旧明細${i}`, description: '', quantity: 1, unit: '個', unitPrice: 999, taxRateType: 'standard', amount: 999 }));
        await dbPut('documents', [{
            id: 'd-old', docType: 'invoice', docNumber: 'INV-2026-7001', status: 'issued', issueDate: '2026-05-01',
            partnerId: '', partnerSnapshot: null, lineItems: lines,
            taxSummary: { subtotal: 1998, taxDetails: [{ rateType: 'standard', rate: 0.1, taxableAmount: 1998, taxAmount: 198 }], totalTax: 198, total: 2196 },
            notes: '', internalMemo: '', childDocIds: [], createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z'
        }]);
        await reload();
        const openOld = async () => {
            await clickSubTab('invoice');
            await page.waitForSelector('.doc-card[data-id="d-old"]');
            await page.evaluate(() => document.querySelector('.doc-card[data-id="d-old"] .btn-outline-primary').click());
            await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        };
        // ステータスと備考だけ変えて保存 → 金額はそのまま
        await openOld();
        await page.select('#doc-status', 'sent');
        await page.evaluate(() => { document.getElementById('doc-notes').value = '備考だけ変更'; });
        expect(await saveDoc()).toBe('保存しました');
        let saved = (await dbAll('documents')).find(d => d.id === 'd-old');
        expect(saved.status).toBe('sent');
        expect(saved.notes).toBe('備考だけ変更');
        expect(saved.taxSummary.total).toBe(2196);
        expect(saved.taxSummary.totalTax).toBe(198);
        // 明細の単価を変えて保存 → 計算し直し、旧→新の合計をトーストで示す
        await openOld();
        await page.evaluate(() => {
            const el = document.querySelector('#line-items-body tr .line-price');
            el.value = '1999';
            el.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const msg = await saveDoc();
        saved = (await dbAll('documents')).find(d => d.id === 'd-old');
        expect(saved.taxSummary.total).toBe(3297); // 2,998 円に税率ごとに1回で 299 円
        expect(msg).toContain('¥2,196');
        expect(msg).toContain('¥3,297');
    });

    test('BUG-024: 選んだ取引先が保存の前に別タブで消されたら、帳票を保存しない', async () => {
        await openFreshPage();
        await dbPut('partners', [{ ...validPartner(), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]);
        await reload();
        const before = (await dbAll('documents')).length;
        await openNewDoc('invoice', { name: '消えた取引先' });
        await page.select('#doc-partner', 'p-sec');
        await deleteInOtherTab('partners', 'p-sec');
        const msg = await saveDoc().catch(() => toastText());
        expect(msg).toMatch(/取引先/);
        expect(msg).not.toBe('保存しました');
        expect((await dbAll('documents')).length).toBe(before);
    });

    test('BUG-025: 以前の版の「年度なし」の帳票番号が1000件を超えていても、翌年度の新規保存が終わり番号は年度つきで重ならない', async () => {
        await openFreshPage();
        await dbPut('app_settings', [{ id: 'number_format', value: { invoice: { prefix: 'INV', separator: '-', includeYear: false, digits: 4 } } }]);
        await dbPut('partners', [validPartner()]);
        // 前の年度（2025年度）に、年度なしの番号を1001件
        const olds = Array.from({ length: 1001 }, (_, i) => validDoc({
            id: `d-old-${i + 1}`, docType: 'invoice', docNumber: `INV-${String(i + 1).padStart(4, '0')}`, issueDate: '2025-06-01'
        }));
        await dbPut('documents', olds);
        await dbPut('doc_sequences', [{ id: 'invoice_2025', lastNumber: 1001 }]);
        await reload();

        await openNewDoc('invoice', { name: '翌年度の最初' });
        await page.evaluate(() => { document.getElementById('doc-issue-date').value = '2026-05-01'; });
        expect(await saveDoc()).toBe('保存しました');
        const created = (await docsOf('invoice')).find(d => (d.lineItems || [])[0]?.name === '翌年度の最初');
        // 帳票番号は必ず年度を含める（2026-12-07 依頼者の決定）。既存の番号は書き換えない
        expect(created.docNumber).toMatch(/^INV-2026-\d{4}$/);
        expect((await dbAll('documents')).find(d => d.id === 'd-old-1001').docNumber).toBe('INV-1001');
        const numbers = (await dbAll('documents')).map(d => d.docNumber);
        expect(new Set(numbers).size).toBe(numbers.length);
    });

    test('BUG-026: 帳票の種別を素早く切り替えても、一覧は最後に選んだ種別の帳票だけになる', async () => {
        await openFreshPage();
        await dbPut('partners', [validPartner()]);
        await dbPut('documents', [
            validDoc({ id: 'd-est', docType: 'estimate', docNumber: 'QT-2026-0001' }),
            validDoc({ id: 'd-inv', docType: 'invoice', docNumber: 'INV-2026-0001' })
        ]);
        await reload();
        const ids = await page.evaluate(async () => {
            // 請求書の読み出しだけを遅らせ、後から始めた見積書の描画より遅く終わるようにする
            const orig = getByIndex;
            let releaseInvoice;
            const invoiceGate = new Promise(res => { releaseInvoice = res; });
            getByIndex = (store, index, value) => trackPending((async () => {
                const r = await orig(store, index, value);
                if (value === 'invoice') await invoiceGate;
                return r;
            })());
            const idle = () => new Promise(res => {
                const check = () => (document.documentElement.dataset.pending ? setTimeout(check, 20) : res());
                check();
            });
            try {
                // 前の描画の目印を消し、これから描く見積書の一覧だけを待てるようにする
                document.getElementById('doc-list').dataset.docType = '';
                switchDocSubTab('invoice');
                switchDocSubTab('estimate');
                // 見積書の一覧を描き終えてから、止めておいた請求書の読み出しを終わらせる（必ず後から終わる）
                await new Promise(res => {
                    const check = () => (document.getElementById('doc-list').dataset.docType === 'estimate' ? res() : setTimeout(check, 20));
                    check();
                });
                releaseInvoice();
                await idle();
            } finally { getByIndex = orig; }
            return [...document.querySelectorAll('#doc-list .doc-card')].map(c => c.dataset.id);
        });
        const typeOf = Object.fromEntries((await dbAll('documents')).map(d => [d.id, d.docType]));
        expect(ids).toContain('d-est');
        expect([...new Set(ids.map(id => typeOf[id]))]).toEqual(['estimate']);
    });

    test('BUG-020: インポートは同じ id の既存データを上書きしない（要件どおりスキップ）', async () => {
        await openFreshPage();
        const original = (await dbAll('partners')).find(p => p.id === 'partner-001');
        await importJson({ appName: 'pado', partners: [{ id: 'partner-001', partnerCode: 'P0001', name: '上書きされた名前', partnerType: 'customer' }] });
        expect((await dbAll('partners')).find(p => p.id === 'partner-001').name).toBe(original.name);
    });

    // ============================================================
    // 到達していなかった処理（tools/e2e_coverage.js の集計で見つけたもの）
    // ============================================================
    const setValue = (sel, v) => page.evaluate((s2, val) => {
        const el = document.querySelector(s2);
        if (el.type === 'checkbox') el.checked = val; else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }, sel, v);
    const settingOf = async (key) => ((await dbAll('app_settings')).find(r => r.id === key) || {}).value;

    test('COV-001: 帳票番号の設定を画面で変えて保存すると、プレビュー・再読込後の欄・新しい帳票の番号に効く', async () => {
        await openFreshPage();
        await clickTab('settings');
        await page.waitForSelector('#number-format-settings input[data-type="estimate"][data-field="prefix"]');
        await setValue('#number-format-settings input[data-type="estimate"][data-field="prefix"]', 'MT');
        await setValue('#number-format-settings select[data-type="estimate"][data-field="separator"]', '_');
        await setValue('#number-format-settings input[data-type="estimate"][data-field="digits"]', '3');
        expect(await page.$eval('.number-format-preview[data-type="estimate"]', el => el.textContent)).toBe(`例: MT_${new Date().getFullYear()}_001`);
        await resetToast();
        await click('#btn-save-number-format');
        await waitToast(/帳票番号設定を保存しました/);
        expect((await settingOf('number_format')).estimate).toEqual({ prefix: 'MT', separator: '_', digits: 3 });
        await reload();
        await clickTab('settings');
        await page.waitForFunction(() => document.querySelector('#number-format-settings input[data-type="estimate"][data-field="prefix"]')?.value === 'MT', { polling: 50 });
        await openNewDoc('estimate', { name: '番号の形式' });
        expect(await saveDoc()).toBe('保存しました');
        const doc = (await docsOf('estimate')).find(d => (d.lineItems || [])[0]?.name === '番号の形式');
        expect(doc.docNumber).toMatch(/^MT_\d{4}_001$/);
    });

    test('COV-002: 帳票の詳細から「編集」でエディタが開き、「印刷」でその帳票を印刷する', async () => {
        await openFreshPage();
        await dbPut('partners', [validPartner()]);
        await dbPut('documents', [validDoc()]);
        await reload();
        await clickSubTab('estimate');
        await page.waitForSelector('.doc-card[data-id="d-sec"]');
        const openDetail = async () => {
            await click('.doc-card[data-id="d-sec"] [data-action="doc-detail"]');
            await page.waitForFunction(() => document.getElementById('doc-detail-overlay').style.display === '', { polling: 50 });
            await waitIdle();
        };
        await openDetail();
        await click('#btn-detail-edit');
        await page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 50 });
        await waitIdle();
        expect(await page.$eval('#doc-number', el => el.value)).toBe('QT-2026-9001');
        expect(await page.$eval('#doc-detail-overlay', el => el.style.display)).toBe('none');
        await click('#btn-cancel-doc');
        await openDetail();
        await click('#btn-detail-print');
        await page.waitForFunction(() => window.__printed > 0, { polling: 50 });
        expect(await page.$eval('#print-area', el => el.innerHTML)).toContain('QT-2026-9001');
        expect(await page.$eval('#doc-detail-overlay', el => el.style.display)).toBe('none');
    });

    test('COV-003: 請求書・納品書・領収書の詳細と印刷に、支払期限・納品日・但し書き・支払方法・変換元が出る', async () => {
        await openFreshPage();
        await dbPut('partners', [validPartner()]);
        await dbPut('documents', [
            validDoc({ id: 'd-inv', docType: 'invoice', docNumber: 'INV-2026-9001', dueDate: '2026-06-30', sourceDocId: 'd-x', sourceDocType: 'estimate', sourceDocNumber: 'QT-2026-0042' }),
            validDoc({ id: 'd-dn', docType: 'delivery_note', docNumber: 'DN-2026-9001', deliveryDate: '2026-05-20' }),
            validDoc({ id: 'd-rc', docType: 'receipt', docNumber: 'RC-2026-9001', receiptOf: 'お品代として', paymentMethod: 'cash' })
        ]);
        await reload();
        const detailText = async (docType, id) => {
            await clickSubTab(docType);
            await page.waitForSelector(`.doc-card[data-id="${id}"]`);
            await click(`.doc-card[data-id="${id}"] [data-action="doc-detail"]`);
            await page.waitForFunction(() => document.getElementById('doc-detail-overlay').style.display === '', { polling: 50 });
            await waitIdle();
            const text = await page.$eval('#doc-detail-body', el => el.textContent);
            await click('#btn-detail-close');
            return text;
        };
        const inv = await detailText('invoice', 'd-inv');
        expect(inv).toMatch(/支払期限\s*(2026-06-30|令和8年6月30日)/);
        expect(inv).toMatch(/見積書 QT-2026-0042 から作成/);
        expect(await detailText('delivery_note', 'd-dn')).toMatch(/納品日\s*(2026-05-20|令和8年5月20日)/);
        const rc = await detailText('receipt', 'd-rc');
        expect(rc).toMatch(/但し書き\s*お品代として/);
        expect(rc).toMatch(/支払方法\s*現金/);
        // 納品書の印刷にも納品日が出る（日付は表示設定に従い西暦か和暦）
        await click('.doc-card[data-id="d-rc"] [data-action="doc-print"]');
        await page.waitForFunction(() => window.__printed > 0, { polling: 50 });
        await clickSubTab('delivery_note');
        await page.waitForSelector('.doc-card[data-id="d-dn"]');
        await click('.doc-card[data-id="d-dn"] [data-action="doc-print"]');
        await page.waitForFunction(() => window.__printed > 1, { polling: 50 });
        expect(await page.$eval('#print-area', el => el.textContent)).toMatch(/納品日: (2026-05-20|令和8年5月20日)/);
    });

    test('COV-004: サンプルの取り込みボタンで、全削除の後にサンプルを取り込め、オフラインではボタンが押せない', async () => {
        await openFreshPage();
        await clickTab('settings');
        await click('#btn-delete-all');
        await confirmOk();
        await waitToast(/削除しました/);
        await waitIdle();
        expect((await dbCounts()).documents).toBe(0);
        await click('#import-sample-btn');
        await confirmOk();
        await page.waitForFunction(() => /インポート完了/.test(document.getElementById('sample-data-message').textContent), { timeout: 20000, polling: 100 });
        await waitIdle();
        const counts = await dbCounts();
        expect(counts.partners).toBe(10);
        expect(counts.items).toBe(15);
        expect(counts.documents).toBe(24);
        expect(await page.$eval('#import-sample-btn', el => el.disabled)).toBe(false);
        // オフラインになるとボタンを止めて案内を出し、戻れば押せる
        await page.setOfflineMode(true);
        await page.waitForFunction(() => document.getElementById('import-sample-btn').disabled
            && document.getElementById('sample-data-offline-note').style.display === 'block', { polling: 50 });
        await page.setOfflineMode(false);
        await page.waitForFunction(() => !document.getElementById('import-sample-btn').disabled, { polling: 50 });
    });

    test('COV-005: 編集中に別タブで消された帳票・取引先・品目は、保存し直しても作り直さない', async () => {
        await openFreshPage();
        await dbPut('partners', [validPartner(), validPartner({ id: 'p-gone', partnerCode: 'P8002', name: '消える取引先' })]);
        await dbPut('items', [{ id: 'i-gone', itemCode: 'I8001', name: '消える品目', taxRateType: 'standard', defaultUnitPrice: 100, unit: '式' }]);
        await dbPut('documents', [validDoc()]);
        await reload();
        // 帳票
        await clickSubTab('estimate');
        await page.waitForSelector('.doc-card[data-id="d-sec"]');
        await click('.doc-card[data-id="d-sec"] [data-action="doc-edit"]');
        await page.waitForFunction(() => document.getElementById('doc-number').value === 'QT-2026-9001', { polling: 50 });
        await dbDelete('documents', 'd-sec');
        await resetToast();
        await click('#btn-save-doc');
        await waitToast(/この帳票は削除されています/);
        await waitIdle();
        expect((await dbAll('documents')).some(d => d.id === 'd-sec')).toBe(false);
        await click('#btn-cancel-doc');
        // 取引先
        await clickTab('partners');
        await page.waitForSelector('[data-action="partner-edit"][data-id="p-gone"]');
        await click('[data-action="partner-edit"][data-id="p-gone"]');
        await page.waitForFunction(() => document.getElementById('partner-form-overlay').style.display === 'flex', { polling: 50 });
        await waitIdle();
        await dbDelete('partners', 'p-gone');
        await resetToast();
        await click('#btn-save-partner');
        await waitToast(/この取引先は削除されています/);
        await waitIdle();
        expect((await dbAll('partners')).some(x => x.id === 'p-gone')).toBe(false);
        await click('#btn-close-partner-form');
        // 品目
        await clickTab('items');
        await page.waitForSelector('[data-action="item-edit"][data-id="i-gone"]');
        await click('[data-action="item-edit"][data-id="i-gone"]');
        await page.waitForFunction(() => document.getElementById('item-form-overlay').style.display === 'flex', { polling: 50 });
        await waitIdle();
        await dbDelete('items', 'i-gone');
        await resetToast();
        await click('#btn-save-item');
        await waitToast(/この品目は削除されています/);
        await waitIdle();
        expect((await dbAll('items')).some(x => x.id === 'i-gone')).toBe(false);
    });

    test('COV-006: JSON として読めないファイルは取り込まず、DB は変わらない', async () => {
        await openFreshPage();
        const before = await dbCounts();
        await clickTab('settings');
        await resetToast();
        const file = path.join(TMP_DIR, `broken-${Date.now()}.json`);
        fs.writeFileSync(file, '{"appName": "pado", "partners": [');
        await (await page.$('#import-file')).uploadFile(file);
        await waitToast(/インポートに失敗しました/);
        expect(await toastText()).toMatch(/JSONファイルの形式が不正です/);
        expect(await dbCounts()).toEqual(before);
        // 同じファイルを選び直せるよう、ファイルの欄は空に戻っている
        expect(await page.$eval('#import-file', el => el.value)).toBe('');
    });

    test('COV-007: 既存と同じ品目コードの品目も取り込め、コードは振り直されて重ならない', async () => {
        await openFreshPage();
        const existing = (await dbAll('items'))[0];
        expect(existing).toBeTruthy();
        const msg = await importJson({ appName: 'pado', items: [{ id: 'i-dup', itemCode: existing.itemCode, name: '同じコードの品目', taxRateType: 'standard' }] });
        expect(msg).toMatch(/インポートが完了しました/);
        const items = await dbAll('items');
        const added = items.find(i => i.id === 'i-dup');
        expect(added).toBeTruthy();
        expect(added.itemCode).not.toBe(existing.itemCode);
        const codes = items.map(i => i.itemCode);
        expect(new Set(codes).size).toBe(codes.length);
    });

    test('COV-008: 領収書を金額に関わらない変更で保存し直すと、保存済みの印紙税額を保つ', async () => {
        await openFreshPage();
        await dbPut('partners', [validPartner()]);
        // 保存済みの値は、今の計算（6万円 → 200円）と違う値にしておき、計算し直していないことを見分ける
        await dbPut('documents', [validDoc({
            id: 'd-stamp', docType: 'receipt', docNumber: 'RC-2026-9002', paymentMethod: 'cash', receiptOf: 'お品代',
            lineItems: [{ id: 'l1', sortOrder: 1, name: '品代', description: '', quantity: 1, unit: '式', unitPrice: 60000, taxRateType: 'standard', amount: 60000 }],
            taxSummary: { subtotal: 60000, taxDetails: [{ rateType: 'standard', rate: 0.1, taxableAmount: 60000, taxAmount: 6000 }], totalTax: 6000, total: 66000 },
            revenueStampRequired: true, revenueStampAmount: 400
        })]);
        await reload();
        await clickSubTab('receipt');
        await page.waitForSelector('.doc-card[data-id="d-stamp"]');
        await click('.doc-card[data-id="d-stamp"] [data-action="doc-edit"]');
        await page.waitForFunction(() => document.getElementById('doc-number').value === 'RC-2026-9002', { polling: 50 });
        await waitIdle();
        await setValue('#doc-notes', '備考だけ変える');
        expect(await saveDoc()).toMatch(/保存しました/);
        const saved = (await dbAll('documents')).find(d => d.id === 'd-stamp');
        expect(saved.notes).toBe('備考だけ変える');
        expect(saved.revenueStampRequired).toBe(true);
        expect(saved.revenueStampAmount).toBe(400);
        expect(saved.taxSummary.total).toBe(66000);
    });

    test('COV-009: 明細の品名に登録済みの品目名を入れると、単価・単位・税区分・説明が入り金額が計算される', async () => {
        await openFreshPage();
        await dbPut('items', [{ id: 'i-auto', itemCode: 'I8101', name: '自動入力の品目', taxRateType: 'reduced', defaultUnitPrice: 1234, unit: '個', description: '説明つき' }]);
        await reload();
        await openNewDoc('estimate', { name: '自動入力の品目', qty: '2', price: '1' });
        await waitIdle();
        const row = await page.$eval('#line-items-body tr:first-child', tr => ({
            price: tr.querySelector('.line-price').value,
            unit: tr.querySelector('.line-unit').value,
            tax: tr.querySelector('.line-tax').value,
            desc: tr.querySelector('.line-desc').value,
            amount: tr.querySelector('.line-amount').textContent
        }));
        expect(row).toEqual({ price: '1234', unit: '個', tax: 'reduced', desc: '説明つき', amount: '¥2,468' });
    });

    test('COV-010: 設定の保存で、誤った登録番号・税率は保存せずに理由を示す', async () => {
        await openFreshPage();
        await clickTab('settings');
        await page.waitForFunction(() => document.getElementById('setting-company-name').value !== '', { polling: 100 });
        const companyBefore = await settingOf('company_info');
        const taxBefore = await settingOf('tax_settings');
        await setValue('#setting-invoice-reg-number', 'T123');
        await resetToast();
        await click('#btn-save-company');
        await waitToast(/./);
        expect(await toastText()).not.toMatch(/保存しました/);
        await setValue('#setting-standard-rate', '101');
        await resetToast();
        await click('#btn-save-tax');
        await waitToast(/税率は0〜100の整数で入力してください/);
        await waitIdle();
        expect(await settingOf('company_info')).toEqual(companyBefore);
        expect(await settingOf('tax_settings')).toEqual(taxBefore);
    });

    test('COV-011: 書き出し・全削除・一覧の操作が途中で失敗したら、エラーを示してデータを変えない', async () => {
        await openFreshPage();
        const before = await dbCounts();
        await clickTab('settings');
        // 書き出しの読み出しを失敗させる（アプリの関数を一時的に差し替える）
        await page.evaluate(() => {
            window.__origGetAll = getAllFromStore;
            getAllFromStore = () => Promise.reject(new Error('読み出しの失敗（テスト）'));
        });
        await resetToast();
        await click('#btn-export');
        await waitToast(/エクスポート中にエラーが発生しました: 読み出しの失敗（テスト）/);
        await page.evaluate(() => { getAllFromStore = window.__origGetAll; });
        // 全削除の書き込みを失敗させる
        await page.evaluate(() => {
            window.__origTx = runWriteTx;
            runWriteTx = () => Promise.reject(new Error('書き込みの失敗（テスト）'));
        });
        await resetToast();
        await click('#btn-delete-all');
        await confirmOk();
        await waitToast(/削除中にエラーが発生しました: 書き込みの失敗（テスト）/);
        await page.evaluate(() => { runWriteTx = window.__origTx; });
        await waitIdle();
        expect(await dbCounts()).toEqual(before);
        // 一覧のボタンの処理が失敗したときも、黙らずにエラーを示す
        await page.evaluate(() => {
            window.__origEdit = editPartner;
            editPartner = () => Promise.reject(new Error('開けない（テスト）'));
        });
        await clickTab('partners');
        await page.waitForSelector('[data-action="partner-edit"]');
        await resetToast();
        await click('[data-action="partner-edit"]');
        await waitToast(/操作中にエラーが発生しました: 開けない（テスト）/);
        await page.evaluate(() => { editPartner = window.__origEdit; });
    });

    // ============================================================
    // アプリの更新・起動時の DB の失敗・スクロールトップ
    // ============================================================
    const bannerShown = (p = page) => p.$eval('#update-banner', el => el.style.display === 'flex');
    const waitBanner = (p = page) => p.waitForFunction(
        () => document.getElementById('update-banner').style.display === 'flex', { timeout: 30000, polling: 100 });
    const waitUpdateStatus = (text) => page.waitForFunction(
        (t) => document.getElementById('update-check-status').textContent === t, { timeout: 30000, polling: 50 }, text);
    const waitControlled = (p = page) => p.waitForFunction(
        () => !!navigator.serviceWorker.controller, { timeout: 30000, polling: 100 });
    const buildText = (p = page) => p.$eval('#app-info-display', el => el.textContent);
    const hasWaiting = (p = page) => p.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()).waiting);

    /** テスト用の配信（sw.js を差し替えられる）でアプリを開き、Service Worker の制御下に入るまで待つ */
    async function openViaSwap({ beforeLoad } = {}) {
        swap.state.next = 0;
        swap.state.swStatus = 0;
        swap.state.swHold = null;
        // url が BASE_URL でないので openFreshPage は起動を待たない。ここで待つ
        await openFreshPage({ url: swap.url, allowNotify: true, beforeLoad });
        await waitReady();
        await waitControlled();
    }

    test('UPD-001: 新しい版が無ければ「更新を確認」でバナーを出さず、新しい版を配るとバナーが出て、押すと新しい版に切り替わって再読み込みする', async () => {
        await openViaSwap();
        const oldBuild = await buildText();
        expect(oldBuild).not.toMatch(/E2E-NEXT/);
        expect(await bannerShown()).toBe(false);
        await clickTab('settings');

        // 新しい版が無い。表示は少し後に消える（次の確認と重ならないよう、消えるのを待つ）
        await click('#check-update-btn');
        await waitUpdateStatus('最新バージョンです');
        expect(await bannerShown()).toBe(false);
        await waitUpdateStatus('');

        // sw.js を取れない
        swap.state.swStatus = 503;
        await click('#check-update-btn');
        await waitUpdateStatus('確認に失敗しました');
        expect(await bannerShown()).toBe(false);
        swap.state.swStatus = 0;

        // 新しい版を配る。待機するだけで、まだ切り替わらない
        swap.state.next = 1;
        await click('#check-update-btn');
        await waitUpdateStatus('新しいバージョンを検出しました');
        expect(await bannerShown()).toBe(true);
        expect(await hasWaiting()).toBe(true);
        expect(await buildText()).toBe(oldBuild);

        // 別のタブで開くと、待機している版があるので起動時にバナーが出る
        const page2 = await watchCsp(await context.newPage());
        await coverage.start(page2);
        page2.setDefaultTimeout(20000);
        const page2Errors = [];
        page2.on('pageerror', e => page2Errors.push(e.message));
        await page2.goto(swap.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page2.waitForFunction(() => document.body.dataset.appReady === 'true', { timeout: 30000, polling: 100 });
        await waitBanner(page2);
        expect(await buildText(page2)).toBe(oldBuild);

        // バナーを押す → SKIP_WAITING → controllerchange → 再読み込み
        await page.evaluate(() => { window.__beforeUpdate = true; });
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }),
            click('#update-banner-btn')
        ]);
        await waitReady();
        expect(await page.evaluate(() => window.__beforeUpdate)).toBeUndefined();
        expect(await buildText()).toBe('Build: E2E-NEXT-1');
        expect(await bannerShown()).toBe(false);
        expect(await hasWaiting()).toBe(false);
        // 古い版のキャッシュは消え、新しい版のキャッシュだけが残る
        await page.waitForFunction(async () => JSON.stringify(await caches.keys()) === '["pado-e2e-next-1"]',
            { timeout: 20000, polling: 100 });

        // 別のタブは、切り替わった後に押しても再読み込みだけして新しい版になる（待機している版はもう無い）
        expect(await buildText(page2)).toBe(oldBuild);
        await Promise.all([
            page2.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }),
            page2.evaluate(() => document.getElementById('update-banner-btn').click())
        ]);
        await page2.waitForFunction(() => document.body.dataset.appReady === 'true', { timeout: 30000, polling: 100 });
        expect(await buildText(page2)).toBe('Build: E2E-NEXT-1');
        expect(await bannerShown(page2)).toBe(false);
        await coverage.save(page2, 'security');
        expect(page2Errors).toEqual([]);
        expect(pageErrors).toEqual([]);
    });

    test('UPD-002: 画面に戻ったときの確認で新しい版を見つけるとバナーが出る。閉じても、押すまでは次に開いたときにまた出る', async () => {
        await openViaSwap();
        const oldBuild = await buildText();
        swap.state.next = 2;
        // 画面に戻った（visibilitychange）ときの確認。updatefound → installed でバナーを出す
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await waitBanner();
        // 閉じる
        await click('#update-banner-close');
        expect(await bannerShown()).toBe(false);
        // 押していないので待機のまま。開き直すと起動時にまた出て、版は古いまま
        await reload();
        await waitBanner();
        expect(await hasWaiting()).toBe(true);
        expect(await buildText()).toBe(oldBuild);
        // 待機している版があるときの「更新を確認」は、取りに行かずにそれを示す
        await click('#update-banner-close');
        await clickTab('settings');
        await click('#check-update-btn');
        await waitUpdateStatus('新しいバージョンを検出しました');
        expect(await bannerShown()).toBe(true);
        expect(pageErrors).toEqual([]);
    });

    test('UPD-003: Service Worker を登録できなかったときは、「更新を確認」で未登録と示し、起動は止まらない', async () => {
        await openFreshPage({
            beforeLoad: (p) => p.evaluateOnNewDocument(() => {
                navigator.serviceWorker.register = () => Promise.reject(new Error('登録の失敗（テスト）'));
            })
        });
        await clickTab('settings');
        await click('#check-update-btn');
        await waitUpdateStatus('Service Workerが未登録です');
        expect(await bannerShown()).toBe(false);
        expect(pageErrors).toEqual([]);
    });

    /**
     * indexedDB.open('PadoDB') を失敗させてアプリを開く。
     * mode 'event' は要求の error イベントで、'throw' は呼んだ時点の例外で失敗させる
     */
    async function openWithBrokenDB(mode) {
        await openFreshPage({
            url: `${BASE_URL}/`,
            beforeLoad: async (p) => { await installRetryClock(p, { minMs: 100 }); await p.evaluateOnNewDocument((m) => {
                const original = IDBFactory.prototype.open;
                IDBFactory.prototype.open = function (name, ...rest) {
                    if (name !== 'PadoDB') return original.call(this, name, ...rest);
                    const error = new DOMException('ストレージを使えません（テスト）', 'InvalidStateError');
                    if (m === 'throw') throw error;
                    const req = {};
                    setTimeout(() => { if (req.onerror) req.onerror({ target: { error } }); }, 0);
                    return req;
                };
            }, mode); }
        });
    }

    for (const [id, mode, label] of [['DB-001', 'event', 'error イベント'], ['DB-002', 'throw', '例外']]) {
        test(`${id}: 起動時に DB を開けない（${label}）と、閉じられるエラーを示し、ページは落ちない`, async () => {
            await openWithBrokenDB(mode);
            // 起動時はやり直す（0.5・1・2・4秒）。時計を進めて、全部失敗したところを見る
            for (const ms of [500, 1000, 2000, 4000]) {
                await page.waitForFunction((d) => window.__clock.held().includes(d), { polling: 50 }, ms);
                await page.evaluate((d) => window.__clock.advance(d), ms);
            }
            await waitToast(/データベースの初期化に失敗しました: ストレージを使えません（テスト）/);
            expect(await page.$eval('#toast', el => el.classList.contains('error'))).toBe(true);
            await waitIdle();
            expect(pageErrors).toEqual([]);
            expect(await page.evaluate(() => document.body.dataset.appReady)).toBeUndefined();
            // エラーは自動では消えないので、閉じるボタンで閉じられること
            await click('#toast-close');
            await page.waitForFunction(() => document.getElementById('toast').style.display === 'none', { timeout: 5000, polling: 50 });
        });
    }

    test('SCR-001: スクロールした後、トップへ戻るボタンで先頭に戻る', async () => {
        await openFreshPage();
        await page.setViewport({ width: 1280, height: 400 });
        await clickSubTab('estimate');
        await page.waitForFunction(() => document.documentElement.scrollHeight > window.innerHeight + 200, { polling: 100 });
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await page.waitForFunction(() => window.scrollY > 0, { polling: 50 });
        // ボタンはスクロールした後も見えていて、ほかの要素に覆われていない
        const onTop = await page.evaluate(() => {
            const b = document.getElementById('scroll-top-btn');
            const r = b.getBoundingClientRect();
            return r.width > 0 && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b;
        });
        expect(onTop).toBe(true);
        await page.click('#scroll-top-btn');   // 実際のマウスで押す
        await page.waitForFunction(() => window.scrollY === 0, { timeout: 10000, polling: 50 });
    });
    /**
     * 1秒以上の setTimeout をページの時計から外し、window.__advance(ms) で進めたときだけ動かす。
     * 短いタイマー（描画・trackPending の 0ms など）は本物のまま動かす。固定の時間を待たずに「3秒後」を作る
     */
    const installManualClock = (p) => p.evaluateOnNewDocument(() => {
        const realSet = window.setTimeout.bind(window);
        const realClear = window.clearTimeout.bind(window);
        const held = new Map();
        let now = 0;
        let seq = 0;
        window.setTimeout = function (fn, ms, ...args) {
            if (typeof fn !== 'function' || !(Number(ms) >= 1000)) return realSet(fn, ms, ...args);
            const id = 1e9 + (++seq);
            held.set(id, { due: now + Number(ms), fn, args });
            return id;
        };
        window.clearTimeout = function (id) {
            if (held.has(id)) held.delete(id);
            else realClear(id);
        };
        window.__advance = (ms) => {
            const until = now + ms;
            for (;;) {
                const next = [...held.entries()].filter(([, t]) => t.due <= until).sort((a, b) => a[1].due - b[1].due)[0];
                if (!next) break;
                held.delete(next[0]);
                now = next[1].due;
                next[1].fn(...next[1].args);
            }
            now = until;
        };
    });

    test('UPD-004: 「最新バージョンです」を3秒後に消すタイマーは、その後に出した確認の表示（失敗・確認中・更新あり）を消さない', async () => {
        await openViaSwap({ beforeLoad: installManualClock });
        await clickTab('settings');
        const status = () => page.$eval('#update-check-status', el => el.textContent);
        const advance = (ms) => page.evaluate(m => window.__advance(m), ms);
        const showLatest = async () => {
            await click('#check-update-btn');
            await waitUpdateStatus('最新バージョンです');
        };

        // 自分が出した表示は、3秒経つと消える
        await showLatest();
        await advance(2999);
        expect(await status()).toBe('最新バージョンです');
        await advance(1);
        expect(await status()).toBe('');

        // 最新です → 3秒経つ前に失敗 → 3秒経っても失敗が残る
        await showLatest();
        swap.state.swStatus = 503;
        await click('#check-update-btn');
        await waitUpdateStatus('確認に失敗しました');
        await advance(3000);
        expect(await status()).toBe('確認に失敗しました');
        swap.state.swStatus = 0;

        // 最新です → 3秒経つ前に次の確認（応答が来ない間は確認中）→ 3秒経っても確認中が残る
        await showLatest();
        let release;
        swap.state.swHold = new Promise(r => { release = r; });
        await click('#check-update-btn');
        await waitUpdateStatus('確認中...');
        await advance(3000);
        expect(await status()).toBe('確認中...');
        swap.state.swHold = null;
        release();
        // 応答が来て出した「最新です」は、それ自身のタイマーで消える
        await waitUpdateStatus('最新バージョンです');
        await advance(3000);
        expect(await status()).toBe('');

        // 最新です → 3秒経つ前に新しい版を見つける → 3秒経っても更新ありが残る
        await showLatest();
        swap.state.next = 4;
        await click('#check-update-btn');
        await waitUpdateStatus('新しいバージョンを検出しました');
        await advance(3000);
        expect(await status()).toBe('新しいバージョンを検出しました');
        expect(await bannerShown()).toBe(true);
        expect(pageErrors).toEqual([]);
    });

    /** 2つの矩形が重なるか（辺が接するだけなら重ならない） */
    const overlaps = (a, b) => !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
    /** トーストとトップへ戻るボタンの間に空ける幅（px）。接するほど近いと押し分けにくい */
    const TOAST_BTN_GAP = 8;

    for (const [width, height] of [[375, 667], [360, 640], [320, 568], [768, 1024], [1280, 900]]) {
        test(`TST-001: 幅 ${width}px で、自動では消えないトースト（サンプルの取り込みのお知らせ）がトップへ戻るボタンに重ならない`, async () => {
            await openFreshPage({ beforeLoad: (p) => p.setViewport({ width, height }) });
            await waitToast(/サンプルデータを読み込みました/);
            // 出るときの動き（toast-in）が終わってから測る
            await page.waitForFunction(() => document.getElementById('toast').getAnimations().length === 0, { polling: 50 });
            const m = await page.evaluate(() => {
                const rect = (id) => {
                    const r = document.getElementById(id).getBoundingClientRect();
                    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
                };
                const hit = (id) => {
                    const el = document.getElementById(id);
                    const r = el.getBoundingClientRect();
                    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
                };
                return {
                    toast: rect('toast'), btn: rect('scroll-top-btn'),
                    btnHit: hit('scroll-top-btn'), closeHit: hit('toast-close'),
                    scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth
                };
            });
            expect(m.toast.width).toBeGreaterThan(0);
            // ボタンの周りに TOAST_BTN_GAP を足した範囲にも入らない
            const g = TOAST_BTN_GAP;
            const btnArea = { left: m.btn.left - g, right: m.btn.right + g, top: m.btn.top - g, bottom: m.btn.bottom + g };
            expect(overlaps(m.toast, btnArea)).toBe(false);
            // トーストは画面の中に収まり、横にはみ出さない
            expect(m.toast.left).toBeGreaterThanOrEqual(0);
            expect(m.toast.right).toBeLessThanOrEqual(width);
            expect(m.scrollW).toBeLessThanOrEqual(m.innerW);
            // どちらのボタンも、ほかの要素に覆われずに押せる
            expect(m.btnHit).toBe(true);
            expect(m.closeHit).toBe(true);
            expect(pageErrors).toEqual([]);
        });
    }
});
