/**
 * pado.calc.test.js - Pado 計算・ロジックモジュール ユニットテスト
 *
 * 仕様トレーサビリティ: docs/test_specification.md
 * テストIDはtest名に含まれ、`npm test -- --verbose` で対応確認可能
 * 例: "UT-TAX-001: 10%・切り捨て"
 */

const {
    calcLineAmount,
    applyRounding,
    calculateTaxSummary,
    DEFAULT_DOC_PREFIXES,
    getFiscalYear,
    generateDocNumber,
    generatePartnerCode,
    generateItemCode,
    REVENUE_STAMP_TABLE,
    isRevenueStampRequired,
    getRevenueStampAmount,
    validateItem,
    validatePartner,
    validateInvoiceRegNumber,
    validateDocument,
    validateImportData,
    formatDateJapanese,
    formatDate,
    endOfMonth,
    addDays,
    formatCurrency,
    formatYen,
    escapeHtml,
    DOC_TYPE_LABELS,
    CONVERSION_RULES,
    buildConvertedDocument,
    formatSealText,
    checkImportFileSize,
    parseDateOnly,
    isValidDateString,
    formatLocalDate,
    resolveTaxSettings,
    rebuildDocSequences,
    normalizeDisplaySettings,
    DOC_STATUS_LABELS,
    SELECTABLE_DOC_STATUSES,
    MAX_DOC_SEQUENCE,
    nextDocSequenceNumber,
    docNumberBase,
    fixCreditCardReceiptStamp,
} = require('./pado.calc.js');

// ============================================================
// 3-1. 税額計算
// ============================================================
describe('calcLineAmount', () => {
    test('数量×単価を計算する', () => {
        expect(calcLineAmount(3, 1000)).toBe(3000);
    });
    test('小数点以下を切り捨てる', () => {
        expect(calcLineAmount(3, 333)).toBe(999);
    });
    test('0を含む計算', () => {
        expect(calcLineAmount(0, 1000)).toBe(0);
        expect(calcLineAmount(5, 0)).toBe(0);
    });
});

describe('applyRounding', () => {
    test('切り捨て', () => {
        expect(applyRounding(1.9, 'floor')).toBe(1);
        expect(applyRounding(1.1, 'floor')).toBe(1);
    });
    test('四捨五入', () => {
        expect(applyRounding(1.5, 'round')).toBe(2);
        expect(applyRounding(1.4, 'round')).toBe(1);
    });
    test('切り上げ', () => {
        expect(applyRounding(1.1, 'ceil')).toBe(2);
        expect(applyRounding(1.0, 'ceil')).toBe(1);
    });
    test('デフォルトは切り捨て', () => {
        expect(applyRounding(1.9, 'unknown')).toBe(1);
    });
});

// ============================================================
// 消費税計算 - 明細行ごと (UT-TAX-001〜010)
// ============================================================
describe('消費税計算 - 明細行ごと (UT-TAX)', () => {
    test.each([
        ['UT-TAX-001', 999, 'standard', 'floor', 99],
        ['UT-TAX-002', 999, 'standard', 'round', 100],
        ['UT-TAX-003', 999, 'standard', 'ceil', 100],
        ['UT-TAX-004', 999, 'reduced', 'floor', 79],
        ['UT-TAX-005', 999, 'reduced', 'round', 80],
        ['UT-TAX-006', 999, 'reduced', 'ceil', 80],
        ['UT-TAX-007', 10000, 'exempt', 'floor', 0],
        ['UT-TAX-008', 0, 'standard', 'floor', 0],
        ['UT-TAX-009', 1000, 'standard', 'floor', 100],
        ['UT-TAX-010', 1000, 'reduced', 'floor', 80],
    ])('%s: amount=%d, rate=%s, rounding=%s → tax=%d', (id, amount, rate, rounding, expected) => {
        const lines = [{ quantity: 1, unitPrice: amount, taxRateType: rate }];
        const settings = {
            standardRate: 0.1,
            reducedRate: 0.08,
            roundingMethod: rounding,
            calcMethod: 'per_line'
        };
        const result = calculateTaxSummary(lines, settings);
        expect(result.totalTax).toBe(expected);
    });
});

// ============================================================
// 帳票合計計算 (UT-TOTAL-001〜008)
// ============================================================
describe('帳票合計計算 (UT-TOTAL)', () => {
    const defaultPerLine = {
        standardRate: 0.1,
        reducedRate: 0.08,
        roundingMethod: 'floor',
        calcMethod: 'per_line'
    };
    const defaultPerTotal = {
        standardRate: 0.1,
        reducedRate: 0.08,
        roundingMethod: 'floor',
        calcMethod: 'per_total'
    };

    test('UT-TOTAL-001: 10%のみ単一行', () => {
        const lines = [{ quantity: 1, unitPrice: 10000, taxRateType: 'standard' }];
        const result = calculateTaxSummary(lines, defaultPerLine);
        expect(result.subtotal).toBe(10000);
        const std = result.taxDetails.find(d => d.rateType === 'standard');
        expect(std.taxAmount).toBe(1000);
        expect(result.total).toBe(11000);
    });

    test('UT-TOTAL-002: 8%のみ単一行', () => {
        const lines = [{ quantity: 1, unitPrice: 10000, taxRateType: 'reduced' }];
        const result = calculateTaxSummary(lines, defaultPerLine);
        expect(result.subtotal).toBe(10000);
        const red = result.taxDetails.find(d => d.rateType === 'reduced');
        expect(red.taxAmount).toBe(800);
        expect(result.total).toBe(10800);
    });

    test('UT-TOTAL-003: 混合税率', () => {
        const lines = [
            { quantity: 1, unitPrice: 300000, taxRateType: 'standard' },
            { quantity: 10, unitPrice: 150, taxRateType: 'reduced' }
        ];
        const result = calculateTaxSummary(lines, defaultPerLine);
        expect(result.subtotal).toBe(301500);
        const std = result.taxDetails.find(d => d.rateType === 'standard');
        const red = result.taxDetails.find(d => d.rateType === 'reduced');
        expect(std.taxAmount).toBe(30000);
        expect(red.taxAmount).toBe(120);
        expect(result.total).toBe(331620);
    });

    test('UT-TOTAL-004: 対象外含む', () => {
        const lines = [
            { quantity: 1, unitPrice: 5000, taxRateType: 'standard' },
            { quantity: 1, unitPrice: 3000, taxRateType: 'exempt' }
        ];
        const result = calculateTaxSummary(lines, defaultPerLine);
        expect(result.subtotal).toBe(8000);
        const std = result.taxDetails.find(d => d.rateType === 'standard');
        expect(std.taxAmount).toBe(500);
        const exempt = result.taxDetails.find(d => d.rateType === 'exempt');
        expect(exempt.taxableAmount).toBe(3000);
        expect(result.total).toBe(8500);
    });

    test('UT-TOTAL-005: 端数あり(行ごと) 3×999', () => {
        const lines = [
            { quantity: 1, unitPrice: 999, taxRateType: 'standard' },
            { quantity: 1, unitPrice: 999, taxRateType: 'standard' },
            { quantity: 1, unitPrice: 999, taxRateType: 'standard' }
        ];
        const result = calculateTaxSummary(lines, defaultPerLine);
        expect(result.subtotal).toBe(2997);
        // 999 * 0.1 = 99.9 → floor → 99 × 3 = 297
        expect(result.totalTax).toBe(297);
        expect(result.total).toBe(3294);
    });

    test('UT-TOTAL-006: 空の明細行', () => {
        const result = calculateTaxSummary([], defaultPerLine);
        expect(result.subtotal).toBe(0);
        expect(result.totalTax).toBe(0);
        expect(result.total).toBe(0);
    });

    test('UT-TOTAL-007: 端数あり(合計) 3×999', () => {
        const lines = [
            { quantity: 1, unitPrice: 999, taxRateType: 'standard' },
            { quantity: 1, unitPrice: 999, taxRateType: 'standard' },
            { quantity: 1, unitPrice: 999, taxRateType: 'standard' }
        ];
        const result = calculateTaxSummary(lines, defaultPerTotal);
        expect(result.subtotal).toBe(2997);
        // 2997 * 0.1 = 299.7 → floor → 299
        expect(result.totalTax).toBe(299);
        expect(result.total).toBe(3296);
    });

    test('UT-TOTAL-008: 混合税率(合計)', () => {
        const lines = [
            { quantity: 1, unitPrice: 300000, taxRateType: 'standard' },
            { quantity: 10, unitPrice: 150, taxRateType: 'reduced' }
        ];
        const result = calculateTaxSummary(lines, defaultPerTotal);
        expect(result.subtotal).toBe(301500);
        const std = result.taxDetails.find(d => d.rateType === 'standard');
        const red = result.taxDetails.find(d => d.rateType === 'reduced');
        expect(std.taxAmount).toBe(30000);
        expect(red.taxAmount).toBe(120);
        expect(result.total).toBe(331620);
    });
});

