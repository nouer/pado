/**
 * script.js - Pado 帳票管理アプリ メインスクリプト
 * DB操作・UI操作・タブ制御を担当
 */

// ============================================================
// ユーティリティ
// ============================================================
function generateId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return crypto.randomUUID();
    }
    return 'id_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
}

async function hashString(str) {
    const data = new TextEncoder().encode(str);
    const buf = await trackPending(crypto.subtle.digest('SHA-256', data));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ============================================================
// グローバル状態
// ============================================================
let db = null;
let currentDocType = 'estimate';
let editingDocId = null;
let _pendingNotificationHash = null;

// 帳票エディタで開いている帳票の種別と、変換で作るときの変換元（保存時に引き継ぐ）
let editorDocType = null;
let editorSource = null;

// 保存中の再入防止（連打で二重登録しない）
let _savingDoc = false;
let _savingPartner = false;
let _savingItem = false;

// ステータスの表示名は pado.calc.js の DOC_STATUS_LABELS
const STATUS_LABELS = DOC_STATUS_LABELS;

/** 初回のサンプル自動読み込みを済ませた印（全データ削除でも消さない） */
const SAMPLE_LOADED_KEY = 'sample_data_loaded';
/** エクスポート・インポートの対象にする設定 */
const EXPORT_SETTING_KEYS = ['company_info', 'tax_settings', 'number_format', 'display_settings'];
const ALL_STORES = ['partners', 'items', 'documents', 'doc_sequences', 'app_settings'];

/** ステータスのバッジに使うクラス名（保存値をそのまま属性に入れない） */
function statusClassOf(status) {
    return 'status-' + (VALID_DOC_STATUSES.includes(status) ? status : 'draft');
}

/** 数として表示できる値だけを文字にする（数量・単価の入力欄・表示用） */
function numText(value, fallback) {
    return (typeof value === 'number' && Number.isFinite(value)) ? String(value) : String(fallback);
}

// DOC_TYPE_LABELS は pado.calc.js で定義済み

const UNIT_OPTIONS = ['式','個','本','枚','台','セット','時間','人月','人日','kg','m','㎡'];

// ============================================================
// 処理中の印
// ============================================================
// DB の読み書き・fetch・ファイルの読み込みの途中は <html data-pending="件数"> を付け、
// すべて終わったら外す。E2E は固定の時間を待たず、この印が消えるのを待つ。
// 数を減らすのは次の task にする。await の続き（描画）は microtask で先に走り、
// 続きが新しい読み書きを始めたときは減らす前に数が増えるので、0 になるのは描き終えた後だけになる
let pendingCount = 0;

// 最初は隠しておく要素は、HTML では class="is-hidden" にしてある（CSP で style 属性を使えないため）。
// 表示の切り替えは従来どおり style.display（CSSOM。CSP に当たらない）で行うので、読み込んだ時点で
// クラスを外して style.display = 'none' に置き換える（クラスが付いたままだと style.display = '' で出せない）
document.querySelectorAll('.is-hidden').forEach((el) => {
    el.style.display = 'none';
    el.classList.remove('is-hidden');
});

function trackPending(promise) {
    pendingCount++;
    document.documentElement.dataset.pending = String(pendingCount);
    const done = () => setTimeout(() => {
        pendingCount--;
        if (pendingCount === 0) delete document.documentElement.dataset.pending;
        else document.documentElement.dataset.pending = String(pendingCount);
    }, 0);
    promise.then(done, done);
    return promise;
}

// ============================================================
// IndexedDB
// ============================================================
function openDB() {
    return trackPending(new Promise((resolve, reject) => {
        const req = indexedDB.open('PadoDB', 1);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;

            // partners
            if (!db.objectStoreNames.contains('partners')) {
                const store = db.createObjectStore('partners', { keyPath: 'id' });
                store.createIndex('name', 'name', { unique: false });
                store.createIndex('nameKana', 'nameKana', { unique: false });
                store.createIndex('partnerCode', 'partnerCode', { unique: true });
                store.createIndex('partnerType', 'partnerType', { unique: false });
            }
            // items
            if (!db.objectStoreNames.contains('items')) {
                const store = db.createObjectStore('items', { keyPath: 'id' });
                store.createIndex('name', 'name', { unique: false });
                store.createIndex('itemCode', 'itemCode', { unique: true });
                store.createIndex('taxRateType', 'taxRateType', { unique: false });
            }
            // documents
            if (!db.objectStoreNames.contains('documents')) {
                const store = db.createObjectStore('documents', { keyPath: 'id' });
                store.createIndex('docType', 'docType', { unique: false });
                store.createIndex('docNumber', 'docNumber', { unique: false });
                store.createIndex('partnerId', 'partnerId', { unique: false });
                store.createIndex('issueDate', 'issueDate', { unique: false });
                store.createIndex('status', 'status', { unique: false });
                store.createIndex('sourceDocId', 'sourceDocId', { unique: false });
            }
            // doc_sequences
            if (!db.objectStoreNames.contains('doc_sequences')) {
                db.createObjectStore('doc_sequences', { keyPath: 'id' });
            }
            // app_settings
            if (!db.objectStoreNames.contains('app_settings')) {
                db.createObjectStore('app_settings', { keyPath: 'id' });
            }
        };
        req.onsuccess = (e) => resolve(e.target.result);
        req.onerror = (e) => reject(e.target.error);
    }));
}

// 起動時にデータベースを開けないときの、やり直しまでの間（ミリ秒）。この数だけやり直す（2026-12-07 依頼者の決定）
const DB_OPEN_RETRY_DELAYS_MS = [500, 1000, 2000, 4000];

/** ms ミリ秒待つ（処理中の印を付けたまま待つ） */
function waitMs(ms) {
    return trackPending(new Promise(resolve => setTimeout(resolve, ms)));
}

/**
 * データベースを開く。開けなければ DB_OPEN_RETRY_DELAYS_MS の間をおいてやり直し、
 * 全部失敗したら最後のエラーで reject する
 * @returns {Promise<IDBDatabase>}
 */
async function openDBWithRetry() {
    let lastError = null;
    for (let attempt = 0; attempt <= DB_OPEN_RETRY_DELAYS_MS.length; attempt++) {
        if (attempt > 0) await waitMs(DB_OPEN_RETRY_DELAYS_MS[attempt - 1]);
        try {
            return await openDB();
        } catch (err) {
            lastError = err;
            console.warn(`[Pado] データベースを開けませんでした（${attempt + 1}回目）:`, err);
        }
    }
    throw lastError;
}

/**
 * 書き込みトランザクションを1つ開き、enqueue(tx) の中で同期的にリクエストを積む。
 * 成功は tx.oncomplete、失敗は tx.onabort / tx.onerror で確定する（途中まで書かれた状態を残さない）。
 * @param {string|string[]} storeNames
 * @param {(tx: IDBTransaction) => *} enqueue - 戻り値はそのまま resolve される
 */
function runWriteTx(storeNames, enqueue) {
    return trackPending(new Promise((resolve, reject) => {
        let result;
        let settled = false;
        const fail = (err) => {
            if (settled) return;
            settled = true;
            reject(err || new Error('保存が中断されました'));
        };
        const tx = db.transaction(storeNames, 'readwrite');
        tx.oncomplete = () => { settled = true; resolve(result); };
        tx.onabort = () => fail(tx.error);
        tx.onerror = (event) => fail(event.target.error);
        try {
            result = enqueue(tx);
        } catch (error) {
            try { tx.abort(); } catch (e) { /* 既に終わっている */ }
            fail(error);
        }
    }));
}

// 汎用CRUD
function addToStore(storeName, data) {
    return runWriteTx(storeName, (tx) => { tx.objectStore(storeName).add(data); return data.id; });
}

function updateInStore(storeName, data) {
    return runWriteTx(storeName, (tx) => { tx.objectStore(storeName).put(data); return data.id; });
}

function getFromStore(storeName, id) {
    return trackPending(new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.get(id);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    }));
}

function getAllFromStore(storeName) {
    return trackPending(new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    }));
}

function deleteFromStore(storeName, id) {
    return runWriteTx(storeName, (tx) => { tx.objectStore(storeName).delete(id); });
}

function getByIndex(storeName, indexName, value) {
    return trackPending(new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const index = store.index(indexName);
        const req = index.getAll(value);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    }));
}

function clearStore(storeName) {
    return runWriteTx(storeName, (tx) => { tx.objectStore(storeName).clear(); });
}

// ============================================================
// 設定の読み書き
// ============================================================
async function getSetting(key) {
    const rec = await getFromStore('app_settings', key);
    return rec ? rec.value : null;
}

async function saveSetting(key, value) {
    await updateInStore('app_settings', { id: key, value });
}

async function loadCompanyInfo() {
    return (await getSetting('company_info')) || {};
}

async function loadTaxSettings() {
    const s = (await getSetting('tax_settings')) || {};
    return {
        standardRate: s.standardRate != null ? s.standardRate : 0.1,
        reducedRate: s.reducedRate != null ? s.reducedRate : 0.08,
        roundingMethod: s.roundingMethod || 'floor',
        // 既定は税率ごとに1回の端数処理（国税庁 インボイスQ&A 問57）
        calcMethod: s.calcMethod === 'per_line' ? 'per_line' : 'per_total'
    };
}

/**
 * 帳票の計算に使う税設定。登録番号を設定していれば（適格請求書）per_line を使わない
 * @param {Object} [companyInfo] - 読み込み済みなら渡す
 */
async function loadEffectiveTaxSettings(companyInfo) {
    const ci = companyInfo || await loadCompanyInfo();
    return resolveTaxSettings(await loadTaxSettings(), ci.invoiceRegNumber);
}

async function loadNumberFormat() {
    return (await getSetting('number_format')) || {};
}

async function loadDisplaySettings() {
    // 壊れた値（インポート・旧版）でも起動できるよう、使える値だけに直す
    return normalizeDisplaySettings(await getSetting('display_settings'));
}

// CONFIGURABLE_DOC_TYPES は pado.calc.js で定義済み

const PAYMENT_METHOD_LABELS = {
    bank_transfer: '銀行振込',
    cash: '現金',
    check: '小切手',
    credit_card: 'クレジットカード',
    other: 'その他'
};

// ============================================================
// タブ切替
// ============================================================
function initTabs() {
    // メインタブ
    document.querySelectorAll('#main-tab-nav .tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.tab;
            switchTab(tab);
        });
    });

    // 帳票サブタブ
    document.querySelectorAll('#doc-sub-tab-nav .sub-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const docType = btn.dataset.docType;
            switchDocSubTab(docType);
        });
    });

    // URLパラメータ対応
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    if (tab) switchTab(tab);
}

const MAIN_TABS = ['documents', 'partners', 'items', 'settings'];

