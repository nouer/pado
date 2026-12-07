'use strict';
/**
 * E2E の共通の道具。テストごとに新しいブラウザコンテキストでアプリを開き、DB を直接読み書きする。
 * security.e2e.test.js と同じ作法（固定の待ちを使わず、アプリの印や画面の状態を待つ）。
 *
 *   const h = createHarness({ label: 'decisions' });
 *   beforeAll(h.launch); afterAll(h.close); afterEach(h.closeContext);
 *   await h.openFreshPage();
 *
 * 置き場を tools/ にしているのは、local_app/ に置くと配信されてしまうから。
 */
const puppeteer = require('puppeteer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const coverage = require('./e2e_coverage');

const BASE_URL = `http://${process.env.E2E_APP_HOST || 'pado-app'}:80`;

function launchBrowser(extraArgs = []) {
    return puppeteer.launch({
        headless: 'new',
        timeout: 60000,
        protocolTimeout: 90000,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            `--unsafely-treat-insecure-origin-as-secure=${BASE_URL}`,
            ...extraArgs
        ]
    });
}

function createHarness({ label }) {
    const h = { browser: null, context: null, page: null, pageErrors: [], cspViolations: [] };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `pado-${label}-`));

    h.launch = async () => { h.browser = await launchBrowser(); };
    h.close = async () => {
        if (h.browser) await h.browser.close();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* 無視 */ }
    };
    h.closeContext = async () => {
        await coverage.save(h.page, label);
        if (h.context) await h.context.close().catch(e => console.warn('context.close:', e.message));
        h.context = null;
    };
    h.writeTmp = (name, content) => {
        const file = path.join(tmpDir, name);
        fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
        return file;
    };

    /**
     * 新しいコンテキストでアプリを開く。お知らせ（notify.html）は既定で止める（トーストを奪うため）。
     * @param {object} [opts]
     * @param {string} [opts.url]
     * @param {{width:number,height:number}} [opts.viewport]
     * @param {Function} [opts.beforeLoad] - page を受け取り、goto の前に呼ぶ
     * @param {boolean} [opts.waitApp] - 起動の完了（body[data-app-ready]）を待つか
     */
    h.openFreshPage = async ({ url = BASE_URL, viewport = { width: 1280, height: 900 }, beforeLoad, waitApp = true } = {}) => {
        h.context = await h.browser.createIncognitoBrowserContext();
        const page = await h.context.newPage();
        h.page = page;
        await coverage.start(page);
        page.setDefaultTimeout(20000);
        await page.setViewport(viewport);
        h.pageErrors = [];
        h.cspViolations = [];
        page.on('pageerror', e => h.pageErrors.push(e.message));
        page.on('console', msg => {
            const text = msg.text();
            if (/Content Security Policy|Refused to (execute|load|apply)/i.test(text)) h.cspViolations.push(text);
        });
        page.on('dialog', d => d.dismiss());
        await page.setRequestInterception(true);
        page.on('request', req => {
            if (new URL(req.url()).pathname === '/notify.html') req.abort();
            else req.continue();
        });
        await page.evaluateOnNewDocument(() => {
            window.__csp = [];
            document.addEventListener('securitypolicyviolation', e => {
                window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`);
            });
            window.print = () => {};
            window.open = () => null;
        });
        if (beforeLoad) await beforeLoad(page);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        if (waitApp) await h.waitReady();
        return page;
    };

    h.waitReady = () => h.page.waitForFunction(
        () => document.body && document.body.dataset.appReady === 'true', { timeout: 30000, polling: 100 });
    h.reload = async () => {
        await h.page.reload({ waitUntil: 'domcontentloaded' });
        await h.waitReady();
    };
    h.click = (selector) => h.page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error('要素がありません: ' + sel);
        el.click();
    }, selector);
    h.clickTab = async (tab) => {
        await h.page.evaluate(t => document.querySelector(`#main-tab-nav .tab-btn[data-tab="${t}"]`).click(), tab);
        await h.page.waitForFunction(t => document.getElementById(`tab-${t}`).classList.contains('active'), { polling: 100 }, tab);
    };
    h.clickSubTab = async (docType) => {
        await h.clickTab('documents');
        await h.page.evaluate(t => document.querySelector(`#doc-sub-tab-nav .sub-tab-btn[data-doc-type="${t}"]`).click(), docType);
        await h.page.waitForFunction(t => document.getElementById('doc-list')?.dataset.docType === t, { polling: 50 }, docType);
    };
    h.resetToast = () => h.page.evaluate(() => { document.getElementById('toast-text').textContent = ''; });
    h.waitToast = (pattern) => h.page.waitForFunction(
        (src) => new RegExp(src).test(document.getElementById('toast-text').textContent),
        { timeout: 30000, polling: 100 }, pattern.source || pattern);
    h.toastText = () => h.page.$eval('#toast-text', el => el.textContent);
    h.waitIdle = () => h.page.waitForFunction(() => !document.documentElement.dataset.pending, { timeout: 20000, polling: 50 });
    h.setValue = (sel, v) => h.page.evaluate((s2, val) => {
        const el = document.querySelector(s2);
        if (el.type === 'checkbox') el.checked = val; else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }, sel, v);

    /** DB を直接読む（アプリの関数は使わない） */
    h.dbAll = (store) => h.page.evaluate((s) => new Promise((resolve, reject) => {
        const r = indexedDB.open('PadoDB');
        r.onsuccess = () => {
            const q = r.result.transaction(s, 'readonly').objectStore(s).getAll();
            q.onsuccess = () => { r.result.close(); resolve(q.result); };
            q.onerror = () => reject(q.error);
        };
        r.onerror = () => reject(r.error);
    }), store);
    /** DB に直接書く（古い形のデータの再現用） */
    h.dbPut = (store, records) => h.page.evaluate((s, recs) => new Promise((resolve, reject) => {
        const r = indexedDB.open('PadoDB');
        r.onsuccess = () => {
            const tx = r.result.transaction(s, 'readwrite');
            recs.forEach(rec => tx.objectStore(s).put(rec));
            tx.oncomplete = () => { r.result.close(); resolve(); };
            tx.onerror = () => reject(tx.error);
        };
        r.onerror = () => reject(r.error);
    }), store, records);
    h.dbDelete = (store, id) => h.page.evaluate((s, key) => new Promise((resolve, reject) => {
        const r = indexedDB.open('PadoDB');
        r.onsuccess = () => {
            const tx = r.result.transaction(s, 'readwrite');
            tx.objectStore(s).delete(key);
            tx.oncomplete = () => { r.result.close(); resolve(); };
            tx.onerror = () => reject(tx.error);
        };
        r.onerror = () => reject(r.error);
    }), store, id);
    /** ストアを空にする（最初の起動で入るサンプルデータを除いて、テストのデータだけで始める） */
    h.dbClear = (stores) => h.page.evaluate((names) => new Promise((resolve, reject) => {
        const r = indexedDB.open('PadoDB');
        r.onsuccess = () => {
            const tx = r.result.transaction(names, 'readwrite');
            names.forEach(n => tx.objectStore(n).clear());
            tx.oncomplete = () => { r.result.close(); resolve(); };
            tx.onerror = () => reject(tx.error);
        };
        r.onerror = () => reject(r.error);
    }), stores);
    h.settingOf = async (key) => ((await h.dbAll('app_settings')).find(r => r.id === key) || {}).value;

    /** 新しい帳票のエディタを開き、1行目を入れる */
    h.openNewDoc = async (docType, { name = 'テスト品目', qty = '1', price = '1000' } = {}) => {
        await h.clickSubTab(docType);
        await h.click('#btn-new-doc');
        await h.page.waitForFunction(() => document.getElementById('doc-editor-overlay').style.display === 'flex', { polling: 100 });
        await h.page.waitForFunction(() => document.getElementById('doc-number').value === '(自動採番)', { polling: 100 });
        await h.page.evaluate((row) => {
            const tr = document.querySelector('#line-items-body tr');
            const set = (sel, v) => {
                const el = tr.querySelector(sel);
                el.value = v;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
            };
            set('.line-name', row.name);
            set('.line-qty', row.qty);
            set('.line-price', row.price);
        }, { name, qty, price });
    };
    h.saveDoc = async () => {
        await h.resetToast();
        await h.click('#btn-save-doc');
        await h.waitToast(/保存/);
        return h.toastText();
    };
    h.docsOf = async (docType) => (await h.dbAll('documents')).filter(d => d.docType === docType);
    return h;
}

const validPartner = (over = {}) => ({ id: 'p-sec', partnerCode: 'P8001', name: '検証用取引先', partnerType: 'customer', ...over });
const validDoc = (over = {}) => ({
    id: 'd-sec', docType: 'estimate', docNumber: 'QT-2026-9001', status: 'draft', issueDate: '2026-05-01',
    partnerId: 'p-sec', partnerSnapshot: { name: '検証用取引先', honorific: '御中' },
    lineItems: [{ id: 'l1', sortOrder: 1, name: '作業', description: '', quantity: 1, unit: '式', unitPrice: 1000, taxRateType: 'standard', amount: 1000 }],
    taxSummary: { subtotal: 1000, taxDetails: [{ rateType: 'standard', rate: 0.1, taxableAmount: 1000, taxAmount: 100 }], totalTax: 100, total: 1100 },
    notes: '', internalMemo: '', childDocIds: [], ...over
});

module.exports = { BASE_URL, launchBrowser, createHarness, validPartner, validDoc };