describe('calculateTaxSummary - 追加', () => {
    const defaultSettings = {
        standardRate: 0.1,
        reducedRate: 0.08,
        roundingMethod: 'floor',
        calcMethod: 'per_total'
    };

    test('事前計算されたamountを使用', () => {
        const lines = [
            { quantity: 1, unitPrice: 1000, taxRateType: 'standard', amount: 5000 }
        ];
        const result = calculateTaxSummary(lines, defaultSettings);
        expect(result.subtotal).toBe(5000);
    });

    test('端数処理: 切り上げ', () => {
        const settings = { ...defaultSettings, roundingMethod: 'ceil' };
        const lines = [
            { quantity: 1, unitPrice: 333, taxRateType: 'standard' }
        ];
        const result = calculateTaxSummary(lines, settings);
        // 333 * 0.1 = 33.3 → ceil → 34
        expect(result.totalTax).toBe(34);
    });
});

// ============================================================
// 3-2. 帳票番号 (UT-DN-001〜010)
// ============================================================
describe('getFiscalYear', () => {
    test('4月開始の場合（一般的な日本の会計年度）', () => {
        expect(getFiscalYear('2026-04-01', 4)).toBe(2026);
        expect(getFiscalYear('2026-03-31', 4)).toBe(2025);
        expect(getFiscalYear('2026-12-31', 4)).toBe(2026);
    });
    test('1月開始の場合', () => {
        expect(getFiscalYear('2026-01-01', 1)).toBe(2026);
        expect(getFiscalYear('2026-12-31', 1)).toBe(2026);
    });
    test('10月開始の場合', () => {
        expect(getFiscalYear('2026-10-01', 10)).toBe(2026);
        expect(getFiscalYear('2026-09-30', 10)).toBe(2025);
    });
});

describe('帳票番号生成 (UT-DN)', () => {
    test('UT-DN-001: 請求書初回', () => {
        const result = generateDocNumber('invoice', 0, {}, 2026);
        expect(result.docNumber).toBe('INV-2026-0001');
        expect(result.nextNumber).toBe(1);
    });

    test('UT-DN-002: 請求書2件目', () => {
        const result = generateDocNumber('invoice', 1, {}, 2026);
        expect(result.docNumber).toBe('INV-2026-0002');
        expect(result.nextNumber).toBe(2);
    });

    test('UT-DN-003: 見積書初回', () => {
        const result = generateDocNumber('estimate', 0, {}, 2026);
        expect(result.docNumber).toBe('QT-2026-0001');
    });

    test('UT-DN-004: 発注書', () => {
        const result = generateDocNumber('purchase_order', 0, {}, 2026);
        expect(result.docNumber).toBe('PO-2026-0001');
    });

    test('UT-DN-005: 納品書', () => {
        const result = generateDocNumber('delivery_note', 0, {}, 2026);
        expect(result.docNumber).toBe('DN-2026-0001');
    });

    test('UT-DN-006: 売上伝票', () => {
        const result = generateDocNumber('sales_slip', 0, {}, 2026);
        expect(result.docNumber).toBe('SS-2026-0001');
    });

    test('UT-DN-007: 仕入伝票', () => {
        const result = generateDocNumber('purchase_slip', 0, {}, 2026);
        expect(result.docNumber).toBe('PS-2026-0001');
    });

    test('UT-DN-008: 領収書', () => {
        const result = generateDocNumber('receipt', 0, {}, 2026);
        expect(result.docNumber).toBe('RC-2026-0001');
    });

    test('UT-DN-009: 連番100', () => {
        const result = generateDocNumber('invoice', 99, {}, 2026);
        expect(result.docNumber).toBe('INV-2026-0100');
    });

    test('UT-DN-010: 上限超過', () => {
        // generateDocNumber自体はthrowしないが、9999+1=10000で5桁になる
        const result = generateDocNumber('invoice', 9999, {}, 2026);
        expect(result.docNumber).toBe('INV-2026-10000');
    });

    test('カスタムフォーマット', () => {
        const fmt = { prefix: 'Q', separator: '_', includeYear: true, digits: 6 };
        const result = generateDocNumber('estimate', 0, fmt, 2026);
        expect(result.docNumber).toBe('Q_2026_000001');
    });

    test('保存済みの設定が「年度を含めない」でも年度を含める（2026-12-07 依頼者の決定）', () => {
        const fmt = { prefix: 'RC', separator: '-', includeYear: false, digits: 4 };
        const result = generateDocNumber('receipt', 42, fmt, 2026);
        expect(result.docNumber).toBe('RC-2026-0043');
        expect(docNumberBase('receipt', fmt, 2026)).toBe('RC-2026-');
    });

    test('デフォルトプレフィックス確認', () => {
        expect(DEFAULT_DOC_PREFIXES.estimate).toBe('QT');
        expect(DEFAULT_DOC_PREFIXES.purchase_order).toBe('PO');
        expect(DEFAULT_DOC_PREFIXES.invoice).toBe('INV');
        expect(DEFAULT_DOC_PREFIXES.delivery_note).toBe('DN');
        expect(DEFAULT_DOC_PREFIXES.sales_slip).toBe('SS');
        expect(DEFAULT_DOC_PREFIXES.purchase_slip).toBe('PS');
        expect(DEFAULT_DOC_PREFIXES.receipt).toBe('RC');
    });
});

// ============================================================
// 3-3. 収入印紙 (UT-ST-001〜018)
// ============================================================
describe('収入印紙税額判定 (UT-ST)', () => {
    // 国税庁 No.7141 印紙税額の一覧表（第17号文書・売上代金の受取書。令和8年4月1日現在）の全段の境界
    test.each([
        ['UT-ST-001', 30000, false, 0],
        ['UT-ST-002', 49999, false, 0],
        ['UT-ST-003', 50000, true, 200],
        ['UT-ST-004', 500000, true, 200],
        ['UT-ST-005', 1000000, true, 200],
        ['UT-ST-006', 1000001, true, 400],
        ['UT-ST-007', 2000000, true, 400],
        ['UT-ST-008', 2000001, true, 600],
        ['UT-ST-009', 3000001, true, 1000],
        ['UT-ST-010', 5000001, true, 2000],
        ['UT-ST-011', 10000001, true, 4000],
        ['UT-ST-012', 30000001, true, 10000],
        ['UT-ST-013', 50000001, true, 20000],
        ['UT-ST-014', 100000001, true, 40000],
        ['UT-ST-015', 200000001, true, 60000],
        ['UT-ST-016', 300000001, true, 100000],
        ['UT-ST-017', 500000001, true, 150000],
        ['UT-ST-018', 0, false, 0],
        ['UT-ST-019', 3000000, true, 600],
        ['UT-ST-020', 5000000, true, 1000],
        ['UT-ST-021', 10000000, true, 2000],
        ['UT-ST-022', 20000000, true, 4000],
        ['UT-ST-023', 20000001, true, 6000],
        ['UT-ST-024', 30000000, true, 6000],
        ['UT-ST-025', 50000000, true, 10000],
        ['UT-ST-026', 100000000, true, 20000],
        ['UT-ST-027', 200000000, true, 40000],
        ['UT-ST-028', 300000000, true, 60000],
        ['UT-ST-029', 500000000, true, 100000],
        ['UT-ST-030', 1000000000, true, 150000],
        ['UT-ST-031', 1000000001, true, 200000],
    ])('%s: 金額=%d → required=%s, amount=%d', (id, amount, expectedRequired, expectedAmount) => {
        expect(isRevenueStampRequired(amount)).toBe(expectedRequired);
        expect(getRevenueStampAmount(amount)).toBe(expectedAmount);
    });

    test('UT-ST-032: クレジットカード払いの領収書は金額にかかわらず印紙不要', () => {
        expect(isRevenueStampRequired(60000, 'credit_card')).toBe(false);
        expect(getRevenueStampAmount(60000, 'credit_card')).toBe(0);
        expect(isRevenueStampRequired(60000, 'cash')).toBe(true);
        expect(getRevenueStampAmount(60000, 'bank_transfer')).toBe(200);
    });
});

// ============================================================
// 3-4a. 取引先コード生成 (UT-PC-001〜006)
// ============================================================
describe('取引先コード生成 (UT-PC)', () => {
    test('UT-PC-001: 取引先なし（初回）', () => {
        expect(generatePartnerCode([])).toBe('P0001');
    });

    test('UT-PC-002: 既存あり', () => {
        expect(generatePartnerCode(['P0001', 'P0002'])).toBe('P0003');
    });

    test('UT-PC-003: 飛び番あり', () => {
        expect(generatePartnerCode(['P0001', 'P0003'])).toBe('P0004');
    });

    test('UT-PC-004: null入力', () => {
        expect(generatePartnerCode(null)).toBe('P0001');
    });

    test('UT-PC-005: 不正コード混在', () => {
        expect(generatePartnerCode(['P0001', 'INVALID', 'P0005'])).toBe('P0006');
    });

    test('UT-PC-006: 上限超過', () => {
        expect(() => generatePartnerCode(['P9999'])).toThrow('取引先コードが上限に達しました');
    });
});

// ============================================================
// 3-4b. 品目コード生成 (UT-IC-001〜004)
// ============================================================
describe('品目コード生成 (UT-IC)', () => {
    test('UT-IC-001: 品目なし（初回）', () => {
        expect(generateItemCode([])).toBe('I0001');
    });

    test('UT-IC-002: 既存あり', () => {
        expect(generateItemCode(['I0001', 'I0002'])).toBe('I0003');
    });

    test('UT-IC-003: null入力', () => {
        expect(generateItemCode(null)).toBe('I0001');
    });

    test('UT-IC-004: 上限超過', () => {
        expect(() => generateItemCode(['I9999'])).toThrow('品目コードが上限に達しました');
    });
});