function switchTab(tabName) {
    if (!MAIN_TABS.includes(tabName)) return;
    document.querySelectorAll('#main-tab-nav .tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));

    const btn = document.querySelector(`#main-tab-nav .tab-btn[data-tab="${tabName}"]`);
    const content = document.getElementById(`tab-${tabName}`);
    if (btn) btn.classList.add('active');
    if (content) content.classList.add('active');

    // タブ切替時にデータを読み込む
    if (tabName === 'documents') loadDocList();
    if (tabName === 'partners') loadPartnerList();
    if (tabName === 'items') loadItemList();
    if (tabName === 'settings') loadSettings();
}

function switchDocSubTab(docType, displaySettings) {
    if (!DOC_TYPES.includes(docType)) return;
    currentDocType = docType;
    document.querySelectorAll('#doc-sub-tab-nav .sub-tab-btn').forEach(b => b.classList.remove('active'));
    const btn = document.querySelector(`#doc-sub-tab-nav .sub-tab-btn[data-doc-type="${docType}"]`);
    if (btn) btn.classList.add('active');
    loadDocList(displaySettings);
}

// ============================================================
// 設定タブ
// ============================================================
async function loadSettings() {
    // 自社情報
    const ci = await loadCompanyInfo();
    document.getElementById('setting-company-name').value = ci.companyName || '';
    document.getElementById('setting-invoice-reg-number').value = ci.invoiceRegNumber || '';
    document.getElementById('setting-zip-code').value = ci.zipCode || '';
    document.getElementById('setting-address').value = ci.address || '';
    document.getElementById('setting-phone').value = ci.phone || '';
    document.getElementById('setting-fax').value = ci.fax || '';
    document.getElementById('setting-bank-info').value = ci.bankInfo || '';
    document.getElementById('setting-seal-text').value = ci.sealText || '';
    document.getElementById('setting-seal-wrap').value = ci.sealWrapCount || '0';
    document.getElementById('setting-fiscal-start').value = ci.fiscalStartMonth || '4';

    // 税設定
    const ts = await loadTaxSettings();
    document.getElementById('setting-standard-rate').value = Math.round(ts.standardRate * 100);
    document.getElementById('setting-reduced-rate').value = Math.round(ts.reducedRate * 100);
    document.getElementById('setting-rounding').value = ts.roundingMethod;
    document.getElementById('setting-calc-method').value = ts.calcMethod;
    updateCalcMethodAvailability(ci.invoiceRegNumber);

    // 表示設定
    const ds = await loadDisplaySettings();
    document.getElementById('setting-default-doc-type').value = ds.defaultDocType;
    document.getElementById('setting-date-format').value = ds.dateFormat;
    document.getElementById('setting-show-seal').checked = ds.showSeal;
    document.getElementById('setting-show-bank').checked = ds.showBank;
    document.getElementById('setting-estimate-valid-days').value = ds.estimateValidDays;

    // 帳票タブ表示設定
    CONFIGURABLE_DOC_TYPES.forEach(type => {
        document.getElementById('setting-show-' + type).checked = !ds.hiddenDocTypes.includes(type);
    });

    // 帳票番号設定を生成
    renderNumberFormatSettings();

    // お知らせ設定
    const notifyEnabled = await getSetting('notification_enabled');
    document.getElementById('setting-notify-enabled').checked = notifyEnabled !== false;
}

/**
 * 登録番号を設定しているとき（適格請求書）は「明細行ごとに計算」を選べなくする
 * @param {string} regNumber
 */
function updateCalcMethodAvailability(regNumber) {
    const select = document.getElementById('setting-calc-method');
    const hint = document.getElementById('calc-method-hint');
    if (!select) return;
    const qualified = typeof regNumber === 'string' && regNumber.trim() !== '';
    const perLine = select.querySelector('option[value="per_line"]');
    if (perLine) perLine.disabled = qualified;
    if (qualified && select.value === 'per_line') select.value = 'per_total';
    if (hint) hint.style.display = qualified ? 'block' : 'none';
}

function renderNumberFormatSettings() {
    const container = document.getElementById('number-format-settings');
    container.innerHTML = '';
    const types = Object.keys(DOC_TYPE_LABELS);

    loadNumberFormat().then(nf => {
        types.forEach(type => {
            const fmt = (nf && nf[type]) || {};
            const prefix = (typeof fmt.prefix === 'string' && fmt.prefix) || DEFAULT_DOC_PREFIXES[type] || 'DOC';
            // 区切り文字「なし」は空文字（|| だと '-' に戻る）
            const sep = ['-', '_', ''].includes(fmt.separator) ? fmt.separator : '-';
            const digits = normalizeDigits(fmt.digits);

            const div = document.createElement('div');
            div.className = 'number-format-item';
            div.innerHTML = `
                <label>${escapeHtml(DOC_TYPE_LABELS[type])}</label>
                <input type="text" data-type="${type}" data-field="prefix" value="${escapeHtml(prefix)}" maxlength="6" placeholder="接頭辞">
                <select data-type="${type}" data-field="separator">
                    <option value="-" ${sep === '-' ? 'selected' : ''}>-</option>
                    <option value="_" ${sep === '_' ? 'selected' : ''}>_</option>
                    <option value="" ${sep === '' ? 'selected' : ''}>なし</option>
                </select>
                <input type="number" data-type="${type}" data-field="digits" value="${digits}" min="1" max="8" class="number-format-digits">
                <span class="number-format-preview" data-type="${type}"></span>
            `;
            container.appendChild(div);
            updateNumberPreview(type);
        });

        // プレビュー更新イベント
        container.querySelectorAll('input, select').forEach(el => {
            el.addEventListener('input', () => {
                const type = el.dataset.type;
                if (type) updateNumberPreview(type);
            });
        });
    });
}

function updateNumberPreview(type) {
    const container = document.getElementById('number-format-settings');
    const prefix = container.querySelector(`input[data-type="${type}"][data-field="prefix"]`).value;
    const sep = container.querySelector(`select[data-type="${type}"][data-field="separator"]`).value;
    const digits = normalizeDigits(parseInt(container.querySelector(`input[data-type="${type}"][data-field="digits"]`).value));
    const preview = container.querySelector(`.number-format-preview[data-type="${type}"]`);

    // 帳票番号は必ず年度を含める。例は今日の暦年で見せる
    const num = '1'.padStart(digits, '0');
    preview.textContent = `例: ${prefix}${sep}${new Date().getFullYear()}${sep}${num}`;
}

function initSettingsEvents() {
    // 自社情報保存
    const btnSaveCompany = document.getElementById('btn-save-company');
    if (btnSaveCompany) btnSaveCompany.addEventListener('click', async () => {
        const regNum = document.getElementById('setting-invoice-reg-number').value.trim();
        if (regNum) {
            const v = validateInvoiceRegNumber(regNum);
            if (!v.valid) {
                showToast(v.errors.join('\n'), 'error');
                return;
            }
        }
        const fiscalStartMonth = parseInt(document.getElementById('setting-fiscal-start').value);
        await saveSetting('company_info', {
            companyName: document.getElementById('setting-company-name').value.trim(),
            invoiceRegNumber: regNum,
            zipCode: document.getElementById('setting-zip-code').value.trim(),
            address: document.getElementById('setting-address').value.trim(),
            phone: document.getElementById('setting-phone').value.trim(),
            fax: document.getElementById('setting-fax').value.trim(),
            bankInfo: document.getElementById('setting-bank-info').value.trim(),
            sealText: document.getElementById('setting-seal-text').value.trim(),
            sealWrapCount: parseInt(document.getElementById('setting-seal-wrap').value) || 0,
            fiscalStartMonth: (fiscalStartMonth >= 1 && fiscalStartMonth <= 12) ? fiscalStartMonth : 4
        });
        updateCalcMethodAvailability(regNum);
        showToast('自社情報を保存しました', 'success');
    });

    // 税設定保存
    const btnSaveTax = document.getElementById('btn-save-tax');
    if (btnSaveTax) btnSaveTax.addEventListener('click', async () => {
        const standard = parseInt(document.getElementById('setting-standard-rate').value);
        const reduced = parseInt(document.getElementById('setting-reduced-rate').value);
        if (![standard, reduced].every(r => Number.isInteger(r) && r >= 0 && r <= 100)) {
            showToast('税率は0〜100の整数で入力してください', 'error');
            return;
        }
        const calcMethod = document.getElementById('setting-calc-method').value;
        const ci = await loadCompanyInfo();
        if (calcMethod === 'per_line' && ci.invoiceRegNumber) {
            showToast('登録番号を設定しているときは「合計に対して計算」（税率ごとに1回の端数処理）だけを使えます', 'error');
            return;
        }
        await saveSetting('tax_settings', {
            standardRate: standard / 100,
            reducedRate: reduced / 100,
            roundingMethod: document.getElementById('setting-rounding').value,
            calcMethod
        });
        showToast('税設定を保存しました', 'success');
    });

    // 帳票番号設定保存
    const btnSaveNumberFormat = document.getElementById('btn-save-number-format');
    if (btnSaveNumberFormat) btnSaveNumberFormat.addEventListener('click', async () => {
        const container = document.getElementById('number-format-settings');
        const nf = {};
        Object.keys(DOC_TYPE_LABELS).forEach(type => {
            nf[type] = {
                prefix: container.querySelector(`input[data-type="${type}"][data-field="prefix"]`).value.trim(),
                separator: container.querySelector(`select[data-type="${type}"][data-field="separator"]`).value,
                digits: normalizeDigits(parseInt(container.querySelector(`input[data-type="${type}"][data-field="digits"]`).value))
            };
        });
        await saveSetting('number_format', nf);
        showToast('帳票番号設定を保存しました', 'success');
    });

    // 表示設定保存
    const btnSaveDisplay = document.getElementById('btn-save-display');
    if (btnSaveDisplay) btnSaveDisplay.addEventListener('click', async () => {
        const hiddenDocTypes = CONFIGURABLE_DOC_TYPES.filter(type =>
            !document.getElementById('setting-show-' + type).checked
        );
        await saveSetting('display_settings', {
            defaultDocType: document.getElementById('setting-default-doc-type').value,
            dateFormat: document.getElementById('setting-date-format').value,
            showSeal: document.getElementById('setting-show-seal').checked,
            showBank: document.getElementById('setting-show-bank').checked,
            estimateValidDays: Math.min(365, Math.max(1, parseInt(document.getElementById('setting-estimate-valid-days').value) || 30)),
            hiddenDocTypes: hiddenDocTypes
        });
        applyDocTabVisibility(hiddenDocTypes);
        showToast('表示設定を保存しました', 'success');
    });

    // データ管理
    const btnExport = document.getElementById('btn-export');
    if (btnExport) btnExport.addEventListener('click', exportData);
    const importFile = document.getElementById('import-file');
    if (importFile) importFile.addEventListener('change', importData);
    const btnDeleteAll = document.getElementById('btn-delete-all');
    if (btnDeleteAll) btnDeleteAll.addEventListener('click', deleteAllData);
    const importSampleBtn = document.getElementById('import-sample-btn');
    if (importSampleBtn) importSampleBtn.addEventListener('click', importSampleData);
    window.addEventListener('online', updateSampleImportAvailability);
    window.addEventListener('offline', updateSampleImportAvailability);
    updateSampleImportAvailability();

    // お知らせ
    const btnOpenNotification = document.getElementById('btn-open-notification');
    if (btnOpenNotification) btnOpenNotification.addEventListener('click', openNotificationPage);
    const settingNotifyEnabled = document.getElementById('setting-notify-enabled');
    if (settingNotifyEnabled) settingNotifyEnabled.addEventListener('change', (e) => {
        saveSetting('notification_enabled', e.target.checked);
    });
}

// ============================================================
// 取引先 CRUD
// ============================================================
async function loadPartnerList() {
    const partners = await getAllFromStore('partners');
    const search = document.getElementById('partner-search').value.toLowerCase();
    const typeFilter = document.getElementById('partner-type-filter').value;

    let filtered = partners;
    if (search) {
        filtered = filtered.filter(p =>
            (p.name || '').toLowerCase().includes(search) ||
            (p.nameKana || '').toLowerCase().includes(search) ||
            (p.partnerCode || '').toLowerCase().includes(search)
        );
    }
    if (typeFilter) {
        filtered = filtered.filter(p => p.partnerType === typeFilter || p.partnerType === 'both');
    }

    filtered.sort((a, b) => (a.partnerCode || '').localeCompare(b.partnerCode || ''));

    const list = document.getElementById('partner-list');
    const empty = document.getElementById('partner-empty');

    if (filtered.length === 0) {
        list.innerHTML = '';
        empty.style.display = 'block';
        return;
    }
    empty.style.display = 'none';

    list.innerHTML = filtered.map(p => {
        const typeClass = p.partnerType === 'customer' ? 'type-customer' :
                          p.partnerType === 'supplier' ? 'type-supplier' : 'type-both';
        const typeLabel = p.partnerType === 'customer' ? '得意先' :
                          p.partnerType === 'supplier' ? '仕入先' : '得意先＆仕入先';
        return `
            <div class="partner-card" data-id="${escapeHtml(p.id)}">
                <div class="partner-card-header">
                    <div>
                        <div class="partner-card-name">${escapeHtml(p.name)}</div>
                        <div class="partner-card-code">${escapeHtml(p.partnerCode || '')}</div>
                    </div>
                    <span class="partner-card-type ${typeClass}">${typeLabel}</span>
                </div>
                <div class="partner-card-details">
                    ${p.address1 ? escapeHtml(p.address1) + '<br>' : ''}
                    ${p.phone ? 'TEL: ' + escapeHtml(p.phone) : ''}
                    ${p.contactPerson ? ' / 担当: ' + escapeHtml(p.contactPerson) : ''}
                </div>
                <div class="partner-card-actions">
                    <button class="btn btn-sm btn-secondary" data-action="partner-detail" data-id="${escapeHtml(p.id)}">詳細</button>
                    <button class="btn btn-sm btn-outline-primary" data-action="partner-edit" data-id="${escapeHtml(p.id)}">編集</button>
                    <button class="btn btn-sm btn-danger" data-action="partner-delete" data-id="${escapeHtml(p.id)}">削除</button>
                </div>
            </div>`;
    }).join('');
}

function openPartnerForm(partner) {
    const overlay = document.getElementById('partner-form-overlay');
    const title = document.getElementById('partner-form-title');

    if (partner) {
        title.textContent = '取引先編集';
        document.getElementById('partner-edit-id').value = partner.id;
        document.getElementById('partner-code').value = partner.partnerCode || '';
        document.getElementById('partner-type').value = partner.partnerType || 'customer';
        document.getElementById('partner-name').value = partner.name || '';
        document.getElementById('partner-name-kana').value = partner.nameKana || '';
        document.getElementById('partner-honorific').value = partner.honorific || '御中';
        document.getElementById('partner-zip').value = partner.zipCode || '';
        document.getElementById('partner-address1').value = partner.address1 || '';
        document.getElementById('partner-address2').value = partner.address2 || '';
        document.getElementById('partner-phone').value = partner.phone || '';
        document.getElementById('partner-fax').value = partner.fax || '';
        document.getElementById('partner-email').value = partner.email || '';
        document.getElementById('partner-contact').value = partner.contactPerson || '';
        document.getElementById('partner-reg-number').value = partner.invoiceRegNumber || '';
        document.getElementById('partner-payment-terms').value = partner.paymentTerms || '';
        document.getElementById('partner-notes').value = partner.notes || '';
    } else {
        title.textContent = '取引先登録';
        document.getElementById('partner-edit-id').value = '';
        document.getElementById('partner-code').value = '(自動採番)';
        document.getElementById('partner-type').value = 'customer';
        document.getElementById('partner-name').value = '';
        document.getElementById('partner-name-kana').value = '';
        document.getElementById('partner-honorific').value = '御中';
        document.getElementById('partner-zip').value = '';
        document.getElementById('partner-address1').value = '';
        document.getElementById('partner-address2').value = '';
        document.getElementById('partner-phone').value = '';
        document.getElementById('partner-fax').value = '';
        document.getElementById('partner-email').value = '';
        document.getElementById('partner-contact').value = '';
        document.getElementById('partner-reg-number').value = '';
        document.getElementById('partner-payment-terms').value = '';
        document.getElementById('partner-notes').value = '';
    }
    overlay.style.display = 'flex';
}

async function savePartner() {
    if (_savingPartner) return;
    _savingPartner = true;
    const btn = document.getElementById('btn-save-partner');
    if (btn) btn.disabled = true;
    try {
        await savePartnerInner();
    } catch (e) {
        console.error('savePartner error:', e);
        showToast('取引先の保存中にエラーが発生しました: ' + e.message, 'error');
    } finally {
        _savingPartner = false;
        if (btn) btn.disabled = false;
    }
}

async function savePartnerInner() {
    const editId = document.getElementById('partner-edit-id').value;
    const data = {
        name: document.getElementById('partner-name').value.trim(),
        nameKana: document.getElementById('partner-name-kana').value.trim(),
        partnerType: document.getElementById('partner-type').value,
        honorific: document.getElementById('partner-honorific').value,
        zipCode: document.getElementById('partner-zip').value.trim(),
        address1: document.getElementById('partner-address1').value.trim(),
        address2: document.getElementById('partner-address2').value.trim(),
        phone: document.getElementById('partner-phone').value.trim(),
        fax: document.getElementById('partner-fax').value.trim(),
        email: document.getElementById('partner-email').value.trim(),
        contactPerson: document.getElementById('partner-contact').value.trim(),
        invoiceRegNumber: document.getElementById('partner-reg-number').value.trim(),
        paymentTerms: document.getElementById('partner-payment-terms').value.trim(),
        notes: document.getElementById('partner-notes').value.trim()
    };

    // バリデーション
    const v = validatePartner(data);
    if (!v.valid) {
        showToast(v.errors.join('\n'), 'error');
        return;
    }

    const now = new Date().toISOString();
    if (editId) {
        data.id = editId;
        data.partnerCode = document.getElementById('partner-code').value;
        data.updatedAt = now;
        const existing = await getFromStore('partners', editId);
        if (!existing) {
            showToast('この取引先は削除されています', 'error');
            return;
        }
        data.createdAt = existing.createdAt;
        await updateInStore('partners', data);
    } else {
        const allPartners = await getAllFromStore('partners');
        const existingCodes = allPartners.map(p => p.partnerCode);
        data.id = generateId();
        data.partnerCode = generatePartnerCode(existingCodes);
        data.createdAt = now;
        data.updatedAt = now;
        await addToStore('partners', data);
    }

    document.getElementById('partner-form-overlay').style.display = 'none';
    loadPartnerList();
}

async function editPartner(id) {
    const partner = await getFromStore('partners', id);
    if (partner) openPartnerForm(partner);
}

async function deletePartner(id) {
    const partner = await getFromStore('partners', id);
    if (!partner) return;
    // 使用中チェック
    const docs = await getByIndex('documents', 'partnerId', id);
    if (docs.length > 0) {
        showToast(`この取引先は${docs.length}件の帳票で使用されているため削除できません。`, 'error');
        return;
    }
    showConfirm(`取引先「${partner.name}」を削除しますか？`, async () => {
        try {
            // 確認の間に帳票が付いていないかを、削除と同じトランザクションで確かめる
            let inUse = false;
            await runWriteTx(['partners', 'documents'], (tx) => {
                const req = tx.objectStore('documents').index('partnerId').count(id);
                req.onsuccess = () => {
                    if (req.result > 0) { inUse = true; tx.abort(); return; }
                    tx.objectStore('partners').delete(id);
                };
            }).catch((e) => { if (!inUse) throw e; });
            if (inUse) showToast('この取引先は帳票で使用されているため削除できません。', 'error');
        } catch (e) {
            showToast('削除中にエラーが発生しました: ' + e.message, 'error');
        }
        loadPartnerList();
    });
}

// ============================================================
// 取引先詳細表示
// ============================================================
let detailPartnerId = null;

async function showPartnerDetail(id) {
    const p = await getFromStore('partners', id);
    if (!p) return;

    detailPartnerId = id;
    const typeLabel = p.partnerType === 'customer' ? '得意先' :
                      p.partnerType === 'supplier' ? '仕入先' : '得意先＆仕入先';

    let html = '<div class="doc-detail-section"><h3>基本情報</h3>';
    if (p.partnerCode) html += `<div class="detail-row"><span class="detail-label">取引先コード</span><span class="detail-value">${escapeHtml(p.partnerCode)}</span></div>`;
    html += `<div class="detail-row"><span class="detail-label">取引先名</span><span class="detail-value">${escapeHtml(p.name || '')}</span></div>`;
    if (p.nameKana) html += `<div class="detail-row"><span class="detail-label">ふりがな</span><span class="detail-value">${escapeHtml(p.nameKana)}</span></div>`;
    html += `<div class="detail-row"><span class="detail-label">種別</span><span class="detail-value">${typeLabel}</span></div>`;
    if (p.honorific) html += `<div class="detail-row"><span class="detail-label">敬称</span><span class="detail-value">${escapeHtml(p.honorific)}</span></div>`;
    html += '</div>';

    // 連絡先セクション
    let contactHtml = '';
    if (p.zipCode) contactHtml += `<div class="detail-row"><span class="detail-label">郵便番号</span><span class="detail-value">${escapeHtml(p.zipCode)}</span></div>`;
    if (p.address1) contactHtml += `<div class="detail-row"><span class="detail-label">住所1</span><span class="detail-value">${escapeHtml(p.address1)}</span></div>`;
    if (p.address2) contactHtml += `<div class="detail-row"><span class="detail-label">住所2</span><span class="detail-value">${escapeHtml(p.address2)}</span></div>`;
    if (p.phone) contactHtml += `<div class="detail-row"><span class="detail-label">電話番号</span><span class="detail-value">${escapeHtml(p.phone)}</span></div>`;
    if (p.fax) contactHtml += `<div class="detail-row"><span class="detail-label">FAX</span><span class="detail-value">${escapeHtml(p.fax)}</span></div>`;
    if (p.email) contactHtml += `<div class="detail-row"><span class="detail-label">メール</span><span class="detail-value">${escapeHtml(p.email)}</span></div>`;
    if (p.contactPerson) contactHtml += `<div class="detail-row"><span class="detail-label">担当者名</span><span class="detail-value">${escapeHtml(p.contactPerson)}</span></div>`;
    if (contactHtml) html += `<div class="doc-detail-section"><h3>連絡先</h3>${contactHtml}</div>`;

    // その他セクション
    let otherHtml = '';
    if (p.invoiceRegNumber) otherHtml += `<div class="detail-row"><span class="detail-label">適格請求書番号</span><span class="detail-value">${escapeHtml(p.invoiceRegNumber)}</span></div>`;
    if (p.paymentTerms) otherHtml += `<div class="detail-row"><span class="detail-label">支払条件</span><span class="detail-value">${escapeHtml(p.paymentTerms)}</span></div>`;
    if (p.notes) otherHtml += `<div class="detail-row"><span class="detail-label">備考</span><span class="detail-value pre-wrap">${escapeHtml(p.notes)}</span></div>`;
    if (otherHtml) html += `<div class="doc-detail-section"><h3>その他</h3>${otherHtml}</div>`;

    document.getElementById('partner-detail-title').textContent = '取引先詳細';
    document.getElementById('partner-detail-body').innerHTML = html;
    document.getElementById('partner-detail-overlay').style.display = '';
}

function initPartnerDetailEvents() {
    const btnClose = document.getElementById('btn-close-partner-detail');
    if (btnClose) btnClose.addEventListener('click', () => {
        document.getElementById('partner-detail-overlay').style.display = 'none';
    });
    const btnDetailClose = document.getElementById('btn-partner-detail-close');
    if (btnDetailClose) btnDetailClose.addEventListener('click', () => {
        document.getElementById('partner-detail-overlay').style.display = 'none';
    });
    const btnEdit = document.getElementById('btn-partner-detail-edit');
    if (btnEdit) btnEdit.addEventListener('click', async () => {
        document.getElementById('partner-detail-overlay').style.display = 'none';
        if (detailPartnerId) {
            await editPartner(detailPartnerId);
        }
    });
}

function initPartnerEvents() {
    const btnNew = document.getElementById('btn-new-partner');
    if (btnNew) btnNew.addEventListener('click', () => openPartnerForm(null));
    const btnSave = document.getElementById('btn-save-partner');
    if (btnSave) btnSave.addEventListener('click', savePartner);
    const btnCancel = document.getElementById('btn-cancel-partner');
    if (btnCancel) btnCancel.addEventListener('click', () => {
        document.getElementById('partner-form-overlay').style.display = 'none';
    });
    const btnCloseForm = document.getElementById('btn-close-partner-form');
    if (btnCloseForm) btnCloseForm.addEventListener('click', () => {
        document.getElementById('partner-form-overlay').style.display = 'none';
    });
    const searchInput = document.getElementById('partner-search');
    if (searchInput) searchInput.addEventListener('input', loadPartnerList);
    const typeFilter = document.getElementById('partner-type-filter');
    if (typeFilter) typeFilter.addEventListener('change', loadPartnerList);
}

// ============================================================
// 品目 CRUD
// ============================================================
async function loadItemList() {
    const items = await getAllFromStore('items');
    const search = document.getElementById('item-search').value.toLowerCase();

    let filtered = items;
    if (search) {
        filtered = filtered.filter(item =>
            (item.name || '').toLowerCase().includes(search) ||
            (item.itemCode || '').toLowerCase().includes(search)
        );
    }

    filtered.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || (a.itemCode || '').localeCompare(b.itemCode || ''));

    const tbody = document.getElementById('item-table-body');
    const empty = document.getElementById('item-empty');
    const tableContainer = document.getElementById('item-list');

    if (filtered.length === 0) {
        tableContainer.style.display = 'none';
        empty.style.display = 'block';
        return;
    }
    empty.style.display = 'none';
    tableContainer.style.display = 'block';

    const taxLabels = { standard: '標準(10%)', reduced: '軽減(8%)', exempt: '非課税' };
    const taxClasses = { standard: 'tax-standard', reduced: 'tax-reduced', exempt: 'tax-exempt' };

    tbody.innerHTML = filtered.map(item => `
        <tr>
            <td class="item-code-cell">${escapeHtml(item.itemCode || '')}</td>
            <td>${escapeHtml(item.name)}</td>
            <td class="item-price-cell">${typeof item.defaultUnitPrice === 'number' ? formatYen(item.defaultUnitPrice) : '-'}</td>
            <td>${escapeHtml(item.unit || '')}</td>
            <td><span class="tax-badge ${taxClasses[item.taxRateType] || 'tax-standard'}">${taxLabels[item.taxRateType] || '標準'}</span></td>
            <td>
                <div class="item-row-actions">
                    <button class="btn btn-sm btn-secondary" data-action="item-detail" data-id="${escapeHtml(item.id)}">詳細</button>
                    <button class="btn btn-sm btn-outline-primary" data-action="item-edit" data-id="${escapeHtml(item.id)}">編集</button>
                    <button class="btn btn-sm btn-danger" data-action="item-delete" data-id="${escapeHtml(item.id)}">削除</button>
                </div>
            </td>
        </tr>
    `).join('');
}

