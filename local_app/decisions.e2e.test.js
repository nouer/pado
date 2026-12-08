/**
 * decisions.e2e.test.js - 依頼者の決定による仕様の変更と、その周りの不具合の E2E（2026-12-07 第3回）
 * 各テストは新しいブラウザコンテキスト（IndexedDB・Service Worker が空）で動かし、データは自分で用意する。
 *
 * 仕様トレーサビリティ: docs/test_specification.md（3.13 依頼者の決定）
 */
const { createHarness, installManualClock, installFailingDbOpen, validPartner, validDoc } = require('../tools/e2e_helpers');

describe('依頼者の決定 E2E', () => {
    const h = createHarness({ label: 'decisions' });
    jest.setTimeout(120000);
    beforeAll(h.launch, 90000);
    afterAll(h.close);
    afterEach(h.closeContext);

    // ============================================================
    // P3: 帳票番号は必ず年度を含める
    // ============================================================
    describe('P3: 帳票番号は必ず年度を含める', () => {
        test('DEC-NUM-001: 設定画面に「年度を含めない」設定が無く、プレビューは年度つき', async () => {
            await h.openFreshPage();
            await h.clickTab('settings');
            await h.page.waitForSelector('#number-format-settings input[data-type="invoice"][data-field="prefix"]');
            expect(await h.page.$$eval('#number-format-settings [data-field="includeYear"]', els => els.length)).toBe(0);
            expect(await h.page.$eval('.number-format-preview[data-type="invoice"]', el => el.textContent)).toMatch(/^例: INV-\d{4}-0001$/);
            // 保存しても includeYear は書かない（年度を含めない設定を作らない）
            await h.resetToast();
            await h.click('#btn-save-number-format');
            await h.waitToast(/帳票番号設定を保存しました/);
            expect((await h.settingOf('number_format')).invoice).not.toHaveProperty('includeYear');
        });

        test('DEC-NUM-002: 保存済みの設定が「年度を含めない」でも、新しい帳票の番号は年度を含む', async () => {
            await h.openFreshPage();
            await h.dbClear(['documents', 'doc_sequences']);
            await h.dbPut('app_settings', [{ id: 'number_format', value: { invoice: { prefix: 'INV', separator: '-', includeYear: false, digits: 4 } } }]);
            await h.dbPut('partners', [validPartner()]);
            await h.reload();
            await h.clickTab('settings');
            await h.page.waitForSelector('.number-format-preview[data-type="invoice"]');
            expect(await h.page.$eval('.number-format-preview[data-type="invoice"]', el => el.textContent)).toMatch(/^例: INV-\d{4}-0001$/);

            await h.openNewDoc('invoice', { name: '年度つき' });
            await h.page.evaluate(() => { document.getElementById('doc-issue-date').value = '2026-05-01'; });
            expect(await h.saveDoc()).toBe('保存しました');
            const created = (await h.docsOf('invoice')).find(d => d.lineItems[0].name === '年度つき');
            expect(created.docNumber).toBe('INV-2026-0001');
        });

        test('DEC-NUM-003: 年度の境目で連番は1から始まり（前の年度は記録した連番の続き）、既存の「年度なし」の番号は書き換えず、新しい番号と重ならない', async () => {
            await h.openFreshPage();
            await h.dbClear(['documents', 'doc_sequences']);
            await h.dbPut('app_settings', [{ id: 'number_format', value: { invoice: { prefix: 'INV', separator: '-', includeYear: false, digits: 4 } } }]);
            await h.dbPut('partners', [validPartner()]);
            const olds = Array.from({ length: 3 }, (_, i) => validDoc({
                id: `d-old-${i + 1}`, docType: 'invoice', docNumber: `INV-${String(i + 1).padStart(4, '0')}`, issueDate: '2025-06-01'
            }));
            await h.dbPut('documents', olds);
            await h.dbPut('doc_sequences', [{ id: 'invoice_2025', lastNumber: 3 }]);
            await h.reload();

            // 期首は4月（既定）。3/31 は 2025 年度、4/1 は 2026 年度。
            // 2025 年度は以前の版の「年度なし」の番号で連番 3 まで進んでいるので、その続き（4）から振る（同じ年度の番号を使い回さない）
            const saveOn = async (date, name) => {
                await h.openNewDoc('invoice', { name });
                await h.page.evaluate((d) => { document.getElementById('doc-issue-date').value = d; }, date);
                expect(await h.saveDoc()).toBe('保存しました');
                return (await h.docsOf('invoice')).find(d => d.lineItems[0].name === name).docNumber;
            };
            expect(await saveOn('2026-03-31', '年度末')).toBe('INV-2025-0004');
            expect(await saveOn('2026-04-01', '年度初め')).toBe('INV-2026-0001');
            expect(await saveOn('2026-04-02', '年度初めの次')).toBe('INV-2026-0002');
            expect(await saveOn('2026-03-30', '前の年度の続き')).toBe('INV-2025-0005');

            const docs = await h.docsOf('invoice');
            // 既存の「年度なし」の番号はそのまま
            for (const old of olds) expect(docs.find(d => d.id === old.id).docNumber).toBe(old.docNumber);
            const numbers = docs.map(d => d.docNumber);
            expect(new Set(numbers).size).toBe(numbers.length);
        });

        test('DEC-NUM-004: 区切りなしで、既存の「年度なし」の番号が新しい番号と同じ形でも重ならない', async () => {
            await h.openFreshPage();
            await h.dbClear(['documents', 'doc_sequences']);
            await h.dbPut('app_settings', [{ id: 'number_format', value: { invoice: { prefix: 'INV', separator: '', includeYear: false, digits: 4 } } }]);
            await h.dbPut('partners', [validPartner()]);
            // 年度なし・区切りなしで連番 20,260,001 まで振った番号は、2026 年度の 1 番と同じ文字列になる
            await h.dbPut('documents', [validDoc({ id: 'd-old', docType: 'invoice', docNumber: 'INV20260001', issueDate: '2025-06-01' })]);
            await h.reload();
            await h.openNewDoc('invoice', { name: '区切りなし' });
            await h.page.evaluate(() => { document.getElementById('doc-issue-date').value = '2026-05-01'; });
            expect(await h.saveDoc()).toBe('保存しました');
            const created = (await h.docsOf('invoice')).find(d => d.lineItems[0].name === '区切りなし');
            expect(created.docNumber).toBe('INV20260002');
        });
    });

    // ============================================================
    // P4: 以前に保存したクレジットカード払いの領収書の印紙の欄を、起動時に一度だけ直す
    // ============================================================
    describe('P4: クレジットカード払いの領収書の印紙の欄を一度だけ直す', () => {
        const MIGRATION_KEY = 'migration_credit_card_receipt_stamp';
        const oldReceipt = (over = {}) => validDoc({
            docType: 'receipt', paymentMethod: 'credit_card', purpose: '品代として',
            lineItems: [{ id: 'l1', sortOrder: 1, name: '機材', description: '', quantity: 1, unit: '式', unitPrice: 60000, taxRateType: 'standard', amount: 60000 }],
            taxSummary: { subtotal: 60000, taxDetails: [{ rateType: 'standard', rate: 0.1, taxableAmount: 60000, taxAmount: 6000 }], totalTax: 6000, total: 66000 },
            revenueStampRequired: true, revenueStampAmount: 200, updatedAt: '2026-01-10T00:00:00.000Z', ...over
        });
        /** 以前の版で保存した形の帳票を入れ、直した印を消す（まだ直していない端末を作る） */
        async function putOldData() {
            await h.dbClear(['documents', 'doc_sequences']);
            await h.dbPut('partners', [validPartner()]);
            await h.dbPut('documents', [
                oldReceipt({ id: 'r-card-1', docNumber: 'RC-2026-0001' }),
                oldReceipt({ id: 'r-card-2', docNumber: 'RC-2026-0002', revenueStampRequired: false, revenueStampAmount: 400 }),
                oldReceipt({ id: 'r-cash', docNumber: 'RC-2026-0003', paymentMethod: 'cash' }),
                oldReceipt({ id: 'r-card-done', docNumber: 'RC-2026-0004', revenueStampRequired: false, revenueStampAmount: 0 })
            ]);
            await h.dbDelete('app_settings', MIGRATION_KEY);
        }
        const byId = async () => Object.fromEntries((await h.dbAll('documents')).map(d => [d.id, d]));

        test('DEC-STP-001: 起動すると印紙の欄だけを直し、件数を一度だけ知らせる。2回目は何もしない', async () => {
            await h.openFreshPage();
            await putOldData();
            const before = await byId();
            await h.reload();
            await h.waitToast(/クレジットカード払いの領収書 2 件/);
            const after = await byId();
            for (const id of ['r-card-1', 'r-card-2']) {
                expect(after[id]).toEqual({ ...before[id], revenueStampRequired: false, revenueStampAmount: 0 });
            }
            // 現金払い・既に直っているものは変えない
            expect(after['r-cash']).toEqual(before['r-cash']);
            expect(after['r-card-done']).toEqual(before['r-card-done']);
            expect(await h.settingOf(MIGRATION_KEY)).toMatchObject({ fixed: 2 });

            // 2回目の起動: 知らせも書き換えも無い（直した後に古い形へ戻しても、印があるので触らない）
            await h.dbPut('documents', [before['r-card-1']]);
            await h.reload();
            await h.waitIdle();
            expect(await h.toastText()).not.toMatch(/印紙/);
            expect((await byId())['r-card-1']).toEqual(before['r-card-1']);
            expect(h.pageErrors).toEqual([]);
        });

        test('DEC-STP-002: 途中で書き込みに失敗したら何も変えず（印も残さず）、次の起動でやり直す', async () => {
            await h.openFreshPage({
                beforeLoad: (page) => page.evaluateOnNewDocument(() => {
                    // 2件目の帳票の書き込みで失敗させる（ブラウザの IndexedDB を差し替え、アプリには手を入れない）
                    if (localStorage.getItem('__failCursorUpdate') !== '1') return;
                    const original = IDBCursor.prototype.update;
                    let calls = 0;
                    IDBCursor.prototype.update = function (value) {
                        if (++calls === 2) throw new DOMException('テストで書き込みを失敗させる', 'DataError');
                        return original.call(this, value);
                    };
                })
            });
            await putOldData();
            const before = await byId();
            await h.page.evaluate(() => localStorage.setItem('__failCursorUpdate', '1'));
            await h.reload();
            await h.waitIdle();
            expect(await byId()).toEqual(before);
            expect(await h.settingOf(MIGRATION_KEY)).toBeUndefined();
            expect(await h.toastText()).not.toMatch(/印紙/);

            // 次の起動で（失敗が無ければ）直る
            await h.page.evaluate(() => localStorage.removeItem('__failCursorUpdate'));
            await h.reload();
            await h.waitToast(/クレジットカード払いの領収書 2 件/);
            const after = await byId();
            expect(after['r-card-1'].revenueStampAmount).toBe(0);
            expect(after['r-card-2'].revenueStampAmount).toBe(0);
            expect(await h.settingOf(MIGRATION_KEY)).toMatchObject({ fixed: 2 });
            expect(h.pageErrors).toEqual([]);
        });

        test('DEC-STP-004: 以前の版の書き出しを取り込んでも、クレジットカード払いの領収書の印紙の欄は今の規則になる', async () => {
            await h.openFreshPage();
            await h.dbPut('partners', [validPartner()]);
            await h.clickTab('settings');
            await h.resetToast();
            const file = h.writeTmp('old-export.json', {
                appName: 'pado', version: '1.0.0', partners: [], items: [],
                documents: [oldReceipt({ id: 'r-import', docNumber: 'RC-2026-0901' }), oldReceipt({ id: 'r-import-cash', docNumber: 'RC-2026-0902', paymentMethod: 'cash' })],
                settings: {}
            });
            const input = await h.page.$('#import-file');
            await input.uploadFile(file);
            await h.page.waitForFunction(() => document.getElementById('confirm-dialog').style.display === 'flex', { polling: 100 });
            await h.click('#btn-confirm-ok');
            await h.waitToast(/インポートが完了しました/);
            const docs = await byId();
            expect(docs['r-import']).toMatchObject({ revenueStampRequired: false, revenueStampAmount: 0, taxSummary: { total: 66000 } });
            expect(docs['r-import-cash']).toMatchObject({ revenueStampRequired: true, revenueStampAmount: 200 });
        });

        test('DEC-STP-005: 直した件数の知らせは、開発元のお知らせに上書きされず、閉じた後にお知らせが出る', async () => {
            await h.openFreshPage({ allowNotify: true });
            await putOldData();
            // お知らせは未読の状態にする（最初の起動で読んだ印を消す）
            await h.dbDelete('app_settings', 'notification_hash');
            await h.reload();
            await h.waitToast(/クレジットカード払いの領収書 2 件/);
            await h.waitIdle();
            expect(await h.toastText()).toMatch(/クレジットカード払いの領収書 2 件/);
            await h.click('#toast-close');
            await h.waitToast(/開発元からのお知らせがあります/);
        });

        test('DEC-STP-003: 直した領収書の印刷に印紙の欄が出ない', async () => {
            await h.openFreshPage();
            await putOldData();
            await h.reload();
            await h.waitToast(/クレジットカード払いの領収書 2 件/);
            await h.page.evaluate(() => printDocument('r-card-1'));
            const html = await h.page.$eval('#print-area', el => el.innerHTML);
            expect(html).not.toMatch(/収入印紙/);
        });
    });

    // ============================================================
    // P5: 起動時にデータベースを開けないときは、間をおいて自動でやり直す
    // ============================================================
    describe('P5: 起動時のデータベースのやり直し', () => {
        const RETRY_DELAYS = [500, 1000, 2000, 4000];
        const openWithFailures = (failures) => h.openFreshPage({
            waitApp: false,
            beforeLoad: async (page) => {
                await installManualClock(page, { minMs: 100 });
                await installFailingDbOpen(page, failures);
            }
        });
        const calls = () => h.page.evaluate(() => window.__dbOpen.calls);
        /** やり直しのタイマー（ms）が止まっているのを待ち、ms の 1 手前まで進めて開きにいかないことを確かめてから、残りを進める */
        async function stepRetry(ms) {
            await h.page.waitForFunction((d) => window.__clock.held().includes(d), { polling: 50 }, ms);
            const before = await calls();
            await h.page.evaluate((d) => window.__clock.advance(d - 1), ms);
            expect(await calls()).toBe(before);
            await h.page.evaluate(() => window.__clock.advance(1));
            await h.page.waitForFunction((n) => window.__dbOpen.calls === n, { polling: 50 }, before + 1);
        }

        test('DEC-DB-001: 2回失敗しても、0.5秒・1秒の間をおいてやり直し、3回目で開けたら通常どおり起動する', async () => {
            await openWithFailures(2);
            await h.page.waitForFunction(() => window.__dbOpen && window.__dbOpen.calls === 1, { polling: 50 });
            await stepRetry(RETRY_DELAYS[0]);
            await stepRetry(RETRY_DELAYS[1]);
            await h.waitReady();
            expect(await calls()).toBe(3);
            expect(await h.page.$eval('#toast', el => el.classList.contains('error') && el.style.display !== 'none')).toBe(false);
            await h.clickSubTab('estimate');
            expect(h.pageErrors).toEqual([]);
        });

        test('DEC-DB-002: 5回とも失敗したら「もう一度試す」付きのエラーを示し、押せばまた開きにいき、開けたら起動する', async () => {
            await openWithFailures(99);
            await h.page.waitForFunction(() => window.__dbOpen && window.__dbOpen.calls === 1, { polling: 50 });
            for (const ms of RETRY_DELAYS) await stepRetry(ms);
            await h.waitToast(/データベースの初期化に失敗しました: ストレージを使えません（テスト）/);
            expect(await calls()).toBe(5);
            expect(await h.page.$eval('#toast-action', el => !el.hidden && el.textContent)).toBe('もう一度試す');
            expect(await h.page.evaluate(() => document.body.dataset.appReady)).toBeUndefined();
            // ボタンが隠れずに押せる（閉じるボタンや文言に覆われていない）
            const onTop = await h.page.evaluate(() => {
                const b = document.getElementById('toast-action');
                const r = b.getBoundingClientRect();
                return r.width > 0 && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b;
            });
            expect(onTop).toBe(true);

            // まだ1回失敗する状態で押す → 0.5秒おいてやり直し、開けて起動する
            await h.page.evaluate(() => { window.__dbOpen.remaining = 1; });
            await h.click('#toast-action');
            await h.page.waitForFunction(() => window.__dbOpen.calls === 6, { polling: 50 });
            expect(await h.page.$eval('#toast', el => el.style.display)).toBe('none');
            await stepRetry(RETRY_DELAYS[0]);
            await h.waitReady();
            expect(await h.page.$eval('#toast-action', el => el.hidden)).toBe(true);
            await h.clickSubTab('estimate');
            expect(h.pageErrors).toEqual([]);
        });

        test('DEC-DB-003: 他のトーストには「もう一度試す」が出ない', async () => {
            await h.openFreshPage();
            await h.page.evaluate(() => showToast('ふつうのお知らせ', 'info'));
            expect(await h.page.$eval('#toast-action', el => el.hidden)).toBe(true);
        });
    });

    // ============================================================
    // P1: 「更新を確認」を確認中にもう一度押しても、先の確認の結果が後から表示を書き換えない
    // ============================================================
    describe('P1: 更新の確認の重なり', () => {
        /** ServiceWorkerRegistration.update を、テストが決めた順・結果で終わらせる（ブラウザの API を差し替え、アプリには手を入れない） */
        const holdUpdates = (page) => page.evaluateOnNewDocument(() => {
            window.__updates = [];
            ServiceWorkerRegistration.prototype.update = function () {
                return new Promise((resolve, reject) => window.__updates.push({ resolve: () => resolve(this), reject }));
            };
        });
        async function openSettingsWithHeldUpdates() {
            await h.openFreshPage({ beforeLoad: holdUpdates });
            // 最初の導入が終わり、Service Worker が受け持つまで待つ（確認の重なりだけを見る）
            await h.page.waitForFunction(async () => {
                const reg = await navigator.serviceWorker.getRegistration();
                return !!(reg && reg.active && !reg.installing && !reg.waiting && navigator.serviceWorker.controller);
            }, { polling: 100 });
            await h.clickTab('settings');
        }
        const status = () => h.page.$eval('#update-check-status', el => el.textContent);

        test('DEC-UPD-001: 確認中はボタンを押せず、押しても2回目の確認は始まらない。終われば押せる', async () => {
            await openSettingsWithHeldUpdates();
            await h.click('#check-update-btn');
            await h.page.waitForFunction(() => window.__updates.length === 1, { polling: 50 });
            expect(await status()).toBe('確認中...');
            expect(await h.page.$eval('#check-update-btn', el => el.disabled)).toBe(true);
            await h.click('#check-update-btn');
            expect(await h.page.evaluate(() => window.__updates.length)).toBe(1);
            await h.page.evaluate(() => window.__updates[0].resolve());
            await h.page.waitForFunction(() => document.getElementById('update-check-status').textContent === '最新バージョンです', { polling: 50 });
            expect(await h.page.$eval('#check-update-btn', el => el.disabled)).toBe(false);
        });

        test('DEC-UPD-002: 確認が重なっても、後から始めた確認の結果だけが表示に残る', async () => {
            await openSettingsWithHeldUpdates();
            // ボタンを使わずに2回始める（画面に戻ったときの確認などと重なった場合）
            await h.page.evaluate(() => { checkForUpdate(); checkForUpdate(); });
            await h.page.waitForFunction(() => window.__updates.length === 2, { polling: 50 });
            // 後の確認が先に終わり（最新）、先の確認が後で失敗する
            await h.page.evaluate(() => window.__updates[1].resolve());
            await h.page.waitForFunction(() => document.getElementById('update-check-status').textContent === '最新バージョンです', { polling: 50 });
            await h.page.evaluate(() => window.__updates[0].reject(new Error('先の確認の失敗')));
            await h.waitIdle();
            expect(await status()).toBe('最新バージョンです');
            expect(await h.page.$eval('#check-update-btn', el => el.disabled)).toBe(false);
        });
    });

    // ============================================================
    // P2: スマホ幅でトーストが画面上部の題名やタブにかぶらない
    // ============================================================
    describe('P2: トーストの位置', () => {
        const rectOf = (sel) => h.page.$eval(sel, el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; });
        const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        const LONG = '保存できませんでした: 取引先名を入力してください。金額は0以上で入力してください。発行日は正しい日付で入力してください';

        test('DEC-TST-003: 編集画面を開いていても、開発元のお知らせのトーストは押せばお知らせを開く', async () => {
            await h.openFreshPage({
                viewport: { width: 375, height: 667 },
                beforeLoad: (page) => page.evaluateOnNewDocument(() => {
                    window.__opened = [];
                    window.open = (url) => { window.__opened.push(String(url)); return null; };
                })
            });
            await h.openNewDoc('invoice');
            await h.page.evaluate(() => showNotificationToast('開発元からのお知らせがあります。タップして確認'));
            const hit = await h.page.evaluate(() => {
                const t = document.getElementById('toast-text').getBoundingClientRect();
                const el = document.elementFromPoint(t.left + 10, t.top + t.height / 2);
                el.click();
                return el.id;
            });
            expect(hit).toBe('toast-text');
            expect(await h.page.evaluate(() => window.__opened)).toEqual(['/notify.html']);
        });

        for (const [width, height] of [[375, 667], [360, 640], [320, 568], [768, 1024], [1280, 800]]) {
            test(`DEC-TST-001: ${width}px でトーストは画面の下側に出て、題名・タブ・トップへ戻るボタンにかぶらない`, async () => {
                await h.openFreshPage({ viewport: { width, height } });
                await h.clickSubTab('estimate');
                await h.page.evaluate((t) => showToast(t, 'error'), LONG);
                const toast = await rectOf('#toast');
                expect(toast.bottom).toBeLessThanOrEqual(height);
                expect(toast.top).toBeGreaterThan(height / 2);
                for (const sel of ['.app-header', '#main-tab-nav', '#doc-sub-tab-nav', '#scroll-top-btn']) {
                    expect({ sel, overlap: overlaps(toast, await rectOf(sel)) }).toEqual({ sel, overlap: false });
                }
                // 閉じるボタンは押せる（ほかの要素に覆われていない）
                const closable = await h.page.evaluate(() => {
                    const b = document.getElementById('toast-close');
                    const r = b.getBoundingClientRect();
                    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === b;
                });
                expect(closable).toBe(true);
            });

            test(`DEC-TST-002: ${width}px で帳票の編集画面を開いているとき、トーストは保存・キャンセルのボタンと見出しにかぶらない`, async () => {
                await h.openFreshPage({ viewport: { width, height } });
                await h.openNewDoc('invoice');
                await h.page.evaluate((t) => showToast(t, 'error'), LONG);
                const toast = await rectOf('#toast');
                for (const sel of ['#btn-save-doc', '#btn-cancel-doc', '#doc-editor-overlay .overlay-header']) {
                    expect({ sel, overlap: overlaps(toast, await rectOf(sel)) }).toEqual({ sel, overlap: false });
                }
                // 編集画面の欄にかぶっていても、押す操作は下の欄へ通る（閉じるボタンは押せる）
                const passThrough = await h.page.evaluate(() => {
                    const t = document.getElementById('toast').getBoundingClientRect();
                    const x = t.left + 20;
                    const y = t.top + t.height / 2;
                    const hit = document.elementFromPoint(x, y);
                    const c = document.getElementById('toast-close').getBoundingClientRect();
                    return { hitToast: !!hit.closest('#toast'), closeOnTop: document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2).id };
                });
                expect(passThrough).toEqual({ hitToast: false, closeOnTop: 'toast-close' });
                // 3秒で消える成功の知らせは、閉じるボタンも下の欄へ通す
                await h.page.evaluate(() => showToast('保存しました', 'success'));
                const successClose = await h.page.evaluate(() => {
                    const c = document.getElementById('toast-close').getBoundingClientRect();
                    return !!document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2).closest('#toast');
                });
                expect(successClose).toBe(false);
                await h.page.evaluate((t) => showToast(t, 'error'), LONG);
                // 編集画面を閉じると、トーストは画面の下端へ戻る
                await h.click('#btn-close-doc-editor');
                await h.page.waitForFunction(() => getComputedStyle(document.getElementById('doc-editor-overlay')).display === 'none', { polling: 50 });
                await h.page.waitForFunction(() => document.getElementById('toast').getBoundingClientRect().bottom > window.innerHeight - 40, { polling: 50 });
            });
        }

        // 下に固定したトーストは、一覧を一番下まで送ったとき最後の帳票の操作ボタン（詳細〜削除）に重なり、押せなかった
        // （幅 375px・初めて開いた端末のお知らせ・サンプルの読み込みの知らせは自動で消えない。2026-12-08）。
        // トーストが出ている間だけ、その高さぶんの余白を一番下に足す
        for (const [width, height] of [[375, 667], [320, 568]]) {
            test(`DEC-TST-004: ${width}px で一覧を一番下まで送っても、最後の帳票の操作ボタンがトーストに隠れず押せる。トーストを閉じれば余白は戻る`, async () => {
                await h.openFreshPage({ viewport: { width, height } });
                await h.clickSubTab('estimate');
                await h.page.waitForFunction(() => document.querySelectorAll('#doc-list .doc-card').length >= 2, { polling: 100 });
                const noToastHeight = await h.page.evaluate(() => {
                    document.getElementById('toast').style.display = 'none';
                    return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(document.documentElement.scrollHeight))));
                });
                /** 一番下まで送り、最後の帳票の操作ボタンのうち、真ん中がほかの要素（トースト）に当たるもの */
                const blockedAtBottom = () => h.page.evaluate(() => new Promise((resolve) => {
                    const frames = (fn) => requestAnimationFrame(() => requestAnimationFrame(fn));
                    // トーストを出した後の描き直し（余白が付く）を待ってから送る。利用者が送るのも出た後
                    frames(() => {
                        window.scrollTo(0, document.documentElement.scrollHeight);
                        frames(() => {
                        const cards = document.querySelectorAll('#doc-list .doc-card');
                        const buttons = [...cards[cards.length - 1].querySelectorAll('.doc-card-actions button')];
                        resolve({
                            buttons: buttons.length,
                            blocked: buttons.filter((b) => {
                                const r = b.getBoundingClientRect();
                                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                                return !hit || !(hit === b || b.contains(hit));
                            }).map(b => b.textContent.trim()),
                            scroll: { y: window.scrollY, h: document.documentElement.scrollHeight, padding: getComputedStyle(document.body).paddingBottom }
                        });
                        });
                    });
                }));
                // 開発元のお知らせ（押すとお知らせを開く・2行）と、長いエラー（3行）のどちらでも
                for (const show of [
                    () => showNotificationToast('開発元からのお知らせがあります。タップして確認'),
                    (t) => showToast(t, 'error')
                ]) {
                    await h.page.evaluate(show, LONG);
                    const result = await blockedAtBottom();
                    expect(result.buttons).toBeGreaterThanOrEqual(5);
                    expect({ blocked: result.blocked, scroll: result.scroll }).toEqual({ blocked: [], scroll: result.scroll });
                }
                // 閉じると足した余白は消える
                await h.click('#toast-close');
                await h.page.waitForFunction((hgt) => document.documentElement.scrollHeight === hgt, { polling: 50, timeout: 5000 }, noToastHeight);
                expect(h.pageErrors).toEqual([]);
            });
        }
    });

    // ============================================================
    // 窓（.overlay）と、上に固定した版の表示・トップへ戻るボタンの重なり（2026-12-08）
    // smrm では版の表示（z-index 9999）が窓の上に重なって見えた。pado の版の表示も 9999 で、窓（200）より上にあった
    // ============================================================
    describe('窓と上に固定した部品の重なり', () => {
        /**
         * DOM にある窓を1つずつ開き（is-hidden を外し display を flex に）、版の表示・トップへ戻るボタンの真ん中と、
         * 窓の中身の左上・右上の角（内側6px）を elementFromPoint で当てる。窓の外の要素に当たった点を返す
         */
        const overlayCornerHits = () => h.page.evaluate(() => {
            const name = (el) => el ? (el.id ? `#${el.id}` : (el.className || el.tagName)) : 'null';
            const center = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
            const result = {};
            for (const overlay of document.querySelectorAll('.overlay')) {
                // 開き方は画面によって class（is-hidden）と style.display の2通りがあるので、両方を開いた形にする
                const wasHidden = overlay.classList.contains('is-hidden');
                const display = overlay.style.display;
                overlay.classList.remove('is-hidden');
                overlay.style.display = 'flex';
                const content = overlay.querySelector('.overlay-content');
                const r = content.getBoundingClientRect();
                const points = {
                    版の表示: center(document.getElementById('app-info-display')),
                    トップへ戻る: center(document.getElementById('scroll-top-btn')),
                    左上の角: [r.left + 6, r.top + 6],
                    右上の角: [r.right - 6, r.top + 6]
                };
                result[overlay.id] = Object.entries(points)
                    .map(([label, [x, y]]) => [label, document.elementFromPoint(x, y)])
                    .filter(([, hit]) => !hit || !overlay.contains(hit))
                    .map(([label, hit]) => `${label} → ${name(hit)}`);
                if (wasHidden) overlay.classList.add('is-hidden');
                overlay.style.display = display;
            }
            return result;
        });

        for (const [width, height] of [[375, 667], [1280, 800]]) {
            test(`DEC-OVL-001: ${width}px でどの窓を開いても、版の表示とトップへ戻るボタンは窓の上に出ず、窓の中身の左上・右上は窓の中の要素に当たる。窓が無いときは2つとも題名の帯の上に出る`, async () => {
                await h.openFreshPage({ viewport: { width, height } });
                await h.page.waitForFunction(() => (document.getElementById('app-info-display').textContent || '').startsWith('Build:'), { polling: 100 });
                // 版の表示は押せない（pointer-events: none）ので当てても素通りする。描く順を当てで見るため、この試験の間だけ当たるようにする
                await h.page.evaluate(() => { document.getElementById('app-info-display').style.pointerEvents = 'auto'; });
                expect(await h.page.evaluate(() => ['app-info-display', 'scroll-top-btn'].map((id) => {
                    const el = document.getElementById(id);
                    const r = el.getBoundingClientRect();
                    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                    return [id, hit === el || el.contains(hit) ? 'その要素' : (hit ? (hit.id || hit.className || hit.tagName) : 'null')];
                }))).toEqual([['app-info-display', 'その要素'], ['scroll-top-btn', 'その要素']]);
                const ids = await h.page.evaluate(() => [...document.querySelectorAll('.overlay')].map(o => o.id));
                expect(ids).toEqual(expect.arrayContaining(['doc-editor-overlay', 'doc-detail-overlay', 'partner-detail-overlay',
                    'item-detail-overlay', 'partner-form-overlay', 'item-form-overlay', 'confirm-dialog']));
                expect(await overlayCornerHits()).toEqual(Object.fromEntries(ids.map(id => [id, []])));
                // 実際の操作で開いた帳票の編集画面でも同じ
                await h.openNewDoc('invoice', { name: '重なりの確かめ' });
                expect(await h.page.evaluate(() => {
                    const overlay = document.getElementById('doc-editor-overlay');
                    const r = overlay.querySelector('.overlay-content').getBoundingClientRect();
                    const c = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; };
                    return [[r.left + 6, r.top + 6], [r.right - 6, r.top + 6], c('app-info-display'), c('scroll-top-btn')]
                        .map(([x, y]) => overlay.contains(document.elementFromPoint(x, y)));
                })).toEqual([true, true, true, true]);
                expect(h.pageErrors).toEqual([]);
            });
        }
    });
});