// ============================================================
// 3-5a. 取引先バリデーション (UT-VP-001〜010)
// ============================================================
describe('取引先バリデーション (UT-VP)', () => {
    test('UT-VP-001: 正常な入力（必須のみ）', () => {
        const result = validatePartner({ name: '株式会社テスト', partnerType: 'customer' });
        expect(result.valid).toBe(true);
        expect(result.errors).toHaveLength(0);
    });

    test('UT-VP-002: 取引先名が空', () => {
        const result = validatePartner({ name: '', partnerType: 'customer' });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('取引先名は必須です');
    });

    test('UT-VP-003: 取引先名が100文字超', () => {
        const result = validatePartner({ name: 'あ'.repeat(101), partnerType: 'customer' });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('取引先名は100文字以内にしてください');
    });

    test('UT-VP-004: 取引先区分が不正', () => {
        const result = validatePartner({ name: 'テスト', partnerType: 'invalid' });
        expect(result.valid).toBe(false);
    });

    test('UT-VP-005: ふりがなにカタカナ', () => {
        const result = validatePartner({ name: 'テスト', partnerType: 'customer', nameKana: 'テスト' });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('ふりがなはひらがなで入力してください');
    });

    test('UT-VP-006: ふりがなにひらがな', () => {
        const result = validatePartner({ name: 'テスト', partnerType: 'customer', nameKana: 'てすと' });
        expect(result.valid).toBe(true);
    });

    test('UT-VP-007: 電話番号不正', () => {
        const result = validatePartner({ name: 'テスト', partnerType: 'customer', phone: 'abc' });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('電話番号の形式が正しくありません');
    });

    test('UT-VP-008: 登録番号正常', () => {
        const result = validatePartner({ name: 'テスト', partnerType: 'customer', invoiceRegNumber: 'T1234567890123' });
        expect(result.valid).toBe(true);
    });

    test('UT-VP-009: 登録番号不正（桁数不足）', () => {
        const result = validatePartner({ name: 'テスト', partnerType: 'customer', invoiceRegNumber: 'T123' });
        expect(result.valid).toBe(false);
    });

    test('UT-VP-010: 登録番号不正（Tなし）', () => {
        const result = validatePartner({ name: 'テスト', partnerType: 'customer', invoiceRegNumber: '1234567890123' });
        expect(result.valid).toBe(false);
    });

    test('不正なメールアドレス', () => {
        const result = validatePartner({ name: 'テスト', partnerType: 'customer', email: 'invalid' });
        expect(result.valid).toBe(false);
    });

    test('不正な郵便番号', () => {
        const result = validatePartner({ name: 'テスト', partnerType: 'customer', zipCode: '12345' });
        expect(result.valid).toBe(false);
    });
});

// ============================================================
// 3-5b. 品目バリデーション (UT-VI-001〜005)
// ============================================================
describe('品目バリデーション (UT-VI)', () => {
    test('UT-VI-001: 正常な入力', () => {
        const result = validateItem({ name: 'テスト品目', taxRateType: 'standard' });
        expect(result.valid).toBe(true);
    });

    test('UT-VI-002: 品目名が空', () => {
        const result = validateItem({ name: '', taxRateType: 'standard' });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('品目名は必須です');
    });

    test('UT-VI-003: 税区分が不正', () => {
        const result = validateItem({ name: 'テスト', taxRateType: 'invalid' });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('税区分が不正です');
    });

    test('UT-VI-004: デフォルト単価が負', () => {
        const result = validateItem({ name: 'テスト', taxRateType: 'standard', defaultUnitPrice: -1 });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('デフォルト単価は0以上にしてください');
    });

    test('UT-VI-005: デフォルト単価が小数', () => {
        const result = validateItem({ name: 'テスト', taxRateType: 'standard', defaultUnitPrice: 100.5 });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('デフォルト単価は整数にしてください');
    });
});

// ============================================================
// 3-5c. インボイス登録番号バリデーション (UT-INV-001〜008)
// ============================================================
describe('インボイス登録番号バリデーション (UT-INV)', () => {
    test('UT-INV-001: 正常な番号', () => {
        expect(validateInvoiceRegNumber('T1234567890123').valid).toBe(true);
    });

    test('UT-INV-002: 空文字（任意）', () => {
        expect(validateInvoiceRegNumber('').valid).toBe(true);
    });

    test('UT-INV-003: null（任意）', () => {
        expect(validateInvoiceRegNumber(null).valid).toBe(true);
    });

    test('UT-INV-004: Tなし', () => {
        expect(validateInvoiceRegNumber('1234567890123').valid).toBe(false);
    });

    test('UT-INV-005: 桁数不足', () => {
        expect(validateInvoiceRegNumber('T123456789012').valid).toBe(false);
    });

    test('UT-INV-006: 桁数超過', () => {
        expect(validateInvoiceRegNumber('T12345678901234').valid).toBe(false);
    });

    test('UT-INV-007: 英字混入', () => {
        expect(validateInvoiceRegNumber('T123456789012A').valid).toBe(false);
    });

    test('UT-INV-008: 小文字t', () => {
        expect(validateInvoiceRegNumber('t1234567890123').valid).toBe(false);
    });
});

// ============================================================
// 3-5d. 帳票バリデーション (UT-VD-001〜006)
// ============================================================
describe('帳票バリデーション (UT-VD)', () => {
    const baseDoc = {
        docType: 'estimate',
        issueDate: '2026-03-03',
        partnerId: 'p1',
        lineItems: [{ name: 'テスト品目', quantity: 1, unitPrice: 1000 }],
        validUntil: '2026-04-03'
    };

    test('UT-VD-001: 正常な入力', () => {
        expect(validateDocument(baseDoc).valid).toBe(true);
    });

    test('UT-VD-002: 取引先未選択でも保存可能', () => {
        expect(validateDocument({ ...baseDoc, partnerId: '', partnerSnapshot: null }).valid).toBe(true);
    });

    test('UT-VD-003: 発行日未入力でも保存可能', () => {
        expect(validateDocument({ ...baseDoc, issueDate: '' }).valid).toBe(true);
    });

    test('UT-VD-004: 明細行が空', () => {
        const result = validateDocument({ ...baseDoc, lineItems: [] });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('明細を1行以上入力してください');
    });

    test('UT-VD-005: ステータスが不正', () => {
        const result = validateDocument({ ...baseDoc, status: 'invalid' });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('ステータスが不正です');
    });

    test('UT-VD-006: 備考が2000文字超', () => {
        const result = validateDocument({ ...baseDoc, notes: 'あ'.repeat(2001) });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('備考は2000文字以内にしてください');
    });

    test('帳票種別なし', () => {
        expect(validateDocument({ ...baseDoc, docType: '' }).valid).toBe(false);
    });

    test('明細なし（領収書はOK）', () => {
        const receiptDoc = { ...baseDoc, docType: 'receipt', lineItems: [], receiptOf: 'お食事代' };
        expect(validateDocument(receiptDoc).valid).toBe(true);
    });

    test('見積書の有効期限なしでも保存可能', () => {
        expect(validateDocument({ ...baseDoc, validUntil: '' }).valid).toBe(true);
    });

    test('請求書の支払期限なしでも保存可能', () => {
        const invoiceDoc = { ...baseDoc, docType: 'invoice', dueDate: '' };
        expect(validateDocument(invoiceDoc).valid).toBe(true);
    });

    test('領収書の但し書きなしでも保存可能', () => {
        const receiptDoc = { ...baseDoc, docType: 'receipt', receiptOf: '' };
        expect(validateDocument(receiptDoc).valid).toBe(true);
    });
});

// ============================================================
// 3-5e. 明細行バリデーション (UT-VL-001〜007)
// ============================================================
describe('明細行バリデーション (UT-VL)', () => {
    const baseDoc = {
        docType: 'invoice',
        issueDate: '2026-03-03',
        partnerId: 'p1',
        dueDate: '2026-04-03',
        lineItems: []
    };

    test('UT-VL-001: 正常な入力', () => {
        const doc = { ...baseDoc, lineItems: [{ name: 'テスト', quantity: 1, unitPrice: 1000, taxRateType: 'standard' }] };
        expect(validateDocument(doc).valid).toBe(true);
    });

    test('UT-VL-002: 品目名が空でも全帳票で有効', () => {
        const doc = { ...baseDoc, lineItems: [{ name: '', quantity: 1, unitPrice: 1000, taxRateType: 'standard' }] };
        expect(validateDocument(doc).valid).toBe(true);
    });

    test('UT-VL-003: 数量が負', () => {
        const doc = { ...baseDoc, lineItems: [{ name: 'テスト', quantity: -1, unitPrice: 1000 }] };
        expect(validateDocument(doc).valid).toBe(false);
    });

    test('UT-VL-003b: 数量が0でも保存可能', () => {
        const doc = { ...baseDoc, lineItems: [{ name: 'テスト', quantity: 0, unitPrice: 1000 }] };
        expect(validateDocument(doc).valid).toBe(true);
    });

    test('UT-VL-004: 数量が小数第3位', () => {
        const doc = { ...baseDoc, lineItems: [{ name: 'テスト', quantity: 1.001, unitPrice: 1000 }] };
        const result = validateDocument(doc);
        expect(result.valid).toBe(false);
        expect(result.errors.some(e => e.includes('小数点以下は2桁まで'))).toBe(true);
    });

    test('UT-VL-005: 数量が小数第2位', () => {
        const doc = { ...baseDoc, lineItems: [{ name: 'テスト', quantity: 1.01, unitPrice: 1000 }] };
        expect(validateDocument(doc).valid).toBe(true);
    });

    test('UT-VL-006: 単価が負', () => {
        const doc = { ...baseDoc, lineItems: [{ name: 'テスト', quantity: 1, unitPrice: -1 }] };
        expect(validateDocument(doc).valid).toBe(false);
    });

    test('UT-VL-007: 税区分が不正', () => {
        const doc = { ...baseDoc, lineItems: [{ name: 'テスト', quantity: 1, unitPrice: 1000, taxRateType: 'invalid' }] };
        const result = validateDocument(doc);
        expect(result.valid).toBe(false);
        expect(result.errors.some(e => e.includes('税区分が不正です'))).toBe(true);
    });
});