function openItemForm(item) {
    const overlay = document.getElementById('item-form-overlay');
    const title = document.getElementById('item-form-title');

    if (item) {
        title.textContent = '品目編集';
        document.getElementById('item-edit-id').value = item.id;
        document.getElementById('item-code').value = item.itemCode || '';
        document.getElementById('item-name').value = item.name || '';
        document.getElementById('item-description').value = item.description || '';
        document.getElementById('item-unit-price').value = typeof item.defaultUnitPrice === 'number' ? item.defaultUnitPrice : '';
        document.getElementById('item-unit').value = item.unit || '式';
        document.getElementById('item-tax-rate').value = item.taxRateType || 'standard';
        document.getElementById('item-sort-order').value = item.sortOrder || 0;
    } else {
        title.textContent = '品目登録';
        document.getElementById('item-edit-id').value = '';
        document.getElementById('item-code').value = '(自動採番)';
        document.getElementById('item-name').value = '';
        document.getElementById('item-description').value = '';
        document.getElementById('item-unit-price').value = '';
        document.getElementById('item-unit').value = '式';
        document.getElementById('item-tax-rate').value = 'standard';
        document.getElementById('item-sort-order').value = 0;
    }
    overlay.style.display = 'flex';
}

async function saveItem() {
    if (_savingItem) return;
    _savingItem = true;
    const btn = document.getElementById('btn-save-item');
    if (btn) btn.disabled = true;
    try {
        await saveItemInner();
    } catch (e) {
        console.error('saveItem error:', e);
        showToast('品目の保存中にエラーが発生しました: ' + e.message, 'error');
    } finally {
        _savingItem = false;
        if (btn) btn.disabled = false;
    }
}

async function saveItemInner() {
    const editId = document.getElementById('item-edit-id').value;
    const name = document.getElementById('item-name').value.trim();
    const priceText = document.getElementById('item-unit-price').value.trim();

    const data = {
        name,
        description: document.getElementById('item-description').value.trim(),
        // 空欄は0。それ以外は数として読み、負・小数・数でない値は validateItem で止める
        defaultUnitPrice: priceText === '' ? 0 : Number(priceText),
        unit: document.getElementById('item-unit').value,
        taxRateType: document.getElementById('item-tax-rate').value,
        sortOrder: parseInt(document.getElementById('item-sort-order').value) || 0
    };

    const v = validateItem(data);
    if (!v.valid) {
        showToast(v.errors.join('\n'), 'error');
        return;
    }

    const now = new Date().toISOString();
    if (editId) {
        data.id = editId;
        data.itemCode = document.getElementById('item-code').value;
        data.updatedAt = now;
        const existing = await getFromStore('items', editId);
        if (!existing) {
            showToast('この品目は削除されています', 'error');
            return;
        }
        data.createdAt = existing.createdAt;
        await updateInStore('items', data);
    } else {
        const allItems = await getAllFromStore('items');
        const existingCodes = allItems.map(i => i.itemCode);
        data.id = generateId();
        data.itemCode = generateItemCode(existingCodes);
        data.createdAt = now;
        data.updatedAt = now;
        await addToStore('items', data);
    }

    document.getElementById('item-form-overlay').style.display = 'none';
    loadItemList();
}

async function editItem(id) {
    const item = await getFromStore('items', id);
    if (item) openItemForm(item);
}

async function deleteItem(id) {
    const item = await getFromStore('items', id);
    if (!item) return;
    showConfirm(`品目「${item.name}」を削除しますか？`, async () => {
        await deleteFromStore('items', id);
        loadItemList();
    });
}

// ============================================================
// 品目詳細表示
// ============================================================
let detailItemId = null;

async function showItemDetail(id) {
    const item = await getFromStore('items', id);
    if (!item) return;

    detailItemId = id;
    const taxLabels = { standard: '標準税率（10%）', reduced: '軽減税率（8%）', exempt: '非課税' };

    let html = '<div class="doc-detail-section"><h3>基本情報</h3>';
    if (item.itemCode) html += `<div class="detail-row"><span class="detail-label">品目コード</span><span class="detail-value">${escapeHtml(item.itemCode)}</span></div>`;
    html += `<div class="detail-row"><span class="detail-label">品目名</span><span class="detail-value">${escapeHtml(item.name || '')}</span></div>`;
    if (item.description) html += `<div class="detail-row"><span class="detail-label">説明</span><span class="detail-value">${escapeHtml(item.description)}</span></div>`;
    html += '</div>';

    // 単価・税区分セクション
    let priceHtml = '';
    if (typeof item.defaultUnitPrice === 'number') priceHtml += `<div class="detail-row"><span class="detail-label">単価</span><span class="detail-value">${formatYen(item.defaultUnitPrice)}</span></div>`;
    if (item.unit) priceHtml += `<div class="detail-row"><span class="detail-label">単位</span><span class="detail-value">${escapeHtml(item.unit)}</span></div>`;
    priceHtml += `<div class="detail-row"><span class="detail-label">税区分</span><span class="detail-value">${taxLabels[item.taxRateType] || '標準税率（10%）'}</span></div>`;
    if (priceHtml) html += `<div class="doc-detail-section"><h3>単価・税区分</h3>${priceHtml}</div>`;

    // 表示順
    if (item.sortOrder != null && item.sortOrder !== 0) {
        html += `<div class="doc-detail-section"><h3>表示順</h3>
            <div class="detail-row"><span class="detail-label">表示順</span><span class="detail-value">${escapeHtml(numText(item.sortOrder, ''))}</span></div>
        </div>`;
    }

    document.getElementById('item-detail-title').textContent = '品目詳細';
    document.getElementById('item-detail-body').innerHTML = html;
    document.getElementById('item-detail-overlay').style.display = '';
}

function initItemDetailEvents() {
    const btnClose = document.getElementById('btn-close-item-detail');
    if (btnClose) btnClose.addEventListener('click', () => {
        document.getElementById('item-detail-overlay').style.display = 'none';
    });
    const btnDetailClose = document.getElementById('btn-item-detail-close');
    if (btnDetailClose) btnDetailClose.addEventListener('click', () => {
        document.getElementById('item-detail-overlay').style.display = 'none';
    });
    const btnEdit = document.getElementById('btn-item-detail-edit');
    if (btnEdit) btnEdit.addEventListener('click', async () => {
        document.getElementById('item-detail-overlay').style.display = 'none';
        if (detailItemId) {
            await editItem(detailItemId);
        }
    });
}

function initItemEvents() {
    const btnNew = document.getElementById('btn-new-item');
    if (btnNew) btnNew.addEventListener('click', () => openItemForm(null));
    const btnSave = document.getElementById('btn-save-item');
    if (btnSave) btnSave.addEventListener('click', saveItem);
    const btnCancel = document.getElementById('btn-cancel-item');
    if (btnCancel) btnCancel.addEventListener('click', () => {
        document.getElementById('item-form-overlay').style.display = 'none';
    });
    const btnCloseForm = document.getElementById('btn-close-item-form');
    if (btnCloseForm) btnCloseForm.addEventListener('click', () => {
        document.getElementById('item-form-overlay').style.display = 'none';
    });
    const searchInput = document.getElementById('item-search');
    if (searchInput) searchInput.addEventListener('input', loadItemList);
}

// ============================================================
// 帳票一覧
// ============================================================
// 一覧の描画の世代。種別やタブを素早く切り替えると前の描画が後から終わることがあり、
// 古い結果で一覧を上書きしないよう、最後に始めた描画だけを画面へ書く
let docListGeneration = 0;

async function loadDocList(displaySettings) {
    const generation = ++docListGeneration;
    const docType = currentDocType;
    const allDocs = await getByIndex('documents', 'docType', docType);
    if (generation !== docListGeneration) return;
    const search = document.getElementById('doc-search').value.toLowerCase();
    const statusFilter = document.getElementById('doc-status-filter').value;

    let filtered = allDocs;
    if (search) {
        filtered = filtered.filter(d =>
            (d.docNumber || '').toLowerCase().includes(search) ||
            (d.partnerSnapshot && d.partnerSnapshot.name || '').toLowerCase().includes(search)
        );
    }
    if (statusFilter) {
        filtered = filtered.filter(d => d.status === statusFilter);
    }

    // 発行日の新しい順。同じ日なら帳票番号の新しい順、その次に作成日時（並びを決まったものにする）
    filtered.sort((a, b) =>
        (b.issueDate || '').localeCompare(a.issueDate || '') ||
        (b.docNumber || '').localeCompare(a.docNumber || '', 'ja', { numeric: true }) ||
        (b.createdAt || '').localeCompare(a.createdAt || ''));

    const list = document.getElementById('doc-list');
    const empty = document.getElementById('doc-empty');

    if (filtered.length === 0) {
        list.innerHTML = '';
        list.dataset.docType = docType;
        empty.style.display = 'block';
        return;
    }
    empty.style.display = 'none';

    if (!displaySettings) displaySettings = await loadDisplaySettings();
    if (generation !== docListGeneration) return;

    list.innerHTML = filtered.map(d => {
        const statusClass = statusClassOf(d.status);
        const statusLabel = STATUS_LABELS[d.status] || '下書き';
        const partnerName = (d.partnerSnapshot && d.partnerSnapshot.name) || '(取引先未設定)';
        const total = d.taxSummary ? d.taxSummary.total : 0;
        const dateStr = displaySettings.dateFormat === 'japanese' ?
            formatDateJapanese(d.issueDate) : (d.issueDate || '');

        // 変換可能先
        const convTargets = CONVERSION_RULES[d.docType] || [];
        const id = escapeHtml(d.id);

        return `
            <div class="doc-card" data-id="${id}">
                <div class="doc-card-main">
                    <div class="doc-card-number">${escapeHtml(d.docNumber || '(未採番)')}</div>
                    <div class="doc-card-partner">${escapeHtml(partnerName)}</div>
                    <div class="doc-card-meta">
                        <span>${escapeHtml(dateStr)}</span>
                        <span class="status-badge ${statusClass}">${statusLabel}</span>
                    </div>
                </div>
                <div class="doc-card-right">
                    <div class="doc-card-amount">${formatYen(total)}</div>
                    <div class="doc-card-actions">
                        <button class="btn btn-sm btn-secondary" data-action="doc-detail" data-id="${id}" title="詳細">詳細</button>
                        <button class="btn btn-sm btn-outline-primary" data-action="doc-edit" data-id="${id}" title="編集">編集</button>
                        <button class="btn btn-sm btn-secondary" data-action="doc-duplicate" data-id="${id}" title="複製">複製</button>
                        ${convTargets.length > 0 ? `<button class="btn btn-sm btn-secondary" data-action="doc-convert" data-id="${id}" title="変換">変換</button>` : ''}
                        <button class="btn btn-sm btn-outline-primary" data-action="doc-print" data-id="${id}" title="印刷">印刷</button>
                        <button class="btn btn-sm btn-danger" data-action="doc-delete" data-id="${id}" title="削除">削除</button>
                    </div>
                </div>
            </div>`;
    }).join('');
    list.dataset.docType = docType;   // 描き終えた種別（テストが待つ目印にも使う）
}

