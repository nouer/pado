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
});