// ============================================================
// 3-5f. インポートデータバリデーション (UT-IMP-001〜006)
// ============================================================
describe('インポートデータバリデーション (UT-IMP)', () => {
    const validPartner = { id: 'p1', partnerCode: 'P0001', name: 'テスト', partnerType: 'customer' };
    const validItem = { id: 'i1', itemCode: 'I0001', name: '品目', defaultUnitPrice: 1000, unit: '式', taxRateType: 'standard', sortOrder: 1 };
    const validDoc = {
        id: 'd1', docType: 'invoice', docNumber: 'INV-2026-0001', status: 'issued', issueDate: '2026-04-01',
        partnerId: 'p1', partnerSnapshot: { name: 'テスト', honorific: '御中' },
        lineItems: [{ id: 'l1', sortOrder: 1, name: '作業', description: '', quantity: 1.5, unit: '式', unitPrice: 1000, taxRateType: 'standard', amount: 1500 }],
        taxSummary: { subtotal: 1500, taxDetails: [{ rateType: 'standard', rate: 0.1, taxableAmount: 1500, taxAmount: 150 }], totalTax: 150, total: 1650 },
        notes: '', internalMemo: '', childDocIds: [], createdAt: '2026-04-01T00:00:00.000Z', updatedAt: '2026-04-01T00:00:00.000Z'
    };
    const base = (over = {}) => ({
        appName: 'pado', version: '1.0.0', exportedAt: '2026-04-01T00:00:00.000Z',
        partners: [validPartner], items: [validItem], documents: [validDoc],
        settings: { tax_settings: { standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor', calcMethod: 'per_total' } },
        ...over
    });

    test('UT-IMP-001: 正常なデータ', () => {
        const result = validateImportData(base());
        expect(result.valid).toBe(true);
        expect(result.counts).toEqual({ partners: 1, items: 1, documents: 1, settings: 1, sequences: 0 });
        expect(result.data.documents[0].lineItems[0].quantity).toBe(1.5);
    });

    test('UT-IMP-002: appName不一致', () => {
        const result = validateImportData(base({ appName: 'other' }));
        expect(result.valid).toBe(false);
        expect(result.errors).toContain('pado形式ではありません');
    });

    test('UT-IMP-003: null入力', () => {
        expect(validateImportData(null).valid).toBe(false);
        expect(validateImportData([]).valid).toBe(false);
    });

    test('UT-IMP-004: partnersが配列でない', () => {
        expect(validateImportData(base({ partners: 'not-array' })).valid).toBe(false);
    });

    test('UT-IMP-005: itemsが配列でない', () => {
        expect(validateImportData(base({ items: 'not-array' })).valid).toBe(false);
    });

    test('UT-IMP-006: documentsが配列でない', () => {
        expect(validateImportData(base({ documents: 'not-array' })).valid).toBe(false);
    });

    test('UT-IMP-007: idの無い取引先・nullの要素・空の帳票は拒否（例外にしない）', () => {
        expect(validateImportData(base({ partners: [{ name: 'テスト', partnerType: 'customer' }] })).valid).toBe(false);
        expect(validateImportData(base({ partners: [null] })).valid).toBe(false);
        expect(validateImportData(base({ documents: [{}] })).valid).toBe(false);
        expect(validateImportData(base({ partners: [{ id: 1, name: 123 }] })).valid).toBe(false);
    });

    test('UT-IMP-101: 属性やHTMLを壊す値（ステータス・数量・表示順・id）を拒否する', () => {
        const cases = [
            base({ documents: [{ ...validDoc, status: 'draft" onmouseover="x' }] }),
            base({ documents: [{ ...validDoc, lineItems: [{ ...validDoc.lineItems[0], quantity: '<img src=x onerror=alert(1)>' }] }] }),
            base({ documents: [{ ...validDoc, lineItems: [{ ...validDoc.lineItems[0], unitPrice: '1" autofocus onfocus="x' }] }] }),
            base({ items: [{ ...validItem, sortOrder: '<img src=x>' }] }),
            base({ partners: [{ ...validPartner, id: "p1');alert(1);('" }] }),
            base({ documents: [{ ...validDoc, sourceDocId: "x');alert(1);('" }] })
        ];
        for (const c of cases) {
            const r = validateImportData(c);
            expect(r.valid).toBe(false);
        }
    });

    test('UT-IMP-102: 数値は有限・範囲内・単価は整数・数量は小数第2位まで', () => {
        const line = validDoc.lineItems[0];
        const bad = [
            { ...line, quantity: Infinity }, { ...line, quantity: -1 }, { ...line, quantity: 1.234 },
            { ...line, unitPrice: 100.5 }, { ...line, unitPrice: NaN }, { ...line, unitPrice: -1 },
            { ...line, amount: 'x' }, { ...line, taxRateType: 'luxury' }
        ];
        for (const l of bad) {
            expect(validateImportData(base({ documents: [{ ...validDoc, lineItems: [l] }] })).valid).toBe(false);
        }
        expect(validateImportData(base({ items: [{ ...validItem, defaultUnitPrice: 100.5 }] })).valid).toBe(false);
    });

    test('UT-IMP-103: 列挙値（帳票種別・ステータス・税区分・支払方法）', () => {
        for (const status of ['draft', 'issued', 'sent', 'accepted', 'void', 'paid', 'cancelled']) {
            expect(validateImportData(base({ documents: [{ ...validDoc, status }] })).valid).toBe(true);
        }
        expect(validateImportData(base({ documents: [{ ...validDoc, docType: 'memo' }] })).valid).toBe(false);
        expect(validateImportData(base({ documents: [{ ...validDoc, paymentMethod: 'bitcoin' }] })).valid).toBe(false);
        expect(validateImportData(base({ partners: [{ ...validPartner, partnerType: 'friend' }] })).valid).toBe(false);
    });

    test('UT-IMP-104: 日付は実在する YYYY-MM-DD か空', () => {
        expect(validateImportData(base({ documents: [{ ...validDoc, issueDate: '' }] })).valid).toBe(true);
        expect(validateImportData(base({ documents: [{ ...validDoc, issueDate: '2026-02-30' }] })).valid).toBe(false);
        expect(validateImportData(base({ documents: [{ ...validDoc, dueDate: '<b>' }] })).valid).toBe(false);
    });

    test('UT-IMP-105: 文字数の上限（備考2000文字）', () => {
        expect(validateImportData(base({ documents: [{ ...validDoc, notes: 'あ'.repeat(2001) }] })).valid).toBe(false);
        expect(validateImportData(base({ partners: [{ ...validPartner, name: 'あ'.repeat(101) }] })).valid).toBe(false);
    });

    test('UT-IMP-106: 同じファイルの中の id・取引先コード・品目コードの重複を拒否', () => {
        expect(validateImportData(base({ partners: [validPartner, { ...validPartner }] })).valid).toBe(false);
        expect(validateImportData(base({ partners: [validPartner, { ...validPartner, id: 'p2' }] })).valid).toBe(false);
        expect(validateImportData(base({ items: [validItem, { ...validItem, id: 'i2' }] })).valid).toBe(false);
        expect(validateImportData(base({ documents: [validDoc, { ...validDoc }] })).valid).toBe(false);
    });

    test('UT-IMP-107: 帳票の取引先は、ファイル内か既存にあること', () => {
        const orphan = base({ partners: [], documents: [validDoc] });
        expect(validateImportData(orphan).valid).toBe(false);
        expect(validateImportData(orphan, { existingPartnerIds: ['p1'] }).valid).toBe(true);
        expect(validateImportData(base({ documents: [{ ...validDoc, partnerId: '' }] })).valid).toBe(true);
    });

    test('UT-IMP-108: 設定は既知のキーと値だけ（壊れた表示設定・桁数で起動不能にしない）', () => {
        const bad = [
            { display_settings: { defaultDocType: '"]x' } },
            { display_settings: { hiddenDocTypes: 'estimate' } },
            { display_settings: { hiddenDocTypes: ['receipt'] } },
            { number_format: { invoice: { prefix: 'INV', separator: '-', includeYear: true, digits: 1e9 } } },
            { number_format: { invoice: { separator: '/' } } },
            { tax_settings: { standardRate: 'x' } },
            { tax_settings: { roundingMethod: 'bankers' } },
            { company_info: { fiscalStartMonth: 13 } },
            { unknown_key: {} },
            'bad'
        ];
        for (const settings of bad) {
            expect(validateImportData(base({ settings })).valid).toBe(false);
        }
        const ok = validateImportData(base({ settings: {
            display_settings: { defaultDocType: 'invoice', dateFormat: 'western', showSeal: false, showBank: true, estimateValidDays: 14, hiddenDocTypes: ['purchase_slip'] },
            number_format: { invoice: { prefix: 'INV', separator: '', includeYear: false, digits: 6 } }
        } }));
        expect(ok.valid).toBe(true);
        expect(ok.data.settings.number_format.invoice.separator).toBe('');
    });

    test('UT-IMP-109: 連番（doc_sequences）を検証して返す', () => {
        const r = validateImportData(base({ docSequences: [{ id: 'invoice_2026', lastNumber: 3 }] }));
        expect(r.valid).toBe(true);
        expect(r.data.docSequences).toEqual([{ id: 'invoice_2026', lastNumber: 3 }]);
        expect(validateImportData(base({ docSequences: [{ id: 'invoice_2026', lastNumber: -1 }] })).valid).toBe(false);
        expect(validateImportData(base({ docSequences: 'x' })).valid).toBe(false);
    });

    test('UT-IMP-110: 未知のキー・__proto__ は落とし、既知の項目だけを返す', () => {
        const evil = JSON.parse('{"id":"p9","partnerCode":"P0009","name":"x","partnerType":"customer","__proto__":{"polluted":1},"extra":"y"}');
        const r = validateImportData(base({ partners: [evil], documents: [] }));
        expect(r.valid).toBe(true);
        const p = r.data.partners[0];
        expect(Object.prototype.hasOwnProperty.call(p, 'extra')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(p, '__proto__')).toBe(false);
        expect(({}).polluted).toBeUndefined();
    });

    test('UT-IMP-111: エラーは先頭の5件まで、場所が分かる形で返す', () => {
        const partners = Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, name: '', partnerType: 'customer' }));
        const r = validateImportData(base({ partners, documents: [] }));
        expect(r.valid).toBe(false);
        expect(r.errors.length).toBe(5);
        expect(r.errors[0]).toContain('取引先の1件目（partners[0]）');
    });

    test('UT-IMP-112: 件数の上限を超えると拒否', () => {
        const lines = Array.from({ length: 1001 }, (_, i) => ({ ...validDoc.lineItems[0], id: `l${i}` }));
        expect(validateImportData(base({ documents: [{ ...validDoc, lineItems: lines }] })).valid).toBe(false);
    });

    test('UT-IMP-113: ファイルの大きさの上限（読む前に判定）', () => {
        expect(checkImportFileSize(1024)).toBeNull();
        expect(checkImportFileSize(50 * 1024 * 1024)).toBeNull();
        expect(checkImportFileSize(50 * 1024 * 1024 + 1)).toMatch(/大きすぎます/);
        expect(checkImportFileSize(NaN)).toMatch(/大きすぎます/);
    });

    test('UT-IMP-114: 取引先コードの無い取引先は通し、空のままにする（取り込み時に採番する）', () => {
        const r = validateImportData(base({ partners: [{ id: 'p1', name: 'x', partnerType: 'customer' }] }));
        expect(r.valid).toBe(true);
        expect(r.data.partners[0].partnerCode).toBeUndefined();
    });

    test('UT-IMP-115: 同じファイルの中で、別の id の帳票が同じ帳票番号を持つと拒否（空の番号は対象外）', () => {
        const dup = validateImportData(base({ documents: [validDoc, { ...validDoc, id: 'd2' }] }));
        expect(dup.valid).toBe(false);
        expect(dup.error).toMatch(/docNumber/);
        const blank = validateImportData(base({ documents: [{ ...validDoc, docNumber: '' }, { ...validDoc, id: 'd2', docNumber: '' }] }));
        expect(blank.valid).toBe(true);
    });

    test('UT-IMP-116: 連番の上限（MAX_DOC_SEQUENCE）を超える docSequences は拒否', () => {
        expect(validateImportData(base({ docSequences: [{ id: 'invoice_2026', lastNumber: MAX_DOC_SEQUENCE }] })).valid).toBe(true);
        expect(validateImportData(base({ docSequences: [{ id: 'invoice_2026', lastNumber: MAX_DOC_SEQUENCE + 1 }] })).valid).toBe(false);
    });
});