function initDocListEvents() {
    const btnNew = document.getElementById('btn-new-doc');
    if (btnNew) btnNew.addEventListener('click', () => openDocEditor(null));
    const searchInput = document.getElementById('doc-search');
    if (searchInput) searchInput.addEventListener('input', loadDocList);
    const statusFilter = document.getElementById('doc-status-filter');
    if (statusFilter) statusFilter.addEventListener('change', loadDocList);
}

// ============================================================
// 帳票エディタ
// ============================================================
/**
 * 帳票エディタを開く
 * @param {Object|null} doc - 既存の帳票（id あり）、複製・変換の下書き（id なし）、新規なら null
 */
async function openDocEditor(doc) {
    editingDocId = (doc && doc.id) ? doc.id : null;
    editorDocType = doc ? doc.docType : currentDocType;
    // 変換で作る下書きは、保存時に変換元を引き継ぐ（新規保存のときだけ使う）
    editorSource = (doc && !doc.id && doc.sourceDocId)
        ? { sourceDocId: doc.sourceDocId, sourceDocType: doc.sourceDocType, sourceDocNumber: doc.sourceDocNumber || '' }
        : null;
    const overlay = document.getElementById('doc-editor-overlay');
    const title = document.getElementById('doc-editor-title');

    title.textContent = editingDocId ? `${DOC_TYPE_LABELS[editorDocType] || '帳票'}編集` : `${DOC_TYPE_LABELS[editorDocType]}新規作成`;

    // 取引先プルダウン読込
    await populatePartnerSelect();

    if (doc) {
        document.getElementById('doc-number').value = editingDocId ? (doc.docNumber || '(未採番)') : '(自動採番)';
        document.getElementById('doc-issue-date').value = doc.issueDate || '';
        setStatusSelect(doc.status);
        document.getElementById('doc-partner').value = doc.partnerId || '';
        document.getElementById('doc-notes').value = doc.notes || '';
        document.getElementById('doc-internal-memo').value = doc.internalMemo || '';

        // 種別固有フィールド
        showTypeSpecificFields(doc.docType);
        document.getElementById('doc-valid-until').value = doc.validUntil || '';
        document.getElementById('doc-due-date').value = doc.dueDate || '';
        document.getElementById('doc-delivery-date').value = doc.deliveryDate || '';
        document.getElementById('doc-receipt-of').value = doc.receiptOf || '';
        document.getElementById('doc-payment-method').value = doc.paymentMethod || '';

        // 明細行
        renderLineItems(doc.lineItems || []);

        // 変換元リンク
        renderSourceLink(doc);

        // 税サマリー（保存済みの金額をそのまま表示する。入力を変えたときだけ計算し直す）
        if (doc.taxSummary) {
            renderTaxSummary(doc.taxSummary, doc.docType, doc.paymentMethod);
        }
    } else {
        // 今日はローカルの日付（toISOString は UTC なので日本の0〜9時に前日になる）
        const today = formatLocalDate();
        document.getElementById('doc-number').value = '(自動採番)';
        document.getElementById('doc-issue-date').value = today;
        setStatusSelect('draft');
        document.getElementById('doc-partner').value = '';
        document.getElementById('doc-notes').value = '';
        document.getElementById('doc-internal-memo').value = '';

        showTypeSpecificFields(currentDocType);

        // 見積有効期限のデフォルト
        if (currentDocType === 'estimate') {
            const ds = await loadDisplaySettings();
            document.getElementById('doc-valid-until').value = addDays(today, ds.estimateValidDays);
        } else {
            document.getElementById('doc-valid-until').value = '';
        }
        document.getElementById('doc-due-date').value = '';
        document.getElementById('doc-delivery-date').value = '';
        document.getElementById('doc-receipt-of').value = '';
        document.getElementById('doc-payment-method').value = '';

        renderLineItems([]);
        document.getElementById('doc-source-link').style.display = 'none';
        renderTaxSummary({ subtotal: 0, taxDetails: [], totalTax: 0, total: 0 }, currentDocType);
    }

    // 発行者情報プレビュー
    await updateSellerPreview();

    overlay.style.display = 'flex';
}

/**
 * ステータスの選択肢を選ぶ。旧版の paid / cancelled は画面の選択肢に無いので、その帳票の間だけ足す
 * （足さないと選択が空になり、保存でステータスが消える）
 */
function setStatusSelect(status) {
    const select = document.getElementById('doc-status');
    select.querySelectorAll('option[data-legacy]').forEach(o => o.remove());
    const value = VALID_DOC_STATUSES.includes(status) ? status : 'draft';
    if (!select.querySelector(`option[value="${value}"]`)) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = STATUS_LABELS[value];
        option.dataset.legacy = 'true';
        select.appendChild(option);
    }
    select.value = value;
}

/** 変換元の表示。保存済みの帳票は変換元へのリンク、変換中の下書きは「から作成されます」 */
function renderSourceLink(doc) {
    const sourceLink = document.getElementById('doc-source-link');
    sourceLink.textContent = '';
    if (!doc || !doc.sourceDocId) {
        sourceLink.style.display = 'none';
        return;
    }
    const typeLabel = DOC_TYPE_LABELS[doc.docType] || '帳票';
    const sourceLabel = DOC_TYPE_LABELS[doc.sourceDocType] || '帳票';
    sourceLink.appendChild(document.createTextNode(`この${typeLabel}は${sourceLabel} `));
    if (doc.id) {
        const a = document.createElement('a');
        a.href = '#';
        a.dataset.action = 'open-source-doc';
        a.dataset.id = doc.sourceDocId;
        a.textContent = doc.sourceDocNumber || '';
        sourceLink.appendChild(a);
        sourceLink.appendChild(document.createTextNode(' から作成されました'));
    } else {
        const strong = document.createElement('strong');
        strong.textContent = doc.sourceDocNumber || '';
        sourceLink.appendChild(strong);
        sourceLink.appendChild(document.createTextNode(' から作成されます'));
    }
    sourceLink.style.display = 'block';
}

function showTypeSpecificFields(docType) {
    const fields = {
        'field-valid-until': ['estimate'],
        'field-due-date': ['invoice'],
        'field-delivery-date': ['delivery_note'],
        'field-receipt-of': ['receipt'],
        'field-payment-method': ['invoice', 'receipt']
    };
    Object.keys(fields).forEach(fieldId => {
        const el = document.getElementById(fieldId);
        el.style.display = fields[fieldId].includes(docType) ? 'block' : 'none';
    });

    // 種別固有フィールドカードの表示制御
    const card = document.getElementById('doc-type-specific-fields');
    const hasFields = Object.keys(fields).some(fieldId => fields[fieldId].includes(docType));
    card.style.display = hasFields ? 'block' : 'none';
}

async function populatePartnerSelect() {
    const select = document.getElementById('doc-partner');
    const partners = await getAllFromStore('partners');
    partners.sort((a, b) => (a.partnerCode || '').localeCompare(b.partnerCode || ''));

    select.innerHTML = '<option value="">取引先を選択...</option>';
    partners.forEach(p => {
        const option = document.createElement('option');
        option.value = p.id;
        option.textContent = `${p.partnerCode || ''} ${p.name}`;
        select.appendChild(option);
    });
}

async function updateSellerPreview() {
    const ci = await loadCompanyInfo();
    const preview = document.getElementById('seller-info-preview');
    if (!ci.companyName) {
        preview.innerHTML = '<p class="info-hint">設定タブで自社情報を入力してください</p>';
        return;
    }
    preview.innerHTML = `
        <strong>${escapeHtml(ci.companyName)}</strong><br>
        ${ci.invoiceRegNumber ? '登録番号: ' + escapeHtml(ci.invoiceRegNumber) + '<br>' : ''}
        ${ci.zipCode ? '〒' + escapeHtml(ci.zipCode) + '<br>' : ''}
        ${ci.address ? escapeHtml(ci.address) + '<br>' : ''}
        ${ci.phone ? 'TEL: ' + escapeHtml(ci.phone) : ''}
        ${ci.fax ? ' / FAX: ' + escapeHtml(ci.fax) : ''}
    `;
}

// ============================================================
// 明細行操作
// ============================================================
let lineItemCounter = 0;

function renderLineItems(items) {
    const tbody = document.getElementById('line-items-body');
    tbody.innerHTML = '';
    lineItemCounter = 0;

    if (items.length === 0) {
        addLineItem();
    } else {
        items.forEach(item => addLineItem(item));
    }
}

function addLineItem(data) {
    lineItemCounter++;
    const tbody = document.getElementById('line-items-body');
    const tr = document.createElement('tr');
    tr.dataset.lineId = (data && data.id) ? data.id : ('new_' + lineItemCounter);
    tr.innerHTML = `
        <td class="col-no text-center">${lineItemCounter}</td>
        <td class="col-item">
            <input type="text" class="line-name" value="${escapeHtml((data && data.name) || '')}" placeholder="品目名" list="item-datalist">
        </td>
        <td class="col-desc">
            <input type="text" class="line-desc" value="${escapeHtml((data && data.description) || '')}">
        </td>
        <td class="col-qty">
            <input type="number" class="line-qty" value="${escapeHtml(numText(data && data.quantity, 1))}" min="0" step="any">
        </td>
        <td class="col-unit">
            <select class="line-unit">
                <option value="">-</option>
                ${UNIT_OPTIONS.map(u => `<option value="${u}" ${data && data.unit === u ? 'selected' : ''}>${u}</option>`).join('')}
            </select>
        </td>
        <td class="col-price">
            <input type="number" class="line-price" value="${escapeHtml(numText(data && data.unitPrice, 0))}" min="0" step="1">
        </td>
        <td class="col-tax">
            <select class="line-tax">
                <option value="standard" ${!data || data.taxRateType === 'standard' ? 'selected' : ''}>10%</option>
                <option value="reduced" ${data && data.taxRateType === 'reduced' ? 'selected' : ''}>8%</option>
                <option value="exempt" ${data && data.taxRateType === 'exempt' ? 'selected' : ''}>非課税</option>
            </select>
        </td>
        <td class="col-amount line-amount">${formatYen(data ? (typeof data.amount === 'number' ? data.amount : calcLineAmount(data.quantity, data.unitPrice)) : 0)}</td>
        <td class="col-action">
            <button type="button" class="btn-remove-line" data-action="remove-line" title="削除">&times;</button>
        </td>
    `;

    // 金額自動計算
    const qtyInput = tr.querySelector('.line-qty');
    const priceInput = tr.querySelector('.line-price');
    const amountCell = tr.querySelector('.line-amount');

    const recalc = () => {
        const qty = parseFloat(qtyInput.value) || 0;
        const price = parseFloat(priceInput.value) || 0;
        const amount = calcLineAmount(qty, price);
        amountCell.textContent = formatYen(amount);
        recalculateTaxSummary();
    };
    qtyInput.addEventListener('input', recalc);
    priceInput.addEventListener('input', recalc);
    tr.querySelector('.line-tax').addEventListener('change', () => recalculateTaxSummary());

    // 品目名での自動入力
    const nameInput = tr.querySelector('.line-name');
    nameInput.addEventListener('change', async () => {
        const items = await getAllFromStore('items');
        const match = items.find(i => i.name === nameInput.value);
        if (match) {
            priceInput.value = match.defaultUnitPrice || 0;
            tr.querySelector('.line-unit').value = match.unit || '式';
            tr.querySelector('.line-tax').value = match.taxRateType || 'standard';
            tr.querySelector('.line-desc').value = match.description || '';
            recalc();
        }
    });

    tbody.appendChild(tr);
    updateItemDatalist();
}

function removeLineItem(btn) {
    const tr = btn.closest('tr');
    tr.remove();
    renumberLines();
    recalculateTaxSummary();
}

function renumberLines() {
    const rows = document.querySelectorAll('#line-items-body tr');
    rows.forEach((row, i) => {
        row.querySelector('.col-no').textContent = i + 1;
    });
    lineItemCounter = rows.length;
}

async function updateItemDatalist() {
    let datalist = document.getElementById('item-datalist');
    if (!datalist) {
        datalist = document.createElement('datalist');
        datalist.id = 'item-datalist';
        document.body.appendChild(datalist);
    }
    const items = await getAllFromStore('items');
    datalist.innerHTML = items.map(i => `<option value="${escapeHtml(i.name)}">`).join('');
}

function getLineItemsFromEditor() {
    const rows = document.querySelectorAll('#line-items-body tr');
    return Array.from(rows).map((row, i) => ({
        id: row.dataset.lineId || generateId(),
        sortOrder: i + 1,
        name: row.querySelector('.line-name').value.trim(),
        description: row.querySelector('.line-desc').value.trim(),
        quantity: parseFloat(row.querySelector('.line-qty').value) || 0,
        unit: row.querySelector('.line-unit').value,
        unitPrice: parseFloat(row.querySelector('.line-price').value) || 0,
        taxRateType: row.querySelector('.line-tax').value,
        amount: calcLineAmount(
            parseFloat(row.querySelector('.line-qty').value) || 0,
            parseFloat(row.querySelector('.line-price').value) || 0
        )
    }));
}

async function recalculateTaxSummary() {
    const lineItems = getLineItemsFromEditor();
    const taxSettings = await loadEffectiveTaxSettings();
    const summary = calculateTaxSummary(lineItems, taxSettings);
    renderTaxSummary(summary, editorDocType || currentDocType, document.getElementById('doc-payment-method').value);
}

function renderTaxSummary(summary, docType, paymentMethod) {
    document.getElementById('summary-subtotal').textContent = formatYen(summary.subtotal);
    document.getElementById('summary-total-tax').textContent = formatYen(summary.totalTax);
    document.getElementById('summary-total').textContent = formatYen(summary.total);

    const detailDiv = document.getElementById('summary-tax-details');
    detailDiv.innerHTML = (summary.taxDetails || []).map(d => {
        const label = d.rateType === 'standard' ? '10%対象' :
                      d.rateType === 'reduced' ? '8%対象（軽減）' : '非課税';
        return `<div class="summary-tax-row">
            <span>${label} ${formatYen(d.taxableAmount)}</span>
            <span>消費税 ${formatYen(d.taxAmount)}</span>
        </div>`;
    }).join('');

    // 領収書の場合、収入印紙通知
    const stampNotice = document.getElementById('stamp-notice');
    if (docType === 'receipt' && isRevenueStampRequired(summary.subtotal, paymentMethod)) {
        const stampAmount = getRevenueStampAmount(summary.subtotal, paymentMethod);
        stampNotice.innerHTML = `収入印紙が必要です（税抜金額 ${formatYen(summary.subtotal)}）→ 印紙税額: ${formatYen(stampAmount)}`;
        stampNotice.style.display = 'block';
    } else {
        stampNotice.style.display = 'none';
    }
}

