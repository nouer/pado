/**
 * decisions.e2e.test.js - 依頼者の決定による仕様の変更と、その周りの不具合の E2E（2026-12-07 第3回）
 * 各テストは新しいブラウザコンテキスト（IndexedDB・Service Worker が空）で動かし、データは自分で用意する。
 *
 * 仕様トレーサビリティ: docs/test_specification.md（3.13 依頼者の決定）
 */
const { createHarness, validPartner, validDoc } = require('../tools/e2e_helpers');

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
});