// ============================================================
// 3-6a. 和暦変換 (UT-JE-001〜007)
// ============================================================
describe('和暦変換 (UT-JE)', () => {
    test('UT-JE-001: 令和通常', () => {
        expect(formatDateJapanese('2026-03-01')).toBe('令和8年3月1日');
    });

    test('UT-JE-002: 令和元年', () => {
        expect(formatDateJapanese('2019-05-01')).toBe('令和元年5月1日');
    });

    test('UT-JE-003: 平成最終日', () => {
        expect(formatDateJapanese('2019-04-30')).toBe('平成31年4月30日');
    });

    test('UT-JE-004: 平成元年', () => {
        expect(formatDateJapanese('1989-01-08')).toBe('平成元年1月8日');
    });

    test('UT-JE-005: 昭和最終日', () => {
        expect(formatDateJapanese('1989-01-07')).toBe('昭和64年1月7日');
    });

    test('UT-JE-006: 不正な入力', () => {
        expect(formatDateJapanese('invalid')).toBe('invalid');
    });

    test('UT-JE-007: 空文字', () => {
        expect(formatDateJapanese('')).toBe('');
    });
});

// ============================================================
// 3-6b. 日付ユーティリティ (UT-DT-001〜008)
// ============================================================
describe('日付ユーティリティ (UT-DT)', () => {
    test('UT-DT-001: 月末(31日月)', () => {
        expect(endOfMonth('2026-01-15')).toBe('2026-01-31');
    });

    test('UT-DT-002: 月末(30日月)', () => {
        expect(endOfMonth('2026-04-15')).toBe('2026-04-30');
    });

    test('UT-DT-003: 月末(2月・平年)', () => {
        expect(endOfMonth('2026-02-15')).toBe('2026-02-28');
    });

    test('UT-DT-004: 月末(2月・閏年)', () => {
        expect(endOfMonth('2028-02-15')).toBe('2028-02-29');
    });

    test('UT-DT-005: 日付加算', () => {
        expect(addDays('2026-03-01', 30)).toBe('2026-03-31');
    });

    test('UT-DT-006: 日付加算(月跨ぎ)', () => {
        expect(addDays('2026-03-25', 10)).toBe('2026-04-04');
    });

    test('UT-DT-007: 日付フォーマット', () => {
        expect(formatDate('2026-03-01')).toBe('2026/03/01');
    });

    test('UT-DT-008: 不正日付', () => {
        expect(formatDate('invalid')).toBe('---');
    });
});

// ============================================================
// 3-6c. HTMLエスケープ (UT-ESC-001〜007)
// ============================================================
describe('HTMLエスケープ (UT-ESC)', () => {
    test('UT-ESC-001: 通常文字', () => {
        expect(escapeHtml('テスト')).toBe('テスト');
    });

    test('UT-ESC-002: &エスケープ', () => {
        expect(escapeHtml('A&B')).toBe('A&amp;B');
    });

    test('UT-ESC-003: <エスケープ', () => {
        expect(escapeHtml('<script>')).toBe('&lt;script&gt;');
    });

    test('UT-ESC-004: "エスケープ', () => {
        expect(escapeHtml('"test"')).toBe('&quot;test&quot;');
    });

    test('UT-ESC-005: null入力', () => {
        expect(escapeHtml(null)).toBe('');
    });

    test('UT-ESC-006: undefined入力', () => {
        expect(escapeHtml(undefined)).toBe('');
    });

    test('UT-ESC-007: 数値入力', () => {
        expect(escapeHtml(123)).toBe('123');
    });

    test('シングルクォート', () => {
        expect(escapeHtml("it's")).toBe("it&#39;s");
    });

    test('空文字列', () => {
        expect(escapeHtml('')).toBe('');
    });
});

// ============================================================
// 3-6d. 金額フォーマット (UT-FC-001〜004)
// ============================================================
describe('金額フォーマット (UT-FC)', () => {
    test('UT-FC-001: 通常金額(¥付き)', () => {
        expect(formatYen(1234567)).toBe('¥1,234,567');
    });

    test('UT-FC-002: 0円(¥付き)', () => {
        expect(formatYen(0)).toBe('¥0');
    });

    test('UT-FC-003: 3桁以下(¥付き)', () => {
        expect(formatYen(999)).toBe('¥999');
    });

    test('UT-FC-004: 大きな金額(¥付き)', () => {
        expect(formatYen(100000000)).toBe('¥100,000,000');
    });
});

describe('formatCurrency', () => {
    test('3桁カンマ区切り', () => {
        expect(formatCurrency(1234567)).toBe('1,234,567');
    });
    test('0', () => {
        expect(formatCurrency(0)).toBe('0');
    });
    test('null', () => {
        expect(formatCurrency(null)).toBe('0');
    });
    test('小数点切り捨て', () => {
        expect(formatCurrency(1234.56)).toBe('1,234');
    });
});