// ============================================================
// 帳票保存
// ============================================================
async function saveDocument() {
    // 連打で二重に作らない（最初の await より前に印を立てる）
    if (_savingDoc) return;
    _savingDoc = true;
    const btnSave = document.getElementById('btn-save-doc');
    if (btnSave) btnSave.disabled = true;
    try {
        await saveDocumentInner();
    } catch (e) {
        console.error('saveDocument error:', e);
        showToast('保存できませんでした: ' + e.message, 'error');
    } finally {
        _savingDoc = false;
        if (btnSave) btnSave.disabled = false;
    }
}

/** 編集画面の入力から、保存する帳票を組み立てる（id・番号・作成日時は除く） */
async function buildDocFromEditor(docType) {
    const lineItems = getLineItemsFromEditor();
    const companyInfo = await loadCompanyInfo();
    const taxSettings = await loadEffectiveTaxSettings(companyInfo);
    const taxSummary = calculateTaxSummary(lineItems, taxSettings);
    const partnerId = document.getElementById('doc-partner').value;

    // パートナースナップショット
    let partnerSnapshot = null;
    if (partnerId) {
        const p = await getFromStore('partners', partnerId);
        if (p) {
            partnerSnapshot = {
                name: p.name, honorific: p.honorific, zipCode: p.zipCode,
                address1: p.address1, address2: p.address2,
                contactPerson: p.contactPerson, invoiceRegNumber: p.invoiceRegNumber
            };
        }
    }

    const doc = {
        docType,
        status: document.getElementById('doc-status').value,
        issueDate: document.getElementById('doc-issue-date').value,
        partnerId,
        partnerSnapshot,
        lineItems,
        taxSummary,
        notes: document.getElementById('doc-notes').value.trim(),
        internalMemo: document.getElementById('doc-internal-memo').value.trim(),
        sellerSnapshot: {
            companyName: companyInfo.companyName || '',
            invoiceRegNumber: companyInfo.invoiceRegNumber || '',
            zipCode: companyInfo.zipCode || '',
            address: companyInfo.address || '',
            phone: companyInfo.phone || '',
            fax: companyInfo.fax || '',
            bankInfo: companyInfo.bankInfo || '',
            sealText: companyInfo.sealText || '',
            sealWrapCount: companyInfo.sealWrapCount || 0
        },
        updatedAt: new Date().toISOString()
    };

    // 種別固有フィールド
    if (docType === 'estimate') doc.validUntil = document.getElementById('doc-valid-until').value;
    if (docType === 'invoice') {
        doc.dueDate = document.getElementById('doc-due-date').value;
        doc.paymentMethod = document.getElementById('doc-payment-method').value;
    }
    if (docType === 'delivery_note') doc.deliveryDate = document.getElementById('doc-delivery-date').value;
    if (docType === 'receipt') {
        doc.receiptOf = document.getElementById('doc-receipt-of').value.trim();
        doc.paymentMethod = document.getElementById('doc-payment-method').value;
        doc.revenueStampRequired = isRevenueStampRequired(taxSummary.subtotal, doc.paymentMethod);
        doc.revenueStampAmount = getRevenueStampAmount(taxSummary.subtotal, doc.paymentMethod);
    }
    return { doc, companyInfo };
}

async function saveDocumentInner() {
    const docType = editorDocType || currentDocType;
    const { doc, companyInfo } = await buildDocFromEditor(docType);

    // バリデーション
    const v = validateDocument(doc);
    if (!v.valid) {
        showToast(v.errors.join('\n'), 'error');
        return;
    }

    let savedMessage = '保存しました';
    if (editingDocId) {
        // 更新
        const existing = await getFromStore('documents', editingDocId);
        if (!existing) {
            showToast('この帳票は削除されています', 'error');
            return;
        }
        doc.id = editingDocId;
        doc.docNumber = existing.docNumber;
        doc.createdAt = existing.createdAt;
        doc.sourceDocId = existing.sourceDocId;
        doc.sourceDocType = existing.sourceDocType;
        doc.sourceDocNumber = existing.sourceDocNumber;
        doc.childDocIds = existing.childDocIds || [];
        if (!amountInputsChanged(existing, doc)) {
            // 明細の数量・単価・税区分（領収書は支払方法も）を変えていなければ、保存済みの金額をそのまま残す
            keepStoredAmounts(existing, doc);
        } else {
            const oldTotal = existing.taxSummary && existing.taxSummary.total;
            if (typeof oldTotal === 'number' && oldTotal !== doc.taxSummary.total) {
                savedMessage = `保存しました（合計 ${formatYen(oldTotal)} → ${formatYen(doc.taxSummary.total)}）`;
            }
        }
        await updateDocumentChecked(doc);
    } else {
        doc.id = generateId();
        doc.createdAt = new Date().toISOString();
        doc.childDocIds = [];
        if (editorSource) {
            doc.sourceDocId = editorSource.sourceDocId;
            doc.sourceDocType = editorSource.sourceDocType;
            doc.sourceDocNumber = editorSource.sourceDocNumber;
        }
        await insertDocumentWithNumber(doc, companyInfo);
    }

    document.getElementById('doc-editor-overlay').style.display = 'none';
    loadDocList();
    showToast(savedMessage, 'success');
}

/** 金額に関わる入力（明細の行数・数量・単価・税区分、領収書の支払方法）が保存済みから変わったか */
function amountInputsChanged(existing, doc) {
    if (!existing.taxSummary) return true;
    const before = existing.lineItems || [];
    const after = doc.lineItems || [];
    if (before.length !== after.length) return true;
    const changed = after.some((line, i) => {
        const old = before[i];
        return Number(old.quantity) !== line.quantity
            || Number(old.unitPrice) !== line.unitPrice
            || (old.taxRateType || 'standard') !== (line.taxRateType || 'standard');
    });
    if (changed) return true;
    return doc.docType === 'receipt' && (existing.paymentMethod || '') !== (doc.paymentMethod || '');
}

/** 保存済みの明細の金額・税の集計・印紙税額を、組み立てた帳票へ写す（計算し直した値で上書きしない） */
function keepStoredAmounts(existing, doc) {
    const before = existing.lineItems || [];
    doc.lineItems = doc.lineItems.map((line, i) => (
        typeof before[i].amount === 'number' ? { ...line, amount: before[i].amount } : line));
    doc.taxSummary = existing.taxSummary;
    if (doc.docType === 'receipt') {
        doc.revenueStampRequired = existing.revenueStampRequired;
        doc.revenueStampAmount = existing.revenueStampAmount;
    }
}

/** 選んだ取引先がまだあるかを、書き込みと同じトランザクションで確かめる（別のタブで消された場合は中断） */
function checkPartnerInTx(tx, partnerId, onOk, fail) {
    if (!partnerId) { onOk(); return; }
    const req = tx.objectStore('partners').get(partnerId);
    req.onsuccess = () => {
        if (!req.result) { fail(new Error('選んだ取引先は削除されています。取引先を選び直してください')); return; }
        onOk();
    };
}

/** 既存の帳票を更新する。帳票と取引先がまだあることを同じトランザクションで確かめる */
async function updateDocumentChecked(doc) {
    let failure = null;
    try {
        await runWriteTx(['documents', 'partners'], (tx) => {
            const fail = (e) => { failure = e; tx.abort(); };
            const docReq = tx.objectStore('documents').get(doc.id);
            docReq.onsuccess = () => {
                if (!docReq.result) { fail(new Error('この帳票は削除されています')); return; }
                checkPartnerInTx(tx, doc.partnerId, () => tx.objectStore('documents').put(doc), fail);
            };
        });
    } catch (e) {
        throw failure || e;
    }
}

/**
 * 新しい帳票に番号を振って保存する。連番の読み書き・番号の重なりの確認・帳票の追加・
 * 変換元の childDocIds の更新を、1つのトランザクションで行う。
 * 発行日が空なら今日（ローカル）の年度で採番する。
 */
async function insertDocumentWithNumber(doc, companyInfo) {
    const numberFormat = await loadNumberFormat();
    const fmt = (numberFormat && numberFormat[doc.docType]) || {};
    const fiscalStartMonth = companyInfo.fiscalStartMonth || 4;
    const numberingDate = isValidDateString(doc.issueDate) ? doc.issueDate : formatLocalDate();
    const fiscalYear = getFiscalYear(numberingDate, fiscalStartMonth);
    const seqKey = `${doc.docType}_${fiscalYear}`;
    const parentId = doc.sourceDocId || null;

    let failure = null;
    try {
        await runWriteTx(['doc_sequences', 'documents', 'partners'], (tx) => {
            const fail = (e) => { if (!failure) { failure = e; tx.abort(); } };
            const seqStore = tx.objectStore('doc_sequences');
            const docStore = tx.objectStore('documents');
            const guard = (fn) => (...args) => { try { fn(...args); } catch (e) { fail(e); } };
            checkPartnerInTx(tx, doc.partnerId, guard(() => {
                const seqReq = seqStore.get(seqKey);
                seqReq.onsuccess = guard(() => {
                    const last = (seqReq.result && seqReq.result.lastNumber) || 0;
                    // 取り込んだ帳票や、以前の版の「年度なし」の番号（区切りなしでは同じ形になりうる）と重ならないよう、
                    // 今の形式と同じ形の既存番号だけを docNumber の索引の範囲で読み、その最大値の次を1回で決める。
                    // 件数に依らず決まり、試し直しは無い
                    const base = docNumberBase(doc.docType, fmt, fiscalYear);
                    const numbers = [];
                    const curReq = docStore.index('docNumber').openKeyCursor(IDBKeyRange.bound(base, base + '￿'));
                    curReq.onsuccess = guard(() => {
                        const cursor = curReq.result;
                        if (cursor) { numbers.push(cursor.key); cursor.continue(); return; }
                        const seq = nextDocSequenceNumber(last, numbers, doc.docType, fmt, fiscalYear);
                        const r = generateDocNumber(doc.docType, seq, fmt, fiscalYear);
                        doc.docNumber = r.docNumber;
                        seqStore.put({ id: seqKey, lastNumber: r.nextNumber });
                        docStore.add(doc);
                        if (parentId) addChildToParent(docStore, parentId, doc.id);
                    });
                });
            }), fail);
        });
    } catch (e) {
        throw failure || e;
    }
}

/** 変換元の childDocIds に変換先を加える（変換元が消えていても、変換先の変換元の情報は残して保存する） */
function addChildToParent(docStore, parentId, childId) {
    const parentReq = docStore.get(parentId);
    parentReq.onsuccess = () => {
        const parent = parentReq.result;
        if (!parent) return;
        const children = Array.isArray(parent.childDocIds) ? parent.childDocIds : [];
        if (!children.includes(childId)) {
            docStore.put({ ...parent, childDocIds: children.concat(childId) });
        }
    };
}

async function editDocument(id) {
    const doc = await getFromStore('documents', id);
    if (doc) {
        currentDocType = doc.docType;
        // サブタブを切り替え
        document.querySelectorAll('#doc-sub-tab-nav .sub-tab-btn').forEach(b => b.classList.remove('active'));
        const btn = document.querySelector(`#doc-sub-tab-nav .sub-tab-btn[data-doc-type="${doc.docType}"]`);
        if (btn) btn.classList.add('active');
        await openDocEditor(doc);
    }
}

async function duplicateDocument(id) {
    const doc = await getFromStore('documents', id);
    if (!doc) return;

    const newDoc = { ...doc };
    delete newDoc.id;
    delete newDoc.docNumber;
    delete newDoc.sourceDocId;
    delete newDoc.sourceDocType;
    delete newDoc.sourceDocNumber;
    newDoc.status = 'draft';
    newDoc.childDocIds = [];
    newDoc.lineItems = (doc.lineItems || []).map(li => ({ ...li, id: generateId() }));

    currentDocType = doc.docType;
    // 番号欄・変換元の表示は openDocEditor が id の無い下書きとして描く（await して上書きの競合をなくす）
    await openDocEditor(newDoc);
}

async function deleteDocument(id) {
    const doc = await getFromStore('documents', id);
    if (!doc) return;
    showConfirm(`帳票「${doc.docNumber || '(未採番)'}」を削除しますか？`, async () => {
        await deleteFromStore('documents', id);
        loadDocList();
    });
}

// ============================================================
// 帳票変換
// ============================================================
async function showConvertMenu(docId) {
    const doc = await getFromStore('documents', docId);
    if (!doc) return;
    const targets = CONVERSION_RULES[doc.docType] || [];
    if (targets.length === 0) return;

    const choice = prompt(
        '変換先を選択してください:\n' +
        targets.map((t, i) => `${i + 1}. ${DOC_TYPE_LABELS[t]}`).join('\n') +
        '\n\n番号を入力:',
        '1'
    );
    if (!choice) return;
    const idx = parseInt(choice) - 1;
    if (idx < 0 || idx >= targets.length) return;

    const targetType = targets[idx];
    await convertDocument(doc, targetType);
}

async function convertDocument(sourceDoc, targetDocType) {
    const companyInfo = await loadCompanyInfo();
    const taxSettings = await loadEffectiveTaxSettings(companyInfo);
    const converted = buildConvertedDocument(sourceDoc, targetDocType, companyInfo, taxSettings);

    // エディタで開く（変換元は openDocEditor が覚え、保存時に引き継ぐ）
    currentDocType = targetDocType;
    await openDocEditor(converted);
}

function initDocEditorEvents() {
    const btnSave = document.getElementById('btn-save-doc');
    if (btnSave) btnSave.addEventListener('click', saveDocument);
    const btnCancel = document.getElementById('btn-cancel-doc');
    if (btnCancel) btnCancel.addEventListener('click', () => {
        document.getElementById('doc-editor-overlay').style.display = 'none';
    });
    const btnClose = document.getElementById('btn-close-doc-editor');
    if (btnClose) btnClose.addEventListener('click', () => {
        document.getElementById('doc-editor-overlay').style.display = 'none';
    });
    const btnAddLine = document.getElementById('btn-add-line');
    if (btnAddLine) btnAddLine.addEventListener('click', () => addLineItem());
    // 支払方法で印紙の要否が変わる（クレジットカード払いは不要）
    const paymentMethod = document.getElementById('doc-payment-method');
    if (paymentMethod) paymentMethod.addEventListener('change', () => recalculateTaxSummary());
}

// ============================================================
// 印刷
// ============================================================
async function printDocument(id) {
    const doc = await getFromStore('documents', id);
    if (!doc) return;

    const displaySettings = await loadDisplaySettings();
    const printArea = document.getElementById('print-area');

    if (doc.docType === 'receipt') {
        printArea.innerHTML = generateReceiptPrintHtml(doc, displaySettings);
    } else {
        printArea.innerHTML = generateA4PrintHtml(doc, displaySettings);
    }

    window.print();
}

function buildSealHtml(seller, displaySettings, sizeClass) {
    if (!displaySettings.showSeal || !seller.sealText) return '';
    const formatted = formatSealText(seller.sealText, seller.sealWrapCount || 0);
    const isWrapped = formatted.includes('\n');
    // 見た目はクラスで切り替える（CSP の style-src に 'unsafe-inline' を入れないので style 属性は使えない）
    const classes = ['print-seal'];
    if (sizeClass) classes.push(sizeClass);
    if (isWrapped) classes.push('print-seal--wrapped');
    return `<span class="${classes.join(' ')}">${escapeHtml(formatted).replace(/\n/g, '<br>')}</span>`;
}