// ============================================================
// 3-7. 帳票変換 (UT-CV-001〜007)
// ============================================================
describe('帳票変換可否判定 (UT-CV)', () => {
    test('UT-CV-001: 見積書の変換先', () => {
        expect(CONVERSION_RULES.estimate).toEqual(['invoice', 'purchase_order', 'delivery_note']);
    });

    test('UT-CV-002: 発注書の変換先', () => {
        expect(CONVERSION_RULES.purchase_order).toEqual(['purchase_slip', 'delivery_note']);
    });

    test('UT-CV-003: 請求書の変換先', () => {
        expect(CONVERSION_RULES.invoice).toEqual(['receipt', 'sales_slip']);
    });

    test('UT-CV-004: 納品書の変換先', () => {
        expect(CONVERSION_RULES.delivery_note).toEqual(['invoice', 'sales_slip']);
    });

    test('UT-CV-005: 売上伝票の変換先', () => {
        expect(CONVERSION_RULES.sales_slip).toEqual(['invoice', 'receipt']);
    });

    test('UT-CV-006: 仕入伝票の変換先', () => {
        expect(CONVERSION_RULES.purchase_slip).toEqual([]);
    });

    test('UT-CV-007: 領収書の変換先', () => {
        expect(CONVERSION_RULES.receipt).toEqual([]);
    });
});

describe('DOC_TYPE_LABELS', () => {
    test('7種帳票の日本語ラベル', () => {
        expect(Object.keys(DOC_TYPE_LABELS)).toHaveLength(7);
        expect(DOC_TYPE_LABELS.estimate).toBe('見積書');
        expect(DOC_TYPE_LABELS.receipt).toBe('領収書');
    });
});

describe('buildConvertedDocument', () => {
    const sourceDoc = {
        id: 'doc1',
        docType: 'estimate',
        docNumber: 'QT-2026-0001',
        partnerId: 'p1',
        partnerSnapshot: { name: 'テスト会社', honorific: '御中' },
        lineItems: [
            { id: 'li1', name: '品目A', quantity: 2, unitPrice: 5000, taxRateType: 'standard', unit: '個', amount: 10000 }
        ],
        notes: 'テスト備考',
        taxSummary: { subtotal: 10000, taxDetails: [{ rateType: 'standard', rate: 0.1, taxableAmount: 10000, taxAmount: 1000 }], totalTax: 1000, total: 11000 }
    };
    const companyInfo = { companyName: 'テスト事業者', invoiceRegNumber: 'T1234567890123' };
    const taxSettings = { standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor', calcMethod: 'per_total' };

    test('見積書→請求書への変換', () => {
        const result = buildConvertedDocument(sourceDoc, 'invoice', companyInfo, taxSettings);
        expect(result.docType).toBe('invoice');
        expect(result.status).toBe('draft');
        expect(result.partnerId).toBe('p1');
        expect(result.partnerSnapshot.name).toBe('テスト会社');
        expect(result.lineItems).toHaveLength(1);
        expect(result.lineItems[0].name).toBe('品目A');
        expect(result.sourceDocId).toBe('doc1');
        expect(result.sourceDocType).toBe('estimate');
        expect(result.sourceDocNumber).toBe('QT-2026-0001');
    });

    test('請求書→領収書への変換', () => {
        const invoiceDoc = { ...sourceDoc, docType: 'invoice' };
        const result = buildConvertedDocument(invoiceDoc, 'receipt', companyInfo, taxSettings);
        expect(result.docType).toBe('receipt');
        expect(result.revenueStampRequired).toBe(false);
    });

    test('大金額の領収書変換で印紙が必要', () => {
        const bigDoc = {
            ...sourceDoc,
            docType: 'invoice',
            lineItems: [{ id: 'li1', name: '大口取引', quantity: 1, unitPrice: 100000, taxRateType: 'standard', amount: 100000 }],
            taxSummary: { subtotal: 100000, taxDetails: [], totalTax: 10000, total: 110000 }
        };
        const result = buildConvertedDocument(bigDoc, 'receipt', companyInfo, taxSettings);
        expect(result.revenueStampRequired).toBe(true);
        expect(result.revenueStampAmount).toBe(200);
    });

    test('変換先が見積書の場合、有効期限が設定される', () => {
        const result = buildConvertedDocument(sourceDoc, 'estimate', companyInfo, taxSettings);
        expect(result.validUntil).toBeTruthy();
    });

    test('変換先が納品書の場合、納品日が設定される', () => {
        const result = buildConvertedDocument(sourceDoc, 'delivery_note', companyInfo, taxSettings);
        expect(result.deliveryDate).toBeTruthy();
    });

    test('明細行のIDが新規生成される', () => {
        const result = buildConvertedDocument(sourceDoc, 'invoice', companyInfo, taxSettings);
        expect(result.lineItems[0].id).not.toBe('li1');
    });
});

// ============================================================
// サンプルデータ整合性検証
// ============================================================
describe('サンプルデータ整合性', () => {
    const sampleData = require('./sample_data.json');
    const documents = sampleData.documents || [];
    const partners = sampleData.partners || [];
    const items = sampleData.items || [];
    const partnerIds = new Set(partners.map(p => p.id));

    test('全ドキュメントのsellerSnapshotが「サンプル事業者」であること', () => {
        documents.forEach(doc => {
            if (doc.sellerSnapshot) {
                expect(doc.sellerSnapshot.companyName).toBe('サンプル事業者');
            }
        });
    });

    test('receiptOfに「として」が含まれないこと', () => {
        documents.forEach(doc => {
            if (doc.receiptOf) {
                expect(doc.receiptOf).not.toMatch(/として/);
            }
        });
    });

    test('partnerIdが設定されている場合、partners配列に存在すること', () => {
        documents.forEach(doc => {
            if (doc.partnerId) {
                expect(partnerIds.has(doc.partnerId)).toBe(true);
            }
        });
    });

    test('領収書のtaxSummary.totalが計算結果と一致すること', () => {
        documents.filter(d => d.docType === 'receipt').forEach(doc => {
            const summary = doc.taxSummary;
            if (summary) {
                expect(summary.total).toBe(summary.subtotal + summary.totalTax);
            }
        });
    });

    test('partnerCodeの一意性', () => {
        const codes = partners.map(p => p.partnerCode);
        expect(new Set(codes).size).toBe(codes.length);
    });

    test('itemCodeの一意性', () => {
        const codes = items.map(i => i.itemCode);
        expect(new Set(codes).size).toBe(codes.length);
    });

    test('領収書にrevenueStampRequired/revenueStampAmountが設定されていること', () => {
        documents.filter(d => d.docType === 'receipt').forEach(doc => {
            expect(doc).toHaveProperty('revenueStampRequired');
            expect(doc).toHaveProperty('revenueStampAmount');
        });
    });

    test('docNumberの形式が帳票種別に応じたプレフィックスであること', () => {
        documents.forEach(doc => {
            const prefix = DEFAULT_DOC_PREFIXES[doc.docType];
            if (prefix && doc.docNumber) {
                expect(doc.docNumber.startsWith(prefix + '-')).toBe(true);
            }
        });
    });
});

// ============================================================
// formatSealText テスト
// ============================================================

describe('formatSealText', () => {
    test('wrapCount=0 → 折返しなし（元テキストそのまま）', () => {
        expect(formatSealText('山田商店', 0)).toBe('山田商店');
    });

    test('wrapCount=2 + 4文字 → 2列に分割', () => {
        expect(formatSealText('山田商店', 2)).toBe('山田\n商店');
    });

    test('wrapCount=3 + 6文字 → 2列に分割', () => {
        expect(formatSealText('山田商店之印', 3)).toBe('山田商\n店之印');
    });

    test('余り文字あり → 最終列は短い列になる', () => {
        expect(formatSealText('山田商店之', 2)).toBe('山田\n商店\n之');
    });

    test('テキスト長 ≦ wrapCount → 1列のまま', () => {
        expect(formatSealText('山田', 4)).toBe('山田');
    });

    test('空文字 → 空文字を返す', () => {
        expect(formatSealText('', 2)).toBe('');
    });

    test('null → 空文字を返す', () => {
        expect(formatSealText(null, 2)).toBe('');
    });

    test('undefined → 空文字を返す', () => {
        expect(formatSealText(undefined, 2)).toBe('');
    });

    test('負数のwrapCount → 折返しなし', () => {
        expect(formatSealText('山田商店', -1)).toBe('山田商店');
    });

    test('wrapCountがnull → 折返しなし', () => {
        expect(formatSealText('山田商店', null)).toBe('山田商店');
    });

    test('サロゲートペア文字を正しく扱う', () => {
        expect(formatSealText('𠮷野家店', 2)).toBe('𠮷野\n家店');
    });
});

// ============================================================
// 改修（2026-12）: 計算・日付・ステータス・採番・サンプル
// ============================================================
describe('明細金額の浮動小数誤差 (UT-LA)', () => {
    test.each([
        ['UT-LA-001', 0.29, 100, 29],
        ['UT-LA-002', 1.15, 100, 115],
        ['UT-LA-003', 2.01, 300, 603],
        ['UT-LA-004', 0.07, 100, 7],
        ['UT-LA-005', 1.5, 333, 499],
        ['UT-LA-006', 99999.99, 1000000, 99999990000]
    ])('%s: %d × %d = %d', (id, q, p, expected) => {
        expect(calcLineAmount(q, p)).toBe(expected);
    });
});

describe('消費税の端数処理は税率ごとに1回 (UT-RND)', () => {
    const lines = [
        { quantity: 1, unitPrice: 999, taxRateType: 'standard' },
        { quantity: 1, unitPrice: 999, taxRateType: 'standard' }
    ];

    test('UT-RND-001: 既定（calcMethod 未設定）は税率ごとに合計して1回だけ丸める', () => {
        const r = calculateTaxSummary(lines, { standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor' });
        expect(r.totalTax).toBe(199);
    });

    test('UT-RND-002: 登録番号がある（適格請求書）なら per_line を設定していても税率ごとに1回', () => {
        const ts = resolveTaxSettings({ standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor', calcMethod: 'per_line' }, 'T1234567890123');
        expect(ts.calcMethod).toBe('per_total');
        expect(calculateTaxSummary(lines, ts).totalTax).toBe(199);
    });

    test('UT-RND-003: 登録番号が無ければ設定どおり（per_line は行ごと）', () => {
        const ts = resolveTaxSettings({ standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor', calcMethod: 'per_line' }, '');
        expect(ts.calcMethod).toBe('per_line');
        expect(calculateTaxSummary(lines, ts).totalTax).toBe(198);
    });

    test('UT-RND-004: 切り上げ・四捨五入で浮動小数の誤差を拾わない', () => {
        const one = (amount, method, rateType = 'standard') => calculateTaxSummary(
            [{ quantity: 1, unitPrice: amount, taxRateType: rateType }],
            { standardRate: 0.1, reducedRate: 0.08, roundingMethod: method, calcMethod: 'per_total' }).totalTax;
        expect(one(1100, 'ceil')).toBe(110);
        expect(one(3300, 'ceil')).toBe(330);
        expect(one(1500, 'ceil', 'reduced')).toBe(120);
        expect(one(105, 'round')).toBe(11);
        expect(one(1005, 'round', 'reduced')).toBe(80);
    });

    test('UT-RND-005: 税率0%は0%として計算する（10%にしない）', () => {
        const r = calculateTaxSummary([{ quantity: 1, unitPrice: 1000, taxRateType: 'standard' }],
            { standardRate: 0, reducedRate: 0, roundingMethod: 'floor', calcMethod: 'per_total' });
        expect(r.totalTax).toBe(0);
        expect(r.total).toBe(1000);
    });

    test('UT-RND-006: 税率ごとに区分して、それぞれ1回丸める（10%と8%の混在）', () => {
        const r = calculateTaxSummary([
            { quantity: 1, unitPrice: 999, taxRateType: 'standard' },
            { quantity: 1, unitPrice: 999, taxRateType: 'standard' },
            { quantity: 1, unitPrice: 999, taxRateType: 'reduced' },
            { quantity: 1, unitPrice: 999, taxRateType: 'reduced' }
        ], { standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor' });
        expect(r.taxDetails.find(d => d.rateType === 'standard').taxAmount).toBe(199);
        expect(r.taxDetails.find(d => d.rateType === 'reduced').taxAmount).toBe(159);
    });
});

describe('ステータス (UT-STS)', () => {
    test('UT-STS-001: 画面の選択肢（受領済・無効を含む）はすべて保存できる', () => {
        expect(SELECTABLE_DOC_STATUSES).toEqual(['draft', 'issued', 'sent', 'accepted', 'void']);
        const doc = { docType: 'invoice', lineItems: [{ quantity: 1, unitPrice: 100, taxRateType: 'standard' }] };
        for (const status of SELECTABLE_DOC_STATUSES) {
            expect(validateDocument({ ...doc, status }).valid).toBe(true);
            expect(DOC_STATUS_LABELS[status]).toBeTruthy();
        }
    });

    test('UT-STS-002: 既存データの paid / cancelled も引き続き通り、表示名がある', () => {
        const doc = { docType: 'invoice', lineItems: [{ quantity: 1, unitPrice: 100, taxRateType: 'standard' }] };
        expect(validateDocument({ ...doc, status: 'paid' }).valid).toBe(true);
        expect(validateDocument({ ...doc, status: 'cancelled' }).valid).toBe(true);
        expect(DOC_STATUS_LABELS.paid).toBeTruthy();
        expect(DOC_STATUS_LABELS.cancelled).toBeTruthy();
    });
});

describe('帳票バリデーションの数値 (UT-VDN)', () => {
    const doc = (line) => ({ docType: 'invoice', lineItems: [{ quantity: 1, unitPrice: 100, taxRateType: 'standard', ...line }] });
    test('UT-VDN-001: 単価は整数', () => {
        expect(validateDocument(doc({ unitPrice: 100.5 })).valid).toBe(false);
    });
    test('UT-VDN-002: 数量・単価は有限の数', () => {
        expect(validateDocument(doc({ quantity: Infinity })).valid).toBe(false);
        expect(validateDocument(doc({ unitPrice: NaN })).valid).toBe(false);
        expect(validateDocument(doc({ quantity: '1' })).valid).toBe(false);
    });
});

describe('品目バリデーションの単価 (UT-VIN)', () => {
    test('UT-VIN-001: 単価は有限の数', () => {
        expect(validateItem({ name: 'a', taxRateType: 'standard', defaultUnitPrice: NaN }).valid).toBe(false);
        expect(validateItem({ name: 'a', taxRateType: 'standard', defaultUnitPrice: 0 }).valid).toBe(true);
    });
});

describe('採番 (UT-DNX)', () => {
    test('UT-DNX-001: 区切り文字「なし」は空文字で番号に反映する', () => {
        const r = generateDocNumber('invoice', 0, { prefix: 'INV', separator: '', includeYear: true, digits: 4 }, 2026);
        expect(r.docNumber).toBe('INV20260001');
    });
    test('UT-DNX-002: 桁数が巨大・不正でも例外にせず 1〜8 桁に収める', () => {
        expect(() => generateDocNumber('invoice', 0, { digits: 1e9 }, 2026)).not.toThrow();
        expect(generateDocNumber('invoice', 0, { digits: 1e9 }, 2026).docNumber).toBe('INV-2026-00000001');
        expect(generateDocNumber('invoice', 0, { digits: 'x' }, 2026).docNumber).toBe('INV-2026-0001');
    });
    test('UT-DNX-003: 取引先・品目コードが文字列でない既存データがあっても採番できる', () => {
        expect(generatePartnerCode(['P0001', undefined, null, 5])).toBe('P0002');
        expect(generateItemCode([undefined, 'I0003'])).toBe('I0004');
    });
    test('UT-DNX-004: 帳票番号から連番を作り直す（既存の連番より小さくしない）', () => {
        const docs = [
            { docType: 'invoice', docNumber: 'INV-2026-0003', issueDate: '2026-05-01' },
            { docType: 'invoice', docNumber: 'INV-2026-0001', issueDate: '2026-04-02' },
            { docType: 'invoice', docNumber: 'INV-2025-0009', issueDate: '2026-03-31' },
            { docType: 'estimate', docNumber: 'QT20260012', issueDate: '2026-06-01' },
            { docType: 'receipt', docNumber: '(未採番)', issueDate: '2026-06-01' }
        ];
        const seqs = rebuildDocSequences(docs, [{ id: 'invoice_2026', lastNumber: 2 }, { id: 'estimate_2026', lastNumber: 20 }], 4);
        const byId = Object.fromEntries(seqs.map(s => [s.id, s.lastNumber]));
        expect(byId).toEqual({ invoice_2026: 3, invoice_2025: 9, estimate_2026: 20 });
    });

    test('UT-DNX-005: 連番の上限（8桁）を超える帳票番号は、連番の作り直しに使わない', () => {
        const docs = [
            { docType: 'invoice', docNumber: 'INV-2026-9007199254740991', issueDate: '2026-05-01' },
            { docType: 'invoice', docNumber: 'INV-2026-0004', issueDate: '2026-05-01' }
        ];
        const byId = Object.fromEntries(rebuildDocSequences(docs, [], 4).map(x => [x.id, x.lastNumber]));
        expect(byId).toEqual({ invoice_2026: 4 });
        expect(MAX_DOC_SEQUENCE).toBe(99999999);
    });

    test('UT-DNX-006: 次の連番が上限を超えるなら、番号を作らず例外にする', () => {
        expect(generateDocNumber('invoice', MAX_DOC_SEQUENCE - 1, { digits: 4 }, 2026).nextNumber).toBe(MAX_DOC_SEQUENCE);
        expect(() => generateDocNumber('invoice', MAX_DOC_SEQUENCE, { digits: 4 }, 2026)).toThrow(/上限/);
        expect(() => generateDocNumber('invoice', 9007199254740991, {}, 2026)).toThrow(/上限/);
    });
    test('UT-DNX-007: 年度の境目で連番は1から始まり、前の年度・「年度なし」の番号は数えない', () => {
        const fmt = { prefix: 'INV', separator: '-', includeYear: false, digits: 4 };
        const existing = [...Array.from({ length: 1500 }, (_, i) => `INV-${String(i + 1).padStart(4, '0')}`), 'INV-2026-0009'];
        expect(nextDocSequenceNumber(0, existing, 'invoice', fmt, 2027)).toBe(0);
        expect(generateDocNumber('invoice', 0, fmt, 2027).docNumber).toBe('INV-2027-0001');
        expect(nextDocSequenceNumber(0, existing, 'invoice', fmt, 2026)).toBe(9);
        // 記録された連番のほうが大きければ、そちらを使う
        expect(nextDocSequenceNumber(20, existing, 'invoice', fmt, 2026)).toBe(20);
    });
    test('UT-DNX-008: 今の形式と同じ形の番号だけを数える（別の年度・別の接頭辞・数字以外・上限超えは数えない）', () => {
        const fmt = { prefix: 'INV', separator: '-', digits: 4 };
        const others = ['INV-2025-0900', 'QT-2026-0800', 'INV-2026-12a', 'INV-2026-', 'INV-2026-999999999', null, 5, 'XINV-2026-0700', 'INV-0042'];
        expect(nextDocSequenceNumber(3, others, 'invoice', fmt, 2026)).toBe(3);
        expect(nextDocSequenceNumber(3, [...others, 'INV-2026-0042'], 'invoice', fmt, 2026)).toBe(42);
    });
    test('UT-DNX-009: 区切りなしで、既存の「年度なし」の番号が新しい番号と同じ文字列になっても重ならない', () => {
        // 年度なし・区切りなしの連番 20260001 は、2026 年度の 1 番（INV + 2026 + 0001）と同じ文字列
        const fmt = { prefix: 'INV', separator: '', includeYear: false, digits: 4 };
        const seq = nextDocSequenceNumber(0, ['INV20260001', 'INV0012'], 'invoice', fmt, 2026);
        expect(seq).toBe(1);
        expect(generateDocNumber('invoice', seq, fmt, 2026).docNumber).toBe('INV20260002');
        expect(nextDocSequenceNumber(0, ['QT-2026-0005'], 'estimate', {}, 2026)).toBe(5);
    });
});

describe('HTMLエスケープの0 (UT-ESCX)', () => {
    test('UT-ESCX-001: 0 と false は文字にする', () => {
        expect(escapeHtml(0)).toBe('0');
        expect(escapeHtml(false)).toBe('false');
    });
});

describe('表示設定の正規化 (UT-DS)', () => {
    test('UT-DS-001: 壊れた表示設定は既定値に戻す（起動不能にしない）', () => {
        const ds = normalizeDisplaySettings({ defaultDocType: '"]x', hiddenDocTypes: 'estimate', estimateValidDays: 'x', dateFormat: 1 });
        expect(ds).toEqual({ defaultDocType: 'estimate', dateFormat: 'japanese', showSeal: true, showBank: true, estimateValidDays: 30, hiddenDocTypes: [] });
    });
    test('UT-DS-002: 正しい値はそのまま（未知の帳票種別は落とす）', () => {
        const ds = normalizeDisplaySettings({ defaultDocType: 'invoice', dateFormat: 'western', showSeal: false, showBank: false, estimateValidDays: 14, hiddenDocTypes: ['purchase_slip', 'x'] });
        expect(ds).toEqual({ defaultDocType: 'invoice', dateFormat: 'western', showSeal: false, showBank: false, estimateValidDays: 14, hiddenDocTypes: ['purchase_slip'] });
    });
});

describe('日付だけの文字列はローカル日付として読む (UT-DATE)', () => {
    test('UT-DATE-001: parseDateOnly・isValidDateString', () => {
        expect(isValidDateString('2024-02-29')).toBe(true);
        expect(isValidDateString('2025-02-29')).toBe(false);
        expect(isValidDateString('2026-1-1')).toBe(false);
        expect(parseDateOnly('abc')).toBeNull();
        const d = parseDateOnly('2026-04-01');
        expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([2026, 3, 1, 0]);
    });
    test('UT-DATE-002: formatLocalDate はローカルの年月日', () => {
        expect(formatLocalDate(new Date(2026, 0, 5, 0, 30))).toBe('2026-01-05');
    });
    test('UT-DATE-003: 発行日が空・不正なら年度は NaN にせず null', () => {
        expect(getFiscalYear('', 4)).toBeNull();
        expect(getFiscalYear('x', 4)).toBeNull();
    });
});

describe('タイムゾーンをずらしても日付が正しい (UT-TZ)', () => {
    const runInTZ = (tz, body) => {
        const { spawnSync } = require('child_process');
        const script = `const c = require(${JSON.stringify(require.resolve('./pado.calc'))});\n` +
            `const out = (() => { ${body} })();\nprocess.stdout.write(JSON.stringify(out));`;
        const r = spawnSync(process.execPath, ['-e', script], {
            env: { ...process.env, TZ: tz }, encoding: 'utf-8', timeout: 20000
        });
        if (r.status !== 0) throw new Error(r.stderr || 'child failed');
        return JSON.parse(r.stdout);
    };

    test('UT-TZ-001: TZ=America/Los_Angeles でも年度・和暦・日付書式・月末・日数加算が前日にならない', () => {
        const out = runInTZ('America/Los_Angeles', `return {
            offset: new Date(2026, 0, 1).getTimezoneOffset(),
            fy: c.getFiscalYear('2026-04-01', 4), fy2: c.getFiscalYear('2026-01-01', 1),
            era: c.formatDateJapanese('2019-05-01'), era2: c.formatDateJapanese('2026-01-01'),
            fmt: c.formatDate('2026-01-01'), eom: c.endOfMonth('2026-03-01'), add: c.addDays('2026-01-31', 1) };`);
        expect(out.offset).toBeGreaterThan(0);
        expect(out).toEqual({ offset: out.offset, fy: 2026, fy2: 2026, era: '令和元年5月1日', era2: '令和8年1月1日',
            fmt: '2026/01/01', eom: '2026-03-31', add: '2026-02-01' });
    });

    test('UT-TZ-002: TZ=Asia/Tokyo の 0時台でも、変換した帳票の発行日・有効期限は当日基準', () => {
        const out = runInTZ('Asia/Tokyo', `
            const RealDate = Date;
            const fixed = new RealDate('2026-03-31T15:30:00Z').getTime(); // JST 2026-04-01 00:30
            global.Date = class extends RealDate { constructor(...a) { if (a.length === 0) super(fixed); else super(...a); } };
            global.Date.now = () => fixed;
            const ts = { standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor', calcMethod: 'per_total' };
            const src = { id: 's', docType: 'invoice', docNumber: 'INV-1', lineItems: [] };
            const toDn = c.buildConvertedDocument(src, 'delivery_note', {}, ts);
            const toQt = c.buildConvertedDocument(src, 'estimate', {}, ts);
            return { today: c.formatLocalDate(), issue: toDn.issueDate, delivery: toDn.deliveryDate, valid: toQt.validUntil };`);
        expect(out).toEqual({ today: '2026-04-01', issue: '2026-04-01', delivery: '2026-04-01', valid: '2026-05-01' });
    });
});

describe('サンプルデータの検証 (UT-SMP)', () => {
    const sampleData = require('./sample_data.json');
    test('UT-SMP-001: 取引先は画面の検証（ふりがなはひらがな等）に通る', () => {
        for (const p of sampleData.partners) {
            const v = validatePartner(p);
            expect({ id: p.id, errors: v.errors }).toEqual({ id: p.id, errors: [] });
        }
    });
    test('UT-SMP-002: 品目・帳票も画面の検証に通る', () => {
        for (const i of sampleData.items) expect(validateItem(i).errors).toEqual([]);
        for (const d of sampleData.documents) expect(validateDocument(d).errors).toEqual([]);
    });
    test('UT-SMP-003: サンプルはインポートの検証に通る', () => {
        const r = validateImportData(sampleData);
        expect(r.errors).toEqual([]);
        expect(r.valid).toBe(true);
    });
});

describe('クレジットカード払いの領収書の印紙の欄を直す (UT-STPFIX)', () => {
    const receipt = (over = {}) => ({
        id: 'r1', docType: 'receipt', paymentMethod: 'credit_card', revenueStampRequired: true, revenueStampAmount: 200,
        taxSummary: { subtotal: 60000, totalTax: 6000, total: 66000 }, updatedAt: '2026-01-01T00:00:00.000Z', ...over
    });
    test('UT-STPFIX-001: 印紙の欄が残ったクレジットカード払いの領収書は、印紙を不要・0円にした写しを返す（元は変えない）', () => {
        const original = receipt();
        const fixed = fixCreditCardReceiptStamp(original);
        expect(fixed).toEqual({ ...original, revenueStampRequired: false, revenueStampAmount: 0 });
        expect(fixed).not.toBe(original);
        expect(original.revenueStampRequired).toBe(true);
    });
    test('UT-STPFIX-002: 金額だけ残っているもの・要否だけ残っているものも直す', () => {
        expect(fixCreditCardReceiptStamp(receipt({ revenueStampRequired: false, revenueStampAmount: 400 }))).toMatchObject({ revenueStampRequired: false, revenueStampAmount: 0 });
        expect(fixCreditCardReceiptStamp(receipt({ revenueStampAmount: 0 }))).toMatchObject({ revenueStampRequired: false, revenueStampAmount: 0 });
    });
    test('UT-STPFIX-003: 直す必要の無いものは null（現金払い・既に直っている・領収書でない・印紙の欄が無い）', () => {
        expect(fixCreditCardReceiptStamp(receipt({ paymentMethod: 'cash' }))).toBeNull();
        expect(fixCreditCardReceiptStamp(receipt({ paymentMethod: '' }))).toBeNull();
        expect(fixCreditCardReceiptStamp(receipt({ revenueStampRequired: false, revenueStampAmount: 0 }))).toBeNull();
        expect(fixCreditCardReceiptStamp(receipt({ docType: 'invoice' }))).toBeNull();
        const { revenueStampRequired, revenueStampAmount, ...bare } = receipt();
        expect(fixCreditCardReceiptStamp(bare)).toBeNull();
        expect(fixCreditCardReceiptStamp(null)).toBeNull();
    });
});