function generateA4PrintHtml(doc, displaySettings) {
    const seller = doc.sellerSnapshot || {};
    const partner = doc.partnerSnapshot || {};
    const dateStr = displaySettings.dateFormat === 'japanese' ?
        formatDateJapanese(doc.issueDate) : (doc.issueDate || '');
    const typeName = DOC_TYPE_LABELS[doc.docType] || '帳票';
    const summary = doc.taxSummary || { subtotal: 0, taxDetails: [], totalTax: 0, total: 0 };

    // 角印HTML
    const sealHtml = buildSealHtml(seller, displaySettings, '');

    // 種別固有情報
    let typeSpecific = '';
    if (doc.docType === 'estimate' && doc.validUntil) {
        const validStr = displaySettings.dateFormat === 'japanese' ? formatDateJapanese(doc.validUntil) : doc.validUntil;
        typeSpecific = `<div>有効期限: ${escapeHtml(validStr)}</div>`;
    }
    if (doc.docType === 'invoice' && doc.dueDate) {
        const dueStr = displaySettings.dateFormat === 'japanese' ? formatDateJapanese(doc.dueDate) : doc.dueDate;
        typeSpecific = `<div>支払期限: ${escapeHtml(dueStr)}</div>`;
    }
    if (doc.docType === 'delivery_note' && doc.deliveryDate) {
        const delStr = displaySettings.dateFormat === 'japanese' ? formatDateJapanese(doc.deliveryDate) : doc.deliveryDate;
        typeSpecific = `<div>納品日: ${escapeHtml(delStr)}</div>`;
    }

    // 明細行
    const lineRows = (doc.lineItems || []).map((line, i) => {
        const reducedMark = line.taxRateType === 'reduced' ? '<span class="print-reduced-mark"> ※</span>' : '';
        return `<tr>
            <td class="text-center">${i + 1}</td>
            <td>${escapeHtml(line.name)}${reducedMark}</td>
            <td class="text-right">${escapeHtml(numText(line.quantity, ''))}</td>
            <td class="text-center">${escapeHtml(line.unit || '')}</td>
            <td class="text-right">${formatCurrency(line.unitPrice)}</td>
            <td class="text-right">${formatCurrency(line.amount)}</td>
        </tr>`;
    }).join('');

    // 税額詳細
    const taxRows = (summary.taxDetails || []).map(d => {
        const label = d.rateType === 'standard' ? '10%対象' :
                      d.rateType === 'reduced' ? ' 8%対象' : '非課税';
        return `<tr>
            <td>${label} ${formatCurrency(d.taxableAmount)}</td>
            <td class="text-right">${formatCurrency(d.taxAmount)}</td>
        </tr>`;
    }).join('');

    // 振込先（請求書のみ）
    let bankHtml = '';
    if (displaySettings.showBank && doc.docType === 'invoice' && seller.bankInfo) {
        bankHtml = `<div class="print-bank-info">
            <div class="print-bank-info-title">お振込先</div>
            <div>${escapeHtml(seller.bankInfo).replace(/\n/g, '<br>')}</div>
        </div>`;
    }

    return `<div class="print-doc">
        <div class="print-title">${escapeHtml(typeName)}</div>
        <div class="print-header-row">
            <div class="print-addressee">
                <div class="print-addressee-name">${partner.name ? escapeHtml(partner.name) + ' ' + escapeHtml(partner.honorific || '') : '&nbsp;'}</div>
                ${partner.zipCode ? '<div>〒' + escapeHtml(partner.zipCode) + '</div>' : ''}
                ${partner.address1 ? '<div>' + escapeHtml(partner.address1) + '</div>' : ''}
                ${partner.address2 ? '<div>' + escapeHtml(partner.address2) + '</div>' : ''}
                ${partner.contactPerson ? '<div>' + escapeHtml(partner.contactPerson) + ' 様</div>' : ''}
            </div>
            <div class="print-seller">
                <div><strong>${escapeHtml(seller.companyName || '')}</strong> ${sealHtml}</div>
                ${seller.invoiceRegNumber ? '<div>登録番号: ' + escapeHtml(seller.invoiceRegNumber) + '</div>' : ''}
                ${seller.zipCode ? '<div>〒' + escapeHtml(seller.zipCode) + '</div>' : ''}
                ${seller.address ? '<div>' + escapeHtml(seller.address) + '</div>' : ''}
                ${seller.phone ? '<div>TEL: ' + escapeHtml(seller.phone) + '</div>' : ''}
                ${seller.fax ? '<div>FAX: ' + escapeHtml(seller.fax) + '</div>' : ''}
            </div>
        </div>
        <div class="print-doc-info">
            <div>帳票番号: ${escapeHtml(doc.docNumber || '')}</div>
            <div>発行日: ${escapeHtml(dateStr)}</div>
            ${typeSpecific}
        </div>
        <div class="print-total-highlight">
            <span>合計金額（税込）</span>
            <span>${formatYen(summary.total)}</span>
        </div>
        <table class="print-detail-table">
            <thead><tr>
                <th class="pcol-no">No</th>
                <th>品目名</th>
                <th class="pcol-qty">数量</th>
                <th class="pcol-unit">単位</th>
                <th class="pcol-price">単価</th>
                <th class="pcol-amount">金額</th>
            </tr></thead>
            <tbody>${lineRows}</tbody>
        </table>
        ${(summary.taxDetails || []).some(d => d.rateType === 'reduced') ? '<div class="print-reduced-note">※ 軽減税率対象品目</div>' : ''}
        <div class="print-tax-summary">
            <table>
                <tr><td>小計（税抜）</td><td class="text-right">${formatCurrency(summary.subtotal)}</td></tr>
                ${taxRows}
                <tr><td>消費税合計</td><td class="text-right">${formatCurrency(summary.totalTax)}</td></tr>
                <tr class="total-row"><td>合計（税込）</td><td class="text-right">${formatCurrency(summary.total)}</td></tr>
            </table>
        </div>
        ${doc.notes ? '<div class="print-notes"><strong>備考</strong><br>' + escapeHtml(doc.notes).replace(/\n/g, '<br>') + '</div>' : ''}
        ${bankHtml}
    </div>`;
}

function generateReceiptPrintHtml(doc, displaySettings) {
    const seller = doc.sellerSnapshot || {};
    const partner = doc.partnerSnapshot || {};
    const dateStr = displaySettings.dateFormat === 'japanese' ?
        formatDateJapanese(doc.issueDate) : (doc.issueDate || '');
    const summary = doc.taxSummary || { subtotal: 0, totalTax: 0, total: 0 };

    const sealHtml = buildSealHtml(seller, displaySettings, 'print-seal--small');

    // 税内訳（税率別）
    const taxDetails = summary.taxDetails || [];
    const taxDetailHtml = taxDetails.map(d => {
        const label = d.rateType === 'standard' ? '10%対象' :
                      d.rateType === 'reduced' ? '8%対象' : '非課税';
        return `${escapeHtml(label)} ${formatYen(d.taxableAmount)}（税 ${formatYen(d.taxAmount)}）`;
    }).join(' / ');

    // 印紙欄
    let stampHtml = '';
    if (doc.revenueStampRequired) {
        stampHtml = `<div class="print-receipt-stamp-area">
            <div class="print-stamp-box">収入印紙<br>貼付欄</div>
            <div class="print-stamp-info">※印紙税額 ${formatYen(doc.revenueStampAmount || 0)}（税抜${formatYen(summary.subtotal)}）</div>
        </div>`;
    }

    return `<div class="print-receipt">
        <div class="print-title">領 収 書</div>
        <div class="print-receipt-info">
            <div>No. ${escapeHtml(doc.docNumber || '')}</div>
            <div>発行日: ${escapeHtml(dateStr)}</div>
        </div>
        <div class="print-receipt-addressee">${partner.name ? escapeHtml(partner.name) + ' ' + escapeHtml(partner.honorific || '様') : '&nbsp;'}</div>
        <div class="print-receipt-amount">${formatYen(summary.total)}-</div>
        <div class="print-receipt-tax-detail">${taxDetailHtml}</div>
        ${doc.receiptOf ? `<div class="print-receipt-but">但し ${escapeHtml(doc.receiptOf)}として</div>` : ''}
        <div class="print-receipt-statement">上記正に領収いたしました</div>
        ${doc.paymentMethod === 'credit_card' ? '<div class="print-receipt-payment">クレジットカード利用</div>' : ''}
        ${stampHtml}
        <div class="print-receipt-seller">
            <div><strong>${escapeHtml(seller.companyName || '')}</strong> ${sealHtml}</div>
            ${seller.invoiceRegNumber ? '<div>' + escapeHtml(seller.invoiceRegNumber) + '</div>' : ''}
            ${seller.address ? '<div>' + escapeHtml(seller.address) + '</div>' : ''}
            ${seller.phone ? '<div>TEL: ' + escapeHtml(seller.phone) + '</div>' : ''}
        </div>
    </div>`;
}

// ============================================================
// 帳票詳細表示
// ============================================================
let detailDocId = null;

async function showDocDetail(id) {
    const doc = await getFromStore('documents', id);
    if (!doc) return;

    detailDocId = id;
    const displaySettings = await loadDisplaySettings();
    const typeName = DOC_TYPE_LABELS[doc.docType] || '帳票';
    const partner = doc.partnerSnapshot || {};
    const summary = doc.taxSummary || { subtotal: 0, taxDetails: [], totalTax: 0, total: 0 };
    const dateStr = displaySettings.dateFormat === 'japanese' ?
        formatDateJapanese(doc.issueDate) : (doc.issueDate || '');
    const statusLabel = STATUS_LABELS[doc.status] || '下書き';
    const statusClass = statusClassOf(doc.status);

    // 基本情報セクション
    let html = `<div class="doc-detail-section">
        <h3>基本情報</h3>
        <div class="detail-row"><span class="detail-label">帳票番号</span><span class="detail-value">${escapeHtml(doc.docNumber || '(未採番)')}</span></div>
        <div class="detail-row"><span class="detail-label">種別</span><span class="detail-value">${escapeHtml(typeName)}</span></div>
        <div class="detail-row"><span class="detail-label">発行日</span><span class="detail-value">${escapeHtml(dateStr)}</span></div>
        <div class="detail-row"><span class="detail-label">ステータス</span><span class="detail-value"><span class="status-badge ${statusClass}">${statusLabel}</span></span></div>
    </div>`;

    // 取引先情報セクション
    if (partner.name) {
        html += `<div class="doc-detail-section">
            <h3>取引先</h3>
            <div class="detail-row"><span class="detail-label">名称</span><span class="detail-value">${escapeHtml(partner.name)}${partner.honorific ? ' ' + escapeHtml(partner.honorific) : ''}</span></div>
            ${partner.address1 ? `<div class="detail-row"><span class="detail-label">住所</span><span class="detail-value">${escapeHtml(partner.address1)}${partner.address2 ? ' ' + escapeHtml(partner.address2) : ''}</span></div>` : ''}
            ${partner.contactPerson ? `<div class="detail-row"><span class="detail-label">担当者</span><span class="detail-value">${escapeHtml(partner.contactPerson)}</span></div>` : ''}
        </div>`;
    }

    // 種別固有情報セクション
    let typeSpecificHtml = '';
    if (doc.docType === 'estimate' && doc.validUntil) {
        const validStr = displaySettings.dateFormat === 'japanese' ? formatDateJapanese(doc.validUntil) : doc.validUntil;
        typeSpecificHtml += `<div class="detail-row"><span class="detail-label">有効期限</span><span class="detail-value">${escapeHtml(validStr)}</span></div>`;
    }
    if ((doc.docType === 'invoice') && doc.dueDate) {
        const dueStr = displaySettings.dateFormat === 'japanese' ? formatDateJapanese(doc.dueDate) : doc.dueDate;
        typeSpecificHtml += `<div class="detail-row"><span class="detail-label">支払期限</span><span class="detail-value">${escapeHtml(dueStr)}</span></div>`;
    }
    if (doc.docType === 'delivery_note' && doc.deliveryDate) {
        const delStr = displaySettings.dateFormat === 'japanese' ? formatDateJapanese(doc.deliveryDate) : doc.deliveryDate;
        typeSpecificHtml += `<div class="detail-row"><span class="detail-label">納品日</span><span class="detail-value">${escapeHtml(delStr)}</span></div>`;
    }
    if (doc.docType === 'receipt' && doc.receiptOf) {
        typeSpecificHtml += `<div class="detail-row"><span class="detail-label">但し書き</span><span class="detail-value">${escapeHtml(doc.receiptOf)}</span></div>`;
    }
    if (doc.paymentMethod) {
        typeSpecificHtml += `<div class="detail-row"><span class="detail-label">支払方法</span><span class="detail-value">${escapeHtml(PAYMENT_METHOD_LABELS[doc.paymentMethod] || doc.paymentMethod)}</span></div>`;
    }
    if (typeSpecificHtml) {
        html += `<div class="doc-detail-section"><h3>詳細情報</h3>${typeSpecificHtml}</div>`;
    }

    // 明細テーブル
    if (doc.lineItems && doc.lineItems.length > 0) {
        const lineRows = doc.lineItems.map((line, i) => {
            const taxLabel = line.taxRateType === 'standard' ? '標準' :
                             line.taxRateType === 'reduced' ? '軽減' : '非課税';
            return `<tr>
                <td class="text-center">${i + 1}</td>
                <td>${escapeHtml(line.name || '')}</td>
                <td>${escapeHtml(line.description || '')}</td>
                <td class="text-right">${escapeHtml(numText(line.quantity, ''))}</td>
                <td class="text-center">${escapeHtml(line.unit || '')}</td>
                <td class="text-right">${formatCurrency(line.unitPrice)}</td>
                <td class="text-center">${taxLabel}</td>
                <td class="text-right">${formatCurrency(line.amount)}</td>
            </tr>`;
        }).join('');

        html += `<div class="doc-detail-section">
            <h3>明細</h3>
            <div class="scroll-x">
            <table class="doc-detail-table">
                <thead><tr>
                    <th class="dcol-no">No</th>
                    <th>品目名</th>
                    <th>摘要</th>
                    <th class="dcol-qty text-right">数量</th>
                    <th class="dcol-unit text-center">単位</th>
                    <th class="dcol-price text-right">単価</th>
                    <th class="dcol-tax text-center">税区分</th>
                    <th class="dcol-amount text-right">金額</th>
                </tr></thead>
                <tbody>${lineRows}</tbody>
            </table>
            </div>
        </div>`;
    }

    // 金額サマリー
    const taxDetailRows = (summary.taxDetails || []).map(d => {
        const label = d.rateType === 'standard' ? '10%対象' :
                      d.rateType === 'reduced' ? ' 8%対象' : '非課税';
        return `<div class="summary-tax-row"><span>${label} ${formatCurrency(d.taxableAmount)}</span><span>${formatCurrency(d.taxAmount)}</span></div>`;
    }).join('');

    html += `<div class="doc-detail-section">
        <h3>金額</h3>
        <div class="doc-detail-summary">
            <div class="summary-row"><span>小計（税抜）</span><span>${formatCurrency(summary.subtotal)}</span></div>
            ${taxDetailRows}
            <div class="summary-row"><span>消費税合計</span><span>${formatCurrency(summary.totalTax)}</span></div>
            <div class="summary-row summary-total"><span>合計（税込）</span><span>${formatCurrency(summary.total)}</span></div>
        </div>
    </div>`;

    // 備考
    if (doc.notes) {
        html += `<div class="doc-detail-section">
            <h3>備考</h3>
            <div class="detail-notes pre-wrap">${escapeHtml(doc.notes)}</div>
        </div>`;
    }

    // 変換元情報
    if (doc.sourceDocId) {
        html += `<div class="doc-detail-section">
            <h3>変換元</h3>
            <div class="detail-row"><span class="detail-value">${escapeHtml(DOC_TYPE_LABELS[doc.sourceDocType] || '帳票')} ${escapeHtml(doc.sourceDocNumber || '')} から作成</span></div>
        </div>`;
    }

    document.getElementById('doc-detail-title').textContent = typeName + '詳細';
    document.getElementById('doc-detail-body').innerHTML = html;
    document.getElementById('doc-detail-overlay').style.display = '';
}

function initDocDetailEvents() {
    const btnClose = document.getElementById('btn-close-doc-detail');
    if (btnClose) btnClose.addEventListener('click', () => {
        document.getElementById('doc-detail-overlay').style.display = 'none';
    });
    const btnDetailClose = document.getElementById('btn-detail-close');
    if (btnDetailClose) btnDetailClose.addEventListener('click', () => {
        document.getElementById('doc-detail-overlay').style.display = 'none';
    });
    const btnPrint = document.getElementById('btn-detail-print');
    if (btnPrint) btnPrint.addEventListener('click', async () => {
        if (detailDocId) {
            document.getElementById('doc-detail-overlay').style.display = 'none';
            await printDocument(detailDocId);
        }
    });
    const btnEdit = document.getElementById('btn-detail-edit');
    if (btnEdit) btnEdit.addEventListener('click', async () => {
        document.getElementById('doc-detail-overlay').style.display = 'none';
        if (detailDocId) {
            await editDocument(detailDocId);
        }
    });
}

// ============================================================
// 帳票サブタブ表示制御
// ============================================================
function applyDocTabVisibility(hiddenDocTypes) {
    const buttons = document.querySelectorAll('#doc-sub-tab-nav .sub-tab-btn');
    let activeHidden = false;

    buttons.forEach(btn => {
        const docType = btn.dataset.docType;
        if (hiddenDocTypes.includes(docType)) {
            btn.style.display = 'none';
            if (btn.classList.contains('active')) {
                activeHidden = true;
            }
        } else {
            btn.style.display = '';
        }
    });

    // アクティブタブが非表示にされた場合、最初の表示可能タブに切り替え
    if (activeHidden) {
        const firstVisible = Array.from(buttons).find(btn => btn.style.display !== 'none');
        if (firstVisible) {
            switchDocSubTab(firstVisible.dataset.docType);
        }
    }
}

// ============================================================
// データ管理（エクスポート/インポート/削除）
// ============================================================
let _toastTimer = null;
function showToast(text, type) {
    const el = document.getElementById('toast');
    if (!el) return;
    const textEl = document.getElementById('toast-text');
    if (!textEl) return;
    textEl.textContent = text;
    el.className = `toast ${type}`;
    el.style.display = 'block';
    setToastAction(null);
    clearTimeout(_toastTimer);
    if (type !== 'error' && type !== 'info') {
        _toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3000);
    }
}
/** 今出ているトーストが閉じられる（隠れる）のを待つ */
function whenToastClosed() {
    return new Promise((resolve) => {
        const el = document.getElementById('toast');
        if (!el || el.style.display === 'none') { resolve(); return; }
        const observer = new MutationObserver(() => {
            if (el.style.display === 'none') { observer.disconnect(); resolve(); }
        });
        observer.observe(el, { attributes: true, attributeFilter: ['style'] });
    });
}

// トーストのボタン（「もう一度試す」など）を押したときの処理。null なら隠す
let _toastAction = null;
function setToastAction(action) {
    _toastAction = action;
    const btn = document.getElementById('toast-action');
    if (!btn) return;
    btn.hidden = !action;
    btn.textContent = action ? action.label : '';
}
/**
 * 画面の上に重なる画面（.overlay）が開いているあいだ、<body> に overlay-open を付ける。
 * トーストはこの印を見て、開いている画面の下端のボタンにかぶらない高さへ上がる（style.css）
 */
function initOverlayWatch() {
    const overlays = Array.from(document.querySelectorAll('.overlay'));
    const update = () => {
        const open = overlays.some(o => getComputedStyle(o).display !== 'none');
        document.body.classList.toggle('overlay-open', open);
    };
    const observer = new MutationObserver(update);
    overlays.forEach(o => observer.observe(o, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] }));
    update();
}

/**
 * トーストが出ている間だけ、<body> に toast-shown を付け、トーストの高さを --toast-height に入れる。
 * トーストは画面の下に固定して出すので、一覧を一番下まで送ると最後の帳票の操作ボタンに重なって押せなかった（2026-12-08）。
 * style.css はこの印と高さで、一番下にトーストのぶんの余白を足す。出し入れ（display）と文言の長さで高さが変わるので、
 * 大きさの変化で見る（出す・隠す所はいくつもあり、それぞれに書くと書き漏れる）
 */
function initToastClearance() {
    const el = document.getElementById('toast');
    if (!el || typeof ResizeObserver !== 'function') return;
    const update = () => {
        const height = el.offsetHeight;
        document.body.classList.toggle('toast-shown', height > 0);
        document.body.style.setProperty('--toast-height', `${height}px`);
    };
    new ResizeObserver(update).observe(el);
    update();
}

function initToast() {
    initToastClearance();
    const action = document.getElementById('toast-action');
    if (action) action.addEventListener('click', (event) => {
        event.stopPropagation();
        const current = _toastAction;
        if (!current) return;
        document.getElementById('toast').style.display = 'none';
        setToastAction(null);
        current.run();
    });
    const el = document.getElementById('toast-close');
    if (el) el.addEventListener('click', () => {
        document.getElementById('toast').style.display = 'none';
    });
}

// ============================================================
// お知らせ通知
// ============================================================
const NOTIFY_URL = '/notify.html';

async function checkNotification() {
    try {
        const enabled = await getSetting('notification_enabled');
        if (enabled === false) return;

        const res = await trackPending(fetch(NOTIFY_URL + '?_t=' + Date.now(), { cache: 'no-store' }));
        if (!res.ok) return;

        const html = await trackPending(res.text());
        const newHash = await hashString(html);
        const savedHash = await getSetting('notification_hash');

        if (newHash !== savedHash) {
            _pendingNotificationHash = newHash;
            showNotificationToast('開発元からのお知らせがあります。タップして確認');
        }
    } catch (e) {
        // オフライン or ネットワークエラー時は静かにスキップ
    }
}

function showNotificationToast(text) {
    const el = document.getElementById('toast');
    if (!el) return;
    const textEl = document.getElementById('toast-text');
    if (!textEl) return;
    textEl.textContent = text;
    el.className = 'toast info clickable';
    el.style.display = 'block';
    setToastAction(null);
    clearTimeout(_toastTimer);

    // クリックハンドラ（閉じるボタン以外）
    function onToastClick(e) {
        if (e.target.id === 'toast-close') return;
        el.removeEventListener('click', onToastClick);
        el.style.display = 'none';
        openNotificationPage();
    }
    el.addEventListener('click', onToastClick);
}

function openNotificationPage() {
    window.open(NOTIFY_URL, '_blank');
    if (_pendingNotificationHash) {
        saveSetting('notification_hash', _pendingNotificationHash);
        _pendingNotificationHash = null;
    }
}

async function exportData() {
    try {
        const data = {
            exportedAt: new Date().toISOString(),
            version: '1.0.0',
            appName: 'pado',
            partners: await getAllFromStore('partners'),
            items: await getAllFromStore('items'),
            documents: await getAllFromStore('documents'),
            // 連番も書き出す（取り込み先で帳票番号が重ならないように）
            docSequences: await getAllFromStore('doc_sequences'),
            settings: {}
        };

        // 設定を収集
        for (const key of EXPORT_SETTING_KEYS) {
            const val = await getSetting(key);
            if (val) data.settings[key] = val;
        }

        const now = new Date();
        const ts = now.getFullYear()
            + String(now.getMonth() + 1).padStart(2, '0')
            + String(now.getDate()).padStart(2, '0')
            + '_'
            + String(now.getHours()).padStart(2, '0')
            + String(now.getMinutes()).padStart(2, '0')
            + String(now.getSeconds()).padStart(2, '0');

        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `pado_export_${ts}.json`;
        a.click();
        URL.revokeObjectURL(url);

        const pc = data.partners.length;
        const ic = data.items.length;
        const dc = data.documents.length;
        showToast(`${pc}件の取引先、${ic}件の品目、${dc}件の帳票をエクスポートしました`, 'success');
    } catch (err) {
        showToast('エクスポート中にエラーが発生しました: ' + err.message, 'error');
    }
}

/**
 * 検証済みのデータを1つのトランザクションで取り込む。
 * 既存の id 読み出し・親の存在確認・書き込みを同じトランザクションの中で行い、
 * 途中で失敗すれば何も書かれない。
 * - 同じ id の既存データはスキップ（上書きしない）
 * - 取引先コード・品目コードが既存と重なれば振り直す
 * - 帳票の取引先が（確認の間に別タブで消されるなどして）無ければ、全体を取り消す
 * - 連番は取り込み後の帳票と連番から作り直す
 * @param {Object} data - validateImportData の data
 * @param {{keepExistingSettings?: boolean, markSampleLoaded?: boolean}} [options]
 * @returns {Promise<{partners:number, items:number, documents:number, settings:number}>}
 */
async function importAllData(data, options) {
    const opts = options || {};
    const added = { partners: 0, items: 0, documents: 0, settings: 0 };
    let failure = null;
    try {
        await runWriteTx(ALL_STORES, (tx) => {
            const read = {};
            let pending = ALL_STORES.length;
            ALL_STORES.forEach((name) => {
                const req = tx.objectStore(name).getAll();
                req.onsuccess = () => {
                    read[name] = req.result;
                    if (--pending === 0) writeImport(tx, read);
                };
            });
        });
    } catch (e) {
        throw failure || e;
    }
    return added;

    function writeImport(tx, read) {
        try {
            const partnerIds = new Set(read.partners.map(p => p.id));
            const partnerCodes = read.partners.map(p => p.partnerCode);
            for (const p of data.partners) {
                if (partnerIds.has(p.id)) continue;
                const rec = { ...p };
                if (!rec.partnerCode || partnerCodes.includes(rec.partnerCode)) {
                    rec.partnerCode = generatePartnerCode(partnerCodes);
                }
                partnerCodes.push(rec.partnerCode);
                partnerIds.add(rec.id);
                tx.objectStore('partners').put(rec);
                added.partners++;
            }

            const itemIds = new Set(read.items.map(i => i.id));
            const itemCodes = read.items.map(i => i.itemCode);
            for (const item of data.items) {
                if (itemIds.has(item.id)) continue;
                const rec = { ...item };
                if (!rec.itemCode || itemCodes.includes(rec.itemCode)) {
                    rec.itemCode = generateItemCode(itemCodes);
                }
                itemCodes.push(rec.itemCode);
                itemIds.add(rec.id);
                tx.objectStore('items').put(rec);
                added.items++;
            }

            const docIds = new Set(read.documents.map(d => d.id));
            const docNumbers = new Set(read.documents.map(d => d.docNumber).filter(n => n));
            const finalDocs = read.documents.slice();
            for (const doc of data.documents) {
                if (docIds.has(doc.id)) continue;
                if (doc.docNumber && docNumbers.has(doc.docNumber)) {
                    throw new Error(`帳票番号「${doc.docNumber}」が既存の帳票と重なっています`);
                }
                if (doc.partnerId && !partnerIds.has(doc.partnerId)) {
                    throw new Error(`帳票「${doc.docNumber || doc.id}」の取引先が見つかりません（別の画面で削除された可能性があります）`);
                }
                docIds.add(doc.id);
                // 以前の版の書き出しから戻すときも、クレジットカード払いの領収書の印紙の欄は今の規則に合わせる
                const rec = fixCreditCardReceiptStamp(doc) || doc;
                finalDocs.push(rec);
                tx.objectStore('documents').put(rec);
                added.documents++;
            }

            const existingSettings = new Map(read.app_settings.map(r => [r.id, r.value]));
            for (const [key, value] of Object.entries(data.settings || {})) {
                if (opts.keepExistingSettings && existingSettings.has(key)) continue;
                tx.objectStore('app_settings').put({ id: key, value });
                existingSettings.set(key, value);
                added.settings++;
            }
            if (opts.markSampleLoaded) {
                tx.objectStore('app_settings').put({ id: SAMPLE_LOADED_KEY, value: true });
            }

            const companyInfo = existingSettings.get('company_info') || {};
            const sequences = rebuildDocSequences(
                finalDocs, read.doc_sequences.concat(data.docSequences || []), companyInfo.fiscalStartMonth || 4);
            sequences.forEach(seq => tx.objectStore('doc_sequences').put(seq));
        } catch (error) {
            failure = error;
            tx.abort();
        }
    }
}

function refreshAllViews() {
    loadDocList();
    loadPartnerList();
    loadItemList();
}

async function importData(event) {
    const input = event.target;
    const file = input.files[0];
    if (!file) return;
    // 同じファイルを選び直せるよう、先にリセットする
    const resetInput = () => { input.value = ''; };
    const fail = (message) => {
        showToast('インポートに失敗しました: ' + message + '（何も取り込んでいません）', 'error');
        resetInput();
    };

    const sizeError = checkImportFileSize(file.size);
    if (sizeError) { fail(sizeError); return; }

    let data;
    try {
        data = JSON.parse(await trackPending(file.text()));
    } catch {
        fail('JSONファイルの形式が不正です');
        return;
    }

    const existingPartnerIds = (await getAllFromStore('partners')).map(p => p.id);
    const v = validateImportData(data, { existingPartnerIds });
    if (!v.valid) { fail(v.errors.join(' / ')); return; }
    resetInput();

    const msg = `以下のデータをインポートします:\n` +
        `- 取引先: ${v.counts.partners}件\n` +
        `- 品目: ${v.counts.items}件\n` +
        `- 帳票: ${v.counts.documents}件\n` +
        `- 設定: ${v.counts.settings}件\n\n` +
        `同じIDの既存データはそのまま残し（上書きしません）、設定は置き換えます。続行しますか？`;

    showConfirm(msg, async () => {
        try {
            const added = await importAllData(v.data);
            showToast(`インポートが完了しました（取引先${added.partners}件、品目${added.items}件、帳票${added.documents}件を追加）`, 'success');
            await loadSettings();
        } catch (err) {
            showToast('インポートに失敗しました: ' + err.message + '（何も取り込んでいません）', 'error');
        }
        refreshAllViews();
    });
}

function updateSampleImportAvailability() {
    const btn = document.getElementById('import-sample-btn');
    const note = document.getElementById('sample-data-offline-note');
    if (!btn || !note) return;
    if (navigator.onLine) {
        btn.disabled = false;
        note.style.display = 'none';
    } else {
        btn.disabled = true;
        note.style.display = 'block';
    }
}

/** サンプルを取得して検証する。失敗すれば例外 */
async function fetchSampleData() {
    const response = await trackPending(fetch('/sample_data.json', { cache: 'no-store' }));
    if (!response.ok) throw new Error('ダウンロードに失敗しました (HTTP ' + response.status + ')');
    const existingPartnerIds = (await getAllFromStore('partners')).map(p => p.id);
    const v = validateImportData(await trackPending(response.json()), { existingPartnerIds });
    if (!v.valid) throw new Error(v.errors.join('\n'));
    return v.data;
}

/** 初回だけサンプルを読み込む（読み込んだ印を残し、全データ削除の後に戻さない）。読み込んだら true */
async function autoLoadSampleData() {
    if (await getSetting(SAMPLE_LOADED_KEY)) return false;
    const data = await fetchSampleData();
    await importAllData(data, { keepExistingSettings: true, markSampleLoaded: true });
    refreshAllViews();
    return true;
}

async function importSampleData() {
    const btn = document.getElementById('import-sample-btn');
    const msgEl = document.getElementById('sample-data-message');

    if (!navigator.onLine) {
        msgEl.textContent = 'オフライン環境ではサンプルデータをインポートできません。';
        msgEl.style.color = 'var(--danger)';
        return;
    }

    showConfirm(
        'サンプルデータ（取引先10件、品目15件、帳票24件）をダウンロードしてインポートします。既存データとマージされます。',
        async () => {
            btn.disabled = true;
            msgEl.textContent = 'サンプルデータをダウンロード中...';
            msgEl.style.color = '';
            try {
                const data = await fetchSampleData();
                msgEl.textContent = 'インポート中...';
                const counts = await importAllData(data, { keepExistingSettings: true, markSampleLoaded: true });
                msgEl.textContent = 'インポート完了: 取引先' + counts.partners + '件、品目' + counts.items + '件、帳票' + counts.documents + '件';
                msgEl.style.color = 'var(--success, green)';
                await loadSettings();
                refreshAllViews();
            } catch (error) {
                msgEl.textContent = 'サンプルデータのインポートに失敗しました: ' + error.message;
                msgEl.style.color = 'var(--danger)';
            } finally {
                btn.disabled = false;
            }
        }
    );
}

async function deleteAllData() {
    showConfirm('すべてのデータを削除しますか？\nこの操作は取り消せません。', async () => {
        try {
            // 1つのトランザクションで消し、サンプルを読み込んだ印だけは残す（再読込でサンプルを戻さない）
            await runWriteTx(ALL_STORES, (tx) => {
                ALL_STORES.forEach(name => tx.objectStore(name).clear());
                tx.objectStore('app_settings').put({ id: SAMPLE_LOADED_KEY, value: true });
            });
            showToast('すべてのデータを削除しました', 'success');
        } catch (e) {
            showToast('削除中にエラーが発生しました: ' + e.message, 'error');
        }
        await loadSettings();
        refreshAllViews();
    });
}

// ============================================================
// 確認ダイアログ
// ============================================================
let confirmCallback = null;

function showConfirm(message, onOk) {
    const msgEl = document.getElementById('confirm-message');
    const dialogEl = document.getElementById('confirm-dialog');
    if (!msgEl || !dialogEl) return;
    msgEl.textContent = message;
    confirmCallback = onOk;
    dialogEl.style.display = 'flex';
}

function initConfirmDialog() {
    const btnOk = document.getElementById('btn-confirm-ok');
    if (btnOk) btnOk.addEventListener('click', () => {
        document.getElementById('confirm-dialog').style.display = 'none';
        if (confirmCallback) confirmCallback();
        confirmCallback = null;
    });
    const btnCancel = document.getElementById('btn-confirm-cancel');
    if (btnCancel) btnCancel.addEventListener('click', () => {
        document.getElementById('confirm-dialog').style.display = 'none';
        confirmCallback = null;
    });
}

// ============================================================
// PWA & 更新
// ============================================================
let swRegistration = null;
let lastUpdateCheck = 0;
const UPDATE_CHECK_THROTTLE_MS = 30000;

async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    try {
        // ほかのタブで新しい版に切り替わったとき、このタブは古い版の画面のまま動き続ける。
        // バナーを閉じていても出し直して知らせる（押すと再読み込みして新しい版になる）。
        // 最初の導入（受け持つ worker が無かったタブが受け持たれた1回目）と、このタブで切り替えた（applyUpdate）ときは出さない。
        // 最初に入れたタブでも、受け持たれた後にほかのタブが更新すれば知らせる
        let controlled = !!navigator.serviceWorker.controller;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (controlled && !applyingUpdate) showUpdateBanner();
            controlled = true;
        });

        swRegistration = await navigator.serviceWorker.register('/sw.js');

        // 起動時チェック: 前回の訪問でwaitingのまま残ったSWがないか確認
        if (swRegistration.waiting && navigator.serviceWorker.controller) {
            showUpdateBanner();
        }

        swRegistration.addEventListener('updatefound', () => {
            const newWorker = swRegistration.installing;
            if (!newWorker) return;
            // onstatechange に代入しない（checkForUpdate も同じ worker の状態を見るので、代入だと上書きし合う）
            newWorker.addEventListener('statechange', () => {
                if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                    showUpdateBanner();
                }
            });
            // フォールバック: ハンドラ設定前にinstalledに遷移していた場合
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                showUpdateBanner();
            }
        });

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                throttledUpdateCheck();
            }
        });
    } catch (e) {
        // SW登録失敗は無視（HTTP環境等）
    }
}

function throttledUpdateCheck() {
    const now = Date.now();
    if (now - lastUpdateCheck < UPDATE_CHECK_THROTTLE_MS) return;
    lastUpdateCheck = now;
    if (swRegistration) {
        swRegistration.update().catch(() => {});
    }
}

// 「最新バージョンです」を消すタイマー。別の表示を出すときに止め、後から出した表示を消さない
let updateStatusTimer = null;
const UPDATE_STATUS_CLEAR_MS = 3000;

/**
 * 「更新を確認」の結果を表示する。前の表示が残していた消去のタイマーは必ず止める。
 * @param {string} text - 表示する文言
 * @param {boolean} [autoClear] - true なら UPDATE_STATUS_CLEAR_MS 後に消す（この表示のままのときだけ）
 */
function setUpdateStatus(text, autoClear = false) {
    clearTimeout(updateStatusTimer);
    updateStatusTimer = null;
    const statusEl = document.getElementById('update-check-status');
    if (!statusEl) return;
    statusEl.textContent = text;
    if (autoClear) {
        updateStatusTimer = setTimeout(() => {
            updateStatusTimer = null;
            statusEl.textContent = '';
        }, UPDATE_STATUS_CLEAR_MS);
    }
}

// 「更新を確認」の何回目か。重なったときは、後から始めた確認だけが表示を書く
let updateCheckSeq = 0;

async function checkForUpdate() {
    const seq = ++updateCheckSeq;
    const latest = () => seq === updateCheckSeq;
    const show = (text, autoClear) => { if (latest()) setUpdateStatus(text, autoClear); };
    const btn = document.getElementById('check-update-btn');

    if (!swRegistration) {
        show('Service Workerが未登録です');
        return;
    }

    // 確認中はボタンを押せなくする（終わったら、後から始めた確認がなければ戻す）
    if (btn) btn.disabled = true;
    show('確認中...');

    try {
        // 既にwaitingのSWがある場合
        if (swRegistration.waiting) {
            show('新しいバージョンを検出しました');
            showUpdateBanner();
            return;
        }

        await swRegistration.update();

        // update()後に即座にwaitingになった場合
        if (swRegistration.waiting) {
            show('新しいバージョンを検出しました');
            showUpdateBanner();
            return;
        }

        // installing中の場合、完了を待つ
        if (swRegistration.installing) {
            const installingWorker = swRegistration.installing;
            await new Promise((resolve) => {
                // 導入が終われば（installed・activating・activated・redundant のどれでも）次へ進む。
                // 最初の導入では installed をすぐ抜けて activating になるので、installed だけを待つと止まりうる。
                // 代入でなく addEventListener にする。updatefound の処理が同じ worker に付けるものを消さない／消されない
                const done = () => installingWorker.state !== 'installing';
                installingWorker.addEventListener('statechange', () => { if (done()) resolve(); });
                // フォールバック: ハンドラ設定前に状態遷移が完了していた場合
                if (done()) resolve();
            });
            if (swRegistration.waiting) {
                show('新しいバージョンを検出しました');
                showUpdateBanner();
                return;
            }
        }

        show('最新バージョンです', true);
    } catch (e) {
        show('確認に失敗しました');
    } finally {
        if (btn && latest()) btn.disabled = false;
    }
}

function showUpdateBanner() {
    const banner = document.getElementById('update-banner');
    if (banner) banner.style.display = 'flex';
}

function hideUpdateBanner() {
    const banner = document.getElementById('update-banner');
    if (banner) banner.style.display = 'none';
}

// このタブで新しい版へ切り替えている途中か（controllerchange で自分のバナーを出さない）
let applyingUpdate = false;

function applyUpdate() {
    if (!('serviceWorker' in navigator)) { location.reload(); return; }
    navigator.serviceWorker.getRegistration().then(reg => {
        if (reg && reg.waiting) {
            applyingUpdate = true;
            navigator.serviceWorker.addEventListener('controllerchange', () => {
                window.location.reload();
            });
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        } else {
            window.location.reload();
        }
    });
}

function initUpdateBanner() {
    const updateBtn = document.getElementById('update-banner-btn');
    if (updateBtn) {
        updateBtn.addEventListener('click', applyUpdate);
    }
    const closeBtn = document.getElementById('update-banner-close');
    if (closeBtn) {
        closeBtn.addEventListener('click', () => {
            hideUpdateBanner();
        });
    }
    const checkUpdateBtn = document.getElementById('check-update-btn');
    if (checkUpdateBtn) {
        checkUpdateBtn.addEventListener('click', checkForUpdate);
    }
}

// ============================================================
// スクロールトップ
// ============================================================
function initScrollTop() {
    const btn = document.getElementById('scroll-top-btn');
    if (btn) btn.addEventListener('click', () => {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    });
}

// ============================================================
// アプリ情報表示
// ============================================================
function initVersionInfo() {
    const info = window.APP_INFO || {};

    const infoDisplay = document.getElementById('app-info-display');
    if (infoDisplay) {
        infoDisplay.textContent = `Build: ${info.buildTime || '---'}`;
    }

    // 設定タブ「アプリ情報」のバージョン・ビルド日時（設定タブを開く前から入れておく）
    const versionEl = document.getElementById('app-version');
    if (versionEl) versionEl.textContent = info.version || '-';
    const buildTimeEl = document.getElementById('app-build-time');
    if (buildTimeEl) buildTimeEl.textContent = info.buildTime || '-';
}

// ============================================================
// 一覧・明細のボタン（data-action の委譲。インラインの onclick は CSP で動かない）
// ============================================================
const ACTION_HANDLERS = {
    'partner-detail': (id) => showPartnerDetail(id),
    'partner-edit': (id) => editPartner(id),
    'partner-delete': (id) => deletePartner(id),
    'item-detail': (id) => showItemDetail(id),
    'item-edit': (id) => editItem(id),
    'item-delete': (id) => deleteItem(id),
    'doc-detail': (id) => showDocDetail(id),
    'doc-edit': (id) => editDocument(id),
    'doc-duplicate': (id) => duplicateDocument(id),
    'doc-convert': (id) => showConvertMenu(id),
    'doc-print': (id) => printDocument(id),
    'doc-delete': (id) => deleteDocument(id),
    'open-source-doc': (id) => editDocument(id),
    'remove-line': (id, el) => removeLineItem(el)
};

function initActionDelegation() {
    document.addEventListener('click', (event) => {
        const el = event.target.closest('[data-action]');
        if (!el) return;
        const handler = ACTION_HANDLERS[el.dataset.action];
        if (!handler) return;
        event.preventDefault();
        event.stopPropagation();
        Promise.resolve(handler(el.dataset.id, el)).catch((e) => {
            console.error('[Pado] action failed:', el.dataset.action, e);
            showToast('操作中にエラーが発生しました: ' + e.message, 'error');
        });
    });
}

// ============================================================
// 一度だけのデータの直し（起動時）
// ============================================================
// 済みの印（app_settings）。書き出し（EXPORT_SETTING_KEYS）には入れない
const MIGRATION_CREDIT_CARD_STAMP_KEY = 'migration_credit_card_receipt_stamp';

/**
 * 以前に保存したクレジットカード払いの領収書で、印紙の欄が残っているものを今の規則どおりに直す。
 * 済みの印の確認・帳票の書き換え・印の書き込みを1つのトランザクションで行う。途中で失敗したら
 * 何も変えず（印も残さず）、次の起動でやり直す。
 * @returns {Promise<number|null>} 今回直した件数。既に済んでいれば null
 */
async function migrateCreditCardReceiptStamps() {
    const outcome = { fixed: null };
    let failure = null;
    try {
        await runWriteTx(['app_settings', 'documents'], (tx) => {
            const fail = (e) => { if (!failure) { failure = e; tx.abort(); } };
            const guard = (fn) => () => { try { fn(); } catch (e) { fail(e); } };
            const settings = tx.objectStore('app_settings');
            const flagReq = settings.get(MIGRATION_CREDIT_CARD_STAMP_KEY);
            flagReq.onsuccess = guard(() => {
                if (flagReq.result) return;
                let fixed = 0;
                const cursorReq = tx.objectStore('documents').index('docType').openCursor(IDBKeyRange.only('receipt'));
                cursorReq.onsuccess = guard(() => {
                    const cursor = cursorReq.result;
                    if (cursor) {
                        const fixedDoc = fixCreditCardReceiptStamp(cursor.value);
                        if (fixedDoc) {
                            cursor.update(fixedDoc);
                            fixed++;
                        }
                        cursor.continue();
                        return;
                    }
                    settings.put({ id: MIGRATION_CREDIT_CARD_STAMP_KEY, value: { fixed, doneAt: new Date().toISOString() } });
                    outcome.fixed = fixed;
                });
            });
        });
    } catch (e) {
        throw failure || e;
    }
    return outcome.fixed;
}

// ============================================================
// 初期化
// ============================================================
async function initApp() {
    performance.mark('app-init-start');

    // DB を開けなかったときのエラーを閉じられるよう、トーストの閉じるボタンは先に用意する
    try { initToast(); } catch (e) { console.warn('[Pado] init skip:', 'initToast', e); }
    try { initOverlayWatch(); } catch (e) { console.warn('[Pado] init skip:', 'initOverlayWatch', e); }

    await openDatabaseAndStart();
}

/**
 * データベースを開いて（開けなければ間をおいてやり直して）起動を続ける。全部失敗したら、
 * エラーに「もう一度試す」ボタンを付けて示し、押されたらまた開きにいく
 */
async function openDatabaseAndStart() {
    // Phase 0: DB初期化（全処理の前提）
    try {
        db = await openDBWithRetry();
    } catch (err) {
        showToast('データベースの初期化に失敗しました: ' + (err && err.message), 'error');
        setToastAction({ label: 'もう一度試す', run: openDatabaseAndStart });
        return;
    }
    await startApp();
}

/** データベースを開いた後の起動 */
async function startApp() {

    // 同期的UI初期化（DB不要）— 個別init失敗がアプリ全体を停止させないようtry-catchでラップ
    const initFns = [
        initTabs, initSettingsEvents, initPartnerEvents,
        initPartnerDetailEvents, initItemEvents, initItemDetailEvents,
        initDocListEvents, initDocEditorEvents, initDocDetailEvents,
        initConfirmDialog, initScrollTop, initVersionInfo, initUpdateBanner,
        initActionDelegation
    ];
    for (const fn of initFns) {
        try { fn(); } catch (e) { console.warn('[Pado] init skip:', fn.name, e); }
    }

    // 以前の版のデータの一度だけの直し。失敗しても起動は止めない（次の起動でやり直す）
    let migratedStampCount = null;
    try {
        migratedStampCount = await migrateCreditCardReceiptStamps();
    } catch (e) {
        console.warn('[Pado] 領収書の印紙の欄を直せませんでした（次の起動でやり直します）:', e);
    }

    // Phase 1: 並列DB読み出し（1つ失敗しても起動を止めない）
    const [dsResult, docsResult, partnersResult] = await Promise.allSettled([
        loadDisplaySettings(),
        getAllFromStore('documents'),
        getAllFromStore('partners')
    ]);
    const displaySettings = dsResult.status === 'fulfilled' ? dsResult.value : normalizeDisplaySettings(null);
    const allDocs = docsResult.status === 'fulfilled' ? docsResult.value : [];
    const allPartners = partnersResult.status === 'fulfilled' ? partnersResult.value : [];

    // Phase 2: データを使ってUI描画
    try {
        applyDocTabVisibility(displaySettings.hiddenDocTypes);
        currentDocType = displaySettings.defaultDocType || 'estimate';
        switchDocSubTab(currentDocType, displaySettings);

        // 初回判定（事前取得データを使用、追加DBアクセスなし）
        if (allDocs.length === 0 && allPartners.length === 0 && await autoLoadSampleData()) {
            showToast('サンプルデータを読み込みました。ご自身のデータで始める場合は、設定タブの「全データ削除」からリセットできます。', 'info');
        }
        if (migratedStampCount > 0) {
            showToast(`以前に保存したクレジットカード払いの領収書 ${migratedStampCount} 件の印紙の欄を、今の規則に合わせて直しました（クレジットカード払いは収入印紙が要りません）。`, 'info');
        }
    } catch (e) {
        console.warn('[Pado] UI init skip:', e);
    }

    // Phase 3: Fire-and-forget（非クリティカル）
    registerServiceWorker();
    // 直した件数の知らせ（一度しか出さない）を、開発元のお知らせで上書きしない。閉じてから見にいく
    if (migratedStampCount > 0) whenToastClosed().then(checkNotification);
    else checkNotification();

    // アプリ準備完了
    document.body.dataset.appReady = 'true';

    performance.mark('app-init-end');
    performance.measure('app-init', 'app-init-start', 'app-init-end');
    console.log('[Pado] init:', performance.getEntriesByName('app-init')[0].duration.toFixed(0), 'ms');
}

document.addEventListener('DOMContentLoaded', initApp);
