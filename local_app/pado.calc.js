/**
 * pado.calc.js - Pado 帳票管理アプリ 計算・ロジックモジュール
 *
 * すべて純粋関数。DOM操作・IndexedDB操作禁止。
 * Node.js (Jest) でもブラウザでも動作する。
 */

// ============================================================
// 3-1. 税額計算
// ============================================================

/**
 * 明細行の金額を計算する
 * @param {number} quantity - 数量
 * @param {number} unitPrice - 単価
 * @returns {number} 金額（整数）
 */
function calcLineAmount(quantity, unitPrice) {
    // 数量は小数第2位までなので、100倍した整数と整数の単価で計算する（0.29×100 が 28 になる浮動小数の誤差を避ける）
    const q100 = Math.round(quantity * 100);
    if (Number.isInteger(unitPrice) && Math.abs(quantity * 100 - q100) < 1e-6) {
        const n = q100 * unitPrice;
        if (Number.isSafeInteger(n) && n >= 0) return divideRounded(n, 100, 'floor');
    }
    return Math.floor(quantity * unitPrice);
}

/**
 * 0以上の整数 n を整数 d で割り、端数処理する（浮動小数の割り算をしない）
 * @param {number} n - 0以上の整数
 * @param {number} d - 1以上の整数
 * @param {string} method - 'floor' | 'round' | 'ceil'
 * @returns {number}
 */
function divideRounded(n, d, method) {
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(d) || d <= 0) {
        return applyRounding(n / d, method);
    }
    const r = n % d;
    const q = (n - r) / d;
    switch (method) {
        case 'ceil': return r > 0 ? q + 1 : q;
        case 'round': return r * 2 >= d ? q + 1 : q;
        case 'floor':
        default: return q;
    }
}

/**
 * 課税対象額に税率を掛けて端数処理した消費税額（税率は 0.1 などの小数。1万分率の整数で計算する）
 * @param {number} taxableAmount - 課税対象額（円・整数）
 * @param {number} rate - 税率（例 0.1）
 * @param {string} method - 'floor' | 'round' | 'ceil'
 * @returns {number}
 */
function calcTaxAmount(taxableAmount, rate, method) {
    const bp = Math.round(rate * 10000);
    return divideRounded(taxableAmount * bp, 10000, method);
}

/**
 * 端数処理を適用する
 * @param {number} value - 対象の数値
 * @param {string} method - 'floor' | 'round' | 'ceil'
 * @returns {number} 端数処理後の整数
 */
function applyRounding(value, method) {
    switch (method) {
        case 'ceil': return Math.ceil(value);
        case 'round': return Math.round(value);
        case 'floor':
        default: return Math.floor(value);
    }
}

/**
 * 税率別消費税サマリーを計算する
 * @param {Array} lineItems - 明細行配列 [{quantity, unitPrice, taxRateType, amount?}]
 * @param {Object} taxSettings - {standardRate: 0.1, reducedRate: 0.08, roundingMethod: 'floor', calcMethod: 'per_line'|'per_total'}
 * @returns {Object} {subtotal, taxDetails: [{rateType, rate, taxableAmount, taxAmount}], totalTax, total}
 */
function calculateTaxSummary(lineItems, taxSettings) {
    const ts = taxSettings || {};
    // 0%を10%にしない（|| ではなく null 判定）
    const standardRate = typeof ts.standardRate === 'number' ? ts.standardRate : 0.1;
    const reducedRate = typeof ts.reducedRate === 'number' ? ts.reducedRate : 0.08;
    const roundingMethod = ts.roundingMethod || 'floor';
    // 既定は税率ごとに1回の端数処理（国税庁 インボイスQ&A 問57）
    const calcMethod = ts.calcMethod === 'per_line' ? 'per_line' : 'per_total';

    const buckets = { standard: 0, reduced: 0, exempt: 0 };

    const processedLines = lineItems.map(line => {
        const amount = line.amount != null ? line.amount : calcLineAmount(line.quantity, line.unitPrice);
        const rateType = line.taxRateType || 'standard';
        buckets[rateType] = (buckets[rateType] || 0) + amount;
        return { ...line, amount, taxRateType: rateType };
    });

    const subtotal = buckets.standard + buckets.reduced + buckets.exempt;
    const taxDetails = [];

    if (calcMethod === 'per_line') {
        let totalStdTax = 0;
        let totalRedTax = 0;
        processedLines.forEach(line => {
            if (line.taxRateType === 'standard') {
                totalStdTax += calcTaxAmount(line.amount, standardRate, roundingMethod);
            } else if (line.taxRateType === 'reduced') {
                totalRedTax += calcTaxAmount(line.amount, reducedRate, roundingMethod);
            }
        });
        if (buckets.standard > 0) {
            taxDetails.push({ rateType: 'standard', rate: standardRate, taxableAmount: buckets.standard, taxAmount: totalStdTax });
        }
        if (buckets.reduced > 0) {
            taxDetails.push({ rateType: 'reduced', rate: reducedRate, taxableAmount: buckets.reduced, taxAmount: totalRedTax });
        }
    } else {
        // per_total: 税率別合計に対して一括計算
        if (buckets.standard > 0) {
            const taxAmount = calcTaxAmount(buckets.standard, standardRate, roundingMethod);
            taxDetails.push({ rateType: 'standard', rate: standardRate, taxableAmount: buckets.standard, taxAmount });
        }
        if (buckets.reduced > 0) {
            const taxAmount = calcTaxAmount(buckets.reduced, reducedRate, roundingMethod);
            taxDetails.push({ rateType: 'reduced', rate: reducedRate, taxableAmount: buckets.reduced, taxAmount });
        }
    }

    if (buckets.exempt > 0) {
        taxDetails.push({ rateType: 'exempt', rate: 0, taxableAmount: buckets.exempt, taxAmount: 0 });
    }

    const totalTax = taxDetails.reduce((sum, d) => sum + d.taxAmount, 0);
    const total = subtotal + totalTax;

    return { subtotal, taxDetails, totalTax, total };
}

/**
 * 帳票に使う税設定を決める。登録番号を印字する帳票（適格請求書）は、
 * 「一の適格請求書につき、税率ごとに１回の端数処理」が必要なので per_line を使わない（国税庁 インボイスQ&A 問57）。
 * @param {Object} taxSettings - 保存されている税設定
 * @param {string} sellerRegNumber - 発行者（自社）の登録番号。空なら適格請求書ではない
 * @returns {Object} calcMethod を確定させた税設定（新しいオブジェクト）
 */
function resolveTaxSettings(taxSettings, sellerRegNumber) {
    const ts = taxSettings || {};
    const qualified = typeof sellerRegNumber === 'string' && sellerRegNumber.trim() !== '';
    return {
        ...ts,
        calcMethod: (!qualified && ts.calcMethod === 'per_line') ? 'per_line' : 'per_total'
    };
}

// ============================================================
// 3-2. 帳票番号
// ============================================================

/** 帳票種別のデフォルトプレフィックス */
const DEFAULT_DOC_PREFIXES = {
    estimate: 'QT',
    purchase_order: 'PO',
    invoice: 'INV',
    delivery_note: 'DN',
    sales_slip: 'SS',
    purchase_slip: 'PS',
    receipt: 'RC'
};

/**
 * 決算期に基づく年度を取得する
 * @param {string} dateStr - 'YYYY-MM-DD'
 * @param {number} startMonth - 決算期開始月（1-12）
 * @returns {number|null} 年度（日付が空・不正なら null）
 */
function getFiscalYear(dateStr, startMonth) {
    const d = parseDateOnly(dateStr);
    if (!d) return null;
    const year = d.getFullYear();
    const month = d.getMonth() + 1;
    if (startMonth === 1) return year;
    return month >= startMonth ? year : year - 1;
}

/** 帳票番号の連番の上限（桁数の上限 8 桁に合わせる。これを超える番号は作らず、連番の作り直しにも使わない） */
const MAX_DOC_SEQUENCE = 99999999;

/**
 * 帳票番号のうち連番より前の部分（接頭辞・区切り・年度）を返す。
 * 帳票番号は必ず年度を含める（2026-12-07 依頼者の決定）。以前の版で保存した設定の
 * includeYear: false は読み捨てる（既存の「年度なし」の番号は書き換えない）
 * @param {string} docType - 帳票種別
 * @param {Object} format - {prefix, separator}
 * @param {number} fiscalYear - 年度
 * @returns {string}
 */
function docNumberBase(docType, format, fiscalYear) {
    const prefix = (format && format.prefix) || DEFAULT_DOC_PREFIXES[docType] || 'DOC';
    // 区切り文字「なし」は空文字。|| だと '-' に戻ってしまう
    const sep = (format && typeof format.separator === 'string') ? format.separator : '-';
    return `${prefix}${sep}${fiscalYear}${sep}`;
}

/**
 * 帳票番号を生成する
 * @param {string} docType - 帳票種別
 * @param {number} lastNumber - 現在の最終番号
 * @param {Object} format - {prefix, separator, digits}
 * @param {number} fiscalYear - 年度
 * @returns {Object} {docNumber, nextNumber}
 */
function generateDocNumber(docType, lastNumber, format, fiscalYear) {
    const digits = normalizeDigits(format && format.digits);
    const nextNumber = (lastNumber || 0) + 1;
    if (!Number.isSafeInteger(nextNumber) || nextNumber > MAX_DOC_SEQUENCE) {
        throw new Error('帳票番号の連番が上限に達しました');
    }
    const numPart = String(nextNumber).padStart(digits, '0');
    return { docNumber: docNumberBase(docType, format, fiscalYear) + numPart, nextNumber };
}

/**
 * 次に作る番号の元になる連番（この値の次が新しい番号）を、既存の番号を1回なめて求める。
 * 今の形式と同じ形（連番より前の部分が一致し、残りが数字だけ）の番号の最大値と、記録された
 * 連番の大きいほうを返す。取り込んだ帳票や、以前の版の「年度なし」の番号が新しい番号と
 * 同じ文字列になる場合（区切りなしの INV20260001 など）も、その次から振るので重ならない。
 * 件数に依らず1回で決まる
 * @param {number} lastNumber - doc_sequences に記録された連番
 * @param {Array<string>} existingDocNumbers - 既存の帳票番号
 * @param {string} docType - 帳票種別
 * @param {Object} format - {prefix, separator}
 * @param {number} fiscalYear - 年度
 * @returns {number}
 */
function nextDocSequenceNumber(lastNumber, existingDocNumbers, docType, format, fiscalYear) {
    const base = docNumberBase(docType, format, fiscalYear);
    let max = Number.isSafeInteger(lastNumber) && lastNumber > 0 ? lastNumber : 0;
    (existingDocNumbers || []).forEach(num => {
        if (typeof num !== 'string' || !num.startsWith(base)) return;
        const rest = num.slice(base.length);
        if (!/^\d+$/.test(rest)) return;
        const n = parseInt(rest, 10);
        // 上限を超える番号は作らないので重ならない。数えると以後の保存がすべて上限で止まる
        if (n <= MAX_DOC_SEQUENCE && n > max) max = n;
    });
    return max;
}

/**
 * 連番の桁数を 1〜8 の整数に収める（巨大な値で padStart が例外にならないように）
 * @param {*} value
 * @returns {number}
 */
function normalizeDigits(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1) return 4;
    return Math.min(8, Math.floor(n));
}

const DOC_SEQ_ID_RE = /^(estimate|purchase_order|invoice|delivery_note|sales_slip|purchase_slip|receipt)_(\d{4})$/;

/**
 * 帳票番号から、連番（doc_sequences）を作り直す。既存の連番より小さくはしない。
 * インポート後に、取り込んだ帳票と同じ番号を新しい帳票へ振らないために使う。
 * @param {Array} documents - 帳票（docType・docNumber・issueDate・createdAt）
 * @param {Array} sequences - 既存の連番 [{id: 'invoice_2026', lastNumber}]
 * @param {number} fiscalStartMonth - 決算期開始月
 * @returns {Array<{id: string, lastNumber: number}>}
 */
function rebuildDocSequences(documents, sequences, fiscalStartMonth) {
    const max = new Map();
    const bump = (id, n) => {
        if (!DOC_SEQ_ID_RE.test(id) || !Number.isSafeInteger(n) || n < 0 || n > MAX_DOC_SEQUENCE) return;
        if (!max.has(id) || n > max.get(id)) max.set(id, n);
    };
    (sequences || []).forEach(seq => { if (seq) bump(seq.id, seq.lastNumber); });
    (documents || []).forEach(doc => {
        if (!doc || typeof doc.docNumber !== 'string') return;
        let dateStr = isValidDateString(doc.issueDate) ? doc.issueDate : null;
        if (!dateStr && typeof doc.createdAt === 'string' && !isNaN(Date.parse(doc.createdAt))) {
            dateStr = formatLocalDate(new Date(doc.createdAt));
        }
        const fy = getFiscalYear(dateStr, fiscalStartMonth || 4);
        if (fy === null) return;
        // 年度を含む番号は年度の後ろの数字、含まない番号は末尾の数字を連番とみなす
        const m = new RegExp(`${fy}[-_]?(\\d+)$`).exec(doc.docNumber) || /(\d+)$/.exec(doc.docNumber);
        if (!m) return;
        bump(`${doc.docType}_${fy}`, parseInt(m[1], 10));
    });
    return Array.from(max, ([id, lastNumber]) => ({ id, lastNumber }));
}

/**
 * 取引先コードを生成する
 * @param {Array<string>} existingCodes - 既存のコード配列
 * @returns {string} 新しいコード (P0001〜)
 */
function generatePartnerCode(existingCodes) {
    let max = 0;
    (existingCodes || []).forEach(code => {
        if (typeof code !== 'string') return;
        const m = code.match(/^P(\d+)$/);
        if (m) {
            const n = parseInt(m[1], 10);
            if (n > max) max = n;
        }
    });
    if (max >= 9999) {
        throw new Error('取引先コードが上限に達しました');
    }
    return 'P' + String(max + 1).padStart(4, '0');
}

/**
 * 品目コードを生成する
 * @param {Array<string>} existingCodes - 既存のコード配列
 * @returns {string} 新しいコード (I0001〜)
 */
function generateItemCode(existingCodes) {
    let max = 0;
    (existingCodes || []).forEach(code => {
        if (typeof code !== 'string') return;
        const m = code.match(/^I(\d+)$/);
        if (m) {
            const n = parseInt(m[1], 10);
            if (n > max) max = n;
        }
    });
    if (max >= 9999) {
        throw new Error('品目コードが上限に達しました');
    }
    return 'I' + String(max + 1).padStart(4, '0');
}

// ============================================================
// 3-3. 収入印紙
// ============================================================

/**
 * 印紙税額テーブル（第17号文書・売上代金の受取書。税抜金額ベース、上限値と税額のペア）
 * 出典: 国税庁 No.7141 印紙税額の一覧表（令和8年4月1日現在）
 */
const REVENUE_STAMP_TABLE = [
    { threshold: 49999, amount: 0 },
    { threshold: 1000000, amount: 200 },
    { threshold: 2000000, amount: 400 },
    { threshold: 3000000, amount: 600 },
    { threshold: 5000000, amount: 1000 },
    { threshold: 10000000, amount: 2000 },
    { threshold: 20000000, amount: 4000 },
    { threshold: 30000000, amount: 6000 },
    { threshold: 50000000, amount: 10000 },
    { threshold: 100000000, amount: 20000 },
    { threshold: 200000000, amount: 40000 },
    { threshold: 300000000, amount: 60000 },
    { threshold: 500000000, amount: 100000 },
    { threshold: 1000000000, amount: 150000 },
    { threshold: Infinity, amount: 200000 }
];

/**
 * 収入印紙が必要かどうかを判定する
 * クレジットカード払いの領収書は、金銭の受取書に当たらないので不要（領収書に「クレジットカード利用」と書く）。
 * @param {number} taxExclusiveAmount - 税抜金額
 * @param {string} [paymentMethod] - 支払方法
 * @returns {boolean}
 */
function isRevenueStampRequired(taxExclusiveAmount, paymentMethod) {
    if (paymentMethod === 'credit_card') return false;
    return taxExclusiveAmount >= 50000;
}

/**
 * 必要な収入印紙税額を取得する
 * @param {number} taxExclusiveAmount - 税抜金額
 * @param {string} [paymentMethod] - 支払方法
 * @returns {number} 印紙税額（0 = 不要）
 */
function getRevenueStampAmount(taxExclusiveAmount, paymentMethod) {
    if (!isRevenueStampRequired(taxExclusiveAmount, paymentMethod)) return 0;
    for (const row of REVENUE_STAMP_TABLE) {
        if (taxExclusiveAmount <= row.threshold) {
            return row.amount;
        }
    }
    return 200000;
}

/**
 * 以前に保存したクレジットカード払いの領収書で、印紙の欄（要否・税額）が残っているものを、
 * 今の規則（クレジットカード払いは印紙が要らない）どおりに直した写しを返す。
 * 金額など他の値は変えない。直す必要が無ければ null（2026-12-07 依頼者の決定）
 * @param {Object} doc - 帳票
 * @returns {Object|null}
 */
function fixCreditCardReceiptStamp(doc) {
    if (!doc || doc.docType !== 'receipt' || doc.paymentMethod !== 'credit_card') return null;
    const hasRequired = Object.prototype.hasOwnProperty.call(doc, 'revenueStampRequired');
    const hasAmount = Object.prototype.hasOwnProperty.call(doc, 'revenueStampAmount');
    if (!hasRequired && !hasAmount) return null;
    if (doc.revenueStampRequired === false && doc.revenueStampAmount === 0) return null;
    return { ...doc, revenueStampRequired: false, revenueStampAmount: 0 };
}

// ============================================================
// 3-4. バリデーション
// ============================================================

/**
 * 品目入力を検証する
 * @param {Object} item
 * @returns {Object} {valid: boolean, errors: string[]}
 */
function validateItem(item) {
    const errors = [];
    if (!item.name || !item.name.trim()) {
        errors.push('品目名は必須です');
    }
    const validRates = ['standard', 'reduced', 'exempt'];
    if (!item.taxRateType || !validRates.includes(item.taxRateType)) {
        errors.push('税区分が不正です');
    }
    if (item.defaultUnitPrice != null) {
        if (typeof item.defaultUnitPrice !== 'number' || !Number.isFinite(item.defaultUnitPrice)) {
            errors.push('デフォルト単価は数値で入力してください');
            return { valid: false, errors };
        }
        if (item.defaultUnitPrice < 0) errors.push('デフォルト単価は0以上にしてください');
        if (!Number.isInteger(item.defaultUnitPrice)) errors.push('デフォルト単価は整数にしてください');
    }
    return { valid: errors.length === 0, errors };
}

/**
 * 取引先入力を検証する
 * @param {Object} partner
 * @returns {Object} {valid: boolean, errors: string[]}
 */
function validatePartner(partner) {
    const errors = [];
    if (!partner.name || !partner.name.trim()) {
        errors.push('取引先名は必須です');
    }
    if (partner.name && partner.name.length > 100) {
        errors.push('取引先名は100文字以内にしてください');
    }
    if (!partner.partnerType || !['customer', 'supplier', 'both'].includes(partner.partnerType)) {
        errors.push('取引先区分（得意先/仕入先/両方）を選択してください');
    }
    if (partner.nameKana && !/^[ぁ-んー\s]+$/.test(partner.nameKana)) {
        errors.push('ふりがなはひらがなで入力してください');
    }
    if (partner.phone && !/^[\d-]{7,15}$/.test(partner.phone)) {
        errors.push('電話番号の形式が正しくありません');
    }
    if (partner.invoiceRegNumber && !validateInvoiceRegNumber(partner.invoiceRegNumber).valid) {
        errors.push('適格請求書発行事業者登録番号の形式が正しくありません（T+13桁の数字）');
    }
    if (partner.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(partner.email)) {
        errors.push('メールアドレスの形式が正しくありません');
    }
    if (partner.zipCode && !/^\d{3}-?\d{4}$/.test(partner.zipCode)) {
        errors.push('郵便番号の形式が正しくありません（例: 123-4567）');
    }
    return { valid: errors.length === 0, errors };
}

/**
 * インボイス登録番号を検証する
 * @param {string} regNumber - T+13桁
 * @returns {Object} {valid: boolean, errors: string[]}
 */
function validateInvoiceRegNumber(regNumber) {
    const errors = [];
    if (!regNumber) {
        return { valid: true, errors }; // 任意項目
    }
    if (!/^T\d{13}$/.test(regNumber)) {
        errors.push('登録番号はT+13桁の数字で入力してください（例: T1234567890123）');
    }
    return { valid: errors.length === 0, errors };
}

// ============================================================
// ステータス
// ============================================================

/** 画面で選べるステータス */
const SELECTABLE_DOC_STATUSES = ['draft', 'issued', 'sent', 'accepted', 'void'];
/** 以前の版の仕様にあったステータス（既存データのために引き続き通す。画面では選べない） */
const LEGACY_DOC_STATUSES = ['paid', 'cancelled'];
const VALID_DOC_STATUSES = SELECTABLE_DOC_STATUSES.concat(LEGACY_DOC_STATUSES);
const DOC_STATUS_LABELS = {
    draft: '下書き', issued: '発行済', sent: '送付済',
    accepted: '受領済', void: '無効',
    paid: '入金済', cancelled: '取消'
};

/** 数量の上限（9,999万9,999.99） */
const MAX_QUANTITY = 99999999.99;
/** 単価・金額の上限（1兆円） */
const MAX_UNIT_PRICE = 1000000000000;

/** 小数第2位までか */
function hasAtMostTwoDecimals(n) {
    return Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
}

/**
 * 帳票入力を検証する
 * @param {Object} doc
 * @returns {Object} {valid: boolean, errors: string[]}
 */
function validateDocument(doc) {
    const errors = [];
    const validTypes = ['estimate', 'purchase_order', 'invoice', 'delivery_note', 'sales_slip', 'purchase_slip', 'receipt'];

    if (!doc.docType || !validTypes.includes(doc.docType)) {
        errors.push('帳票種別が不正です');
    }
    if (doc.status) {
        if (!VALID_DOC_STATUSES.includes(doc.status)) {
            errors.push('ステータスが不正です');
        }
    }
    if (typeof doc.notes === 'string' && doc.notes.length > 2000) {
        errors.push('備考は2000文字以内にしてください');
    }
    if (!doc.lineItems || doc.lineItems.length === 0) {
        if (doc.docType !== 'receipt') {
            errors.push('明細を1行以上入力してください');
        }
    }
    if (doc.lineItems) {
        const validTaxRateTypes = ['standard', 'reduced', 'exempt'];
        doc.lineItems.forEach((line, i) => {
            const q = line.quantity;
            if (typeof q !== 'number' || !Number.isFinite(q) || q < 0) {
                errors.push(`明細${i + 1}行目: 数量は0以上の値を入力してください`);
            } else {
                if (!hasAtMostTwoDecimals(q)) {
                    errors.push(`明細${i + 1}行目: 数量の小数点以下は2桁までです`);
                }
                if (q > MAX_QUANTITY) {
                    errors.push(`明細${i + 1}行目: 数量が大きすぎます`);
                }
            }
            const p = line.unitPrice;
            if (typeof p !== 'number' || !Number.isFinite(p) || p < 0) {
                errors.push(`明細${i + 1}行目: 単価は0以上の値を入力してください`);
            } else {
                if (!Number.isInteger(p)) {
                    errors.push(`明細${i + 1}行目: 単価は整数で入力してください`);
                }
                if (p > MAX_UNIT_PRICE) {
                    errors.push(`明細${i + 1}行目: 単価が大きすぎます`);
                }
            }
            if (line.taxRateType && !validTaxRateTypes.includes(line.taxRateType)) {
                errors.push(`明細${i + 1}行目: 税区分が不正です`);
            }
        });
    }
    return { valid: errors.length === 0, errors };
}

// ============================================================
// 表示設定
// ============================================================

const DOC_TYPES = ['estimate', 'purchase_order', 'invoice', 'delivery_note', 'sales_slip', 'purchase_slip', 'receipt'];
/** 帳票タブの表示・非表示を切り替えられる種別（領収書は常に表示） */
const CONFIGURABLE_DOC_TYPES = ['estimate', 'purchase_order', 'invoice', 'delivery_note', 'sales_slip', 'purchase_slip'];
const DISPLAY_SETTINGS_DEFAULTS = Object.freeze({
    defaultDocType: 'estimate', dateFormat: 'japanese', showSeal: true, showBank: true, estimateValidDays: 30
});

/**
 * 保存されている表示設定を、画面で使える値だけに直す（壊れた値で起動不能にしない）
 * @param {*} raw
 * @returns {Object} {defaultDocType, dateFormat, showSeal, showBank, estimateValidDays, hiddenDocTypes}
 */
function normalizeDisplaySettings(raw) {
    const s = isPlainObject(raw) ? raw : {};
    const days = s.estimateValidDays;
    return {
        defaultDocType: DOC_TYPES.includes(s.defaultDocType) ? s.defaultDocType : DISPLAY_SETTINGS_DEFAULTS.defaultDocType,
        dateFormat: ['japanese', 'western'].includes(s.dateFormat) ? s.dateFormat : DISPLAY_SETTINGS_DEFAULTS.dateFormat,
        showSeal: s.showSeal !== false,
        showBank: s.showBank !== false,
        estimateValidDays: (Number.isInteger(days) && days >= 1 && days <= 365) ? days : DISPLAY_SETTINGS_DEFAULTS.estimateValidDays,
        hiddenDocTypes: Array.isArray(s.hiddenDocTypes)
            ? s.hiddenDocTypes.filter(t => CONFIGURABLE_DOC_TYPES.includes(t))
            : []
    };
}

// ============================================================
// インポートの検証（全件・全項目）
// ============================================================

/** インポートできるファイルの上限 */
const IMPORT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const IMPORT_MAX_ERRORS = 5;
const IMPORT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IMPORT_MAX_COUNTS = { partners: 10000, items: 10000, documents: 100000, docSequences: 1000 };
const IMPORT_ARRAY_LABELS = { partners: '取引先', items: '品目', documents: '帳票', docSequences: '連番' };
const PAYMENT_METHODS = ['bank_transfer', 'cash', 'check', 'credit_card', 'other'];
const TAX_RATE_TYPES = ['standard', 'reduced', 'exempt'];

/**
 * ファイルの大きさを検証する（file.text() の前に呼ぶ）
 * @param {number} size - バイト数
 * @returns {string|null} エラー文。問題なければ null
 */
function checkImportFileSize(size) {
    if (typeof size !== 'number' || !(size <= IMPORT_MAX_FILE_BYTES)) {
        return `ファイルが大きすぎます（上限 ${IMPORT_MAX_FILE_BYTES / 1024 / 1024}MB）`;
    }
    return null;
}

function isPlainObject(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isUnset(v) {
    return v === undefined || v === null || v === '';
}

const F = {
    id: (required = true) => ({ kind: 'id', required }),
    str: (max, required = false) => ({ kind: 'str', max, required }),
    date: () => ({ kind: 'date' }),
    datetime: () => ({ kind: 'datetime' }),
    int: (min, max, required = false) => ({ kind: 'int', min, max, required }),
    num: (min, max) => ({ kind: 'num', min, max }),
    bool: () => ({ kind: 'bool' }),
    oneOf: (values, required = false) => ({ kind: 'enum', values, required }),
    custom: (check) => ({ kind: 'custom', check })
};

const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})?$/;

/**
 * 1つの値を検証する
 * @returns {{ error: string|null, value: * }}
 */
function checkImportValue(value, spec) {
    if (spec.kind === 'custom') return spec.check(value);
    if (isUnset(value)) {
        if (spec.required) return { error: '必須です', value };
        return { error: null, value: value === undefined ? undefined : value };
    }
    switch (spec.kind) {
        case 'id':
            return (typeof value === 'string' && IMPORT_ID_RE.test(value))
                ? { error: null, value }
                : { error: '半角英数字・ハイフン・下線の1〜64文字ではありません', value };
        case 'str':
            if (typeof value !== 'string') return { error: '文字列ではありません', value };
            if (value.length > spec.max) return { error: `${spec.max}文字を超えています`, value };
            return { error: null, value };
        case 'date':
            return isValidDateString(value)
                ? { error: null, value }
                : { error: 'YYYY-MM-DD 形式の実在する日付ではありません', value };
        case 'datetime':
            return (typeof value === 'string' && DATETIME_RE.test(value) && !isNaN(Date.parse(value)))
                ? { error: null, value }
                : { error: '日時の形式が不正です', value };
        case 'int':
            return (typeof value === 'number' && Number.isSafeInteger(value) && value >= spec.min && value <= spec.max)
                ? { error: null, value }
                : { error: `${spec.min}〜${spec.max}の整数ではありません`, value };
        case 'num':
            return (typeof value === 'number' && Number.isFinite(value) && value >= spec.min && value <= spec.max)
                ? { error: null, value }
                : { error: `${spec.min}〜${spec.max}の数ではありません`, value };
        case 'bool':
            return typeof value === 'boolean'
                ? { error: null, value }
                : { error: '真偽値ではありません', value };
        case 'enum':
            return spec.values.includes(value)
                ? { error: null, value }
                : { error: `${spec.values.join(' / ')} のいずれでもありません`, value };
        default:
            return { error: '検証できない項目です', value };
    }
}

/**
 * 既知の項目だけを検証して新しいオブジェクトへ写す（__proto__ などの未知のキーは落ちる）
 * @returns {{ errors: Array<{field: string, message: string}>, value: object }}
 */
function normalizeBySchema(obj, schema) {
    const errors = [];
    const value = {};
    for (const field of Object.keys(schema)) {
        const raw = Object.prototype.hasOwnProperty.call(obj, field) ? obj[field] : undefined;
        const r = checkImportValue(raw, schema[field]);
        if (r.error) errors.push({ field, message: r.error });
        else if (r.value !== undefined) value[field] = r.value;
    }
    return { errors, value };
}

/** 入れ子のオブジェクト（null 可）を schema で検証する custom */
function nestedObject(schema) {
    return (value) => {
        if (value === undefined || value === null) return { error: null, value };
        if (!isPlainObject(value)) return { error: 'オブジェクトではありません', value };
        const r = normalizeBySchema(value, schema);
        if (r.errors.length) return { error: `${r.errors[0].field}: ${r.errors[0].message}`, value };
        return { error: null, value: r.value };
    };
}

/** 配列の各要素を schema で検証する custom */
function arrayOf(max, schema, required) {
    return (value) => {
        if (value === undefined || value === null) {
            return required ? { error: '必須です', value } : { error: null, value: undefined };
        }
        if (!Array.isArray(value)) return { error: '配列ではありません', value };
        if (value.length > max) return { error: `${max}件を超えています`, value };
        const out = [];
        for (let i = 0; i < value.length; i++) {
            if (!isPlainObject(value[i])) return { error: `${i + 1}件目がオブジェクトではありません`, value };
            const r = normalizeBySchema(value[i], schema);
            if (r.errors.length) return { error: `${i + 1}件目の ${r.errors[0].field}: ${r.errors[0].message}`, value };
            out.push(r.value);
        }
        return { error: null, value: out };
    };
}

const quantitySpec = F.custom((value) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_QUANTITY) {
        return { error: `0〜${MAX_QUANTITY}の数ではありません`, value };
    }
    if (!hasAtMostTwoDecimals(value)) return { error: '小数第2位までではありません', value };
    return { error: null, value };
});

const LINE_ITEM_SCHEMA = {
    id: F.str(100),
    sortOrder: F.int(0, 100000),
    name: F.str(200),
    description: F.str(1000),
    quantity: quantitySpec,
    unit: F.str(20),
    unitPrice: F.custom((value) => checkImportValue(value, F.int(0, MAX_UNIT_PRICE, true))),
    taxRateType: F.oneOf(TAX_RATE_TYPES),
    amount: F.int(0, Number.MAX_SAFE_INTEGER)
};

const TAX_SUMMARY_SCHEMA = {
    subtotal: F.int(0, Number.MAX_SAFE_INTEGER),
    taxDetails: F.custom(arrayOf(3, {
        rateType: F.oneOf(TAX_RATE_TYPES, true),
        rate: F.num(0, 1),
        taxableAmount: F.int(0, Number.MAX_SAFE_INTEGER),
        taxAmount: F.int(0, Number.MAX_SAFE_INTEGER)
    })),
    totalTax: F.int(0, Number.MAX_SAFE_INTEGER),
    total: F.int(0, Number.MAX_SAFE_INTEGER)
};

const PARTNER_SNAPSHOT_SCHEMA = {
    name: F.str(100), honorific: F.str(20), zipCode: F.str(20),
    address1: F.str(200), address2: F.str(200), contactPerson: F.str(100), invoiceRegNumber: F.str(20)
};

const SELLER_SNAPSHOT_SCHEMA = {
    companyName: F.str(100), invoiceRegNumber: F.str(20), zipCode: F.str(20), address: F.str(200),
    phone: F.str(30), fax: F.str(30), bankInfo: F.str(500), sealText: F.str(20), sealWrapCount: F.int(0, 10)
};

const PARTNER_SCHEMA = {
    id: F.id(),
    partnerCode: F.str(20),
    name: F.str(100, true),
    nameKana: F.str(100),
    partnerType: F.oneOf(['customer', 'supplier', 'both'], true),
    honorific: F.str(20),
    zipCode: F.str(20),
    address1: F.str(200),
    address2: F.str(200),
    phone: F.str(30),
    fax: F.str(30),
    email: F.str(254),
    contactPerson: F.str(100),
    invoiceRegNumber: F.str(20),
    paymentTerms: F.str(200),
    notes: F.str(2000),
    createdAt: F.datetime(),
    updatedAt: F.datetime()
};

const ITEM_SCHEMA = {
    id: F.id(),
    itemCode: F.str(20),
    name: F.str(200, true),
    description: F.str(1000),
    defaultUnitPrice: F.int(0, MAX_UNIT_PRICE),
    unit: F.str(20),
    taxRateType: F.oneOf(TAX_RATE_TYPES, true),
    sortOrder: F.int(-1000000000, 1000000000),
    createdAt: F.datetime(),
    updatedAt: F.datetime()
};

const DOCUMENT_SCHEMA = {
    id: F.id(),
    docType: F.oneOf(DOC_TYPES, true),
    docNumber: F.str(50),
    status: F.oneOf(VALID_DOC_STATUSES),
    issueDate: F.date(),
    partnerId: F.id(false),
    partnerSnapshot: F.custom(nestedObject(PARTNER_SNAPSHOT_SCHEMA)),
    lineItems: F.custom(arrayOf(1000, LINE_ITEM_SCHEMA, true)),
    taxSummary: F.custom(nestedObject(TAX_SUMMARY_SCHEMA)),
    notes: F.str(2000),
    internalMemo: F.str(2000),
    sellerSnapshot: F.custom(nestedObject(SELLER_SNAPSHOT_SCHEMA)),
    validUntil: F.date(),
    dueDate: F.date(),
    deliveryDate: F.date(),
    receiptOf: F.str(200),
    paymentMethod: F.oneOf(PAYMENT_METHODS),
    revenueStampRequired: F.bool(),
    revenueStampAmount: F.int(0, 1000000),
    sourceDocId: F.id(false),
    sourceDocType: F.oneOf(DOC_TYPES),
    sourceDocNumber: F.str(50),
    childDocIds: F.custom((value) => {
        if (value === undefined || value === null) return { error: null, value: undefined };
        if (!Array.isArray(value) || value.length > 1000 || value.some(v => typeof v !== 'string' || !IMPORT_ID_RE.test(v))) {
            return { error: 'id の配列ではありません', value };
        }
        return { error: null, value: value.slice() };
    }),
    createdAt: F.datetime(),
    updatedAt: F.datetime()
};

const DOC_SEQUENCE_SCHEMA = {
    id: F.str(60, true),
    lastNumber: F.int(0, MAX_DOC_SEQUENCE, true)
};

const SETTINGS_SCHEMAS = {
    company_info: {
        companyName: F.str(100), invoiceRegNumber: F.custom((value) => {
            if (isUnset(value)) return { error: null, value };
            return (typeof value === 'string' && /^T\d{13}$/.test(value))
                ? { error: null, value } : { error: 'T+13桁の数字ではありません', value };
        }),
        zipCode: F.str(20), address: F.str(200), phone: F.str(30), fax: F.str(30),
        bankInfo: F.str(500), sealText: F.str(20), sealWrapCount: F.int(0, 10), fiscalStartMonth: F.int(1, 12)
    },
    tax_settings: {
        standardRate: F.num(0, 1), reducedRate: F.num(0, 1),
        roundingMethod: F.oneOf(['floor', 'round', 'ceil']), calcMethod: F.oneOf(['per_line', 'per_total'])
    },
    display_settings: {
        defaultDocType: F.oneOf(DOC_TYPES), dateFormat: F.oneOf(['japanese', 'western']),
        showSeal: F.bool(), showBank: F.bool(), estimateValidDays: F.int(1, 365),
        hiddenDocTypes: F.custom((value) => {
            if (value === undefined || value === null) return { error: null, value: undefined };
            if (!Array.isArray(value) || value.some(t => !CONFIGURABLE_DOC_TYPES.includes(t))) {
                return { error: `${CONFIGURABLE_DOC_TYPES.join(' / ')} の配列ではありません`, value };
            }
            return { error: null, value: value.slice() };
        })
    }
};

const NUMBER_FORMAT_SCHEMA = {
    prefix: F.str(10), separator: F.custom((value) => {
        if (value === undefined) return { error: null, value };
        return ['-', '_', ''].includes(value) ? { error: null, value } : { error: '- / _ / なし のいずれでもありません', value };
    }),
    includeYear: F.bool(), digits: F.int(1, 8)
};

function normalizeSettings(raw, push) {
    if (raw === undefined || raw === null) return {};
    if (!isPlainObject(raw)) { push('settings: オブジェクトではありません'); return {}; }
    const out = {};
    for (const key of Object.keys(raw)) {
        const value = raw[key];
        if (key === 'number_format') {
            if (!isPlainObject(value)) { push('settings.number_format: オブジェクトではありません'); continue; }
            const nf = {};
            for (const type of Object.keys(value)) {
                if (!DOC_TYPES.includes(type)) { push(`settings.number_format: 未知の帳票種別「${type}」があります`); continue; }
                if (!isPlainObject(value[type])) { push(`settings.number_format.${type}: オブジェクトではありません`); continue; }
                const r = normalizeBySchema(value[type], NUMBER_FORMAT_SCHEMA);
                r.errors.forEach(e => push(`settings.number_format.${type} の「${e.field}」: ${e.message}`));
                nf[type] = r.value;
            }
            out.number_format = nf;
        } else if (Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMAS, key)) {
            if (!isPlainObject(value)) { push(`settings.${key}: オブジェクトではありません`); continue; }
            const r = normalizeBySchema(value, SETTINGS_SCHEMAS[key]);
            r.errors.forEach(e => push(`settings.${key} の「${e.field}」: ${e.message}`));
            out[key] = r.value;
        } else {
            push(`settings: 未知の設定「${key}」があります`);
        }
    }
    return out;
}

/**
 * インポートデータを全件・全項目で検証する。1件でも不正があればファイル全体を拒否する。
 * 正常なら、既知の項目だけを写した正規化データを返す。
 * @param {Object} data - JSON.parse したインポートデータ
 * @param {Object} [options]
 * @param {Iterable<string>} [options.existingPartnerIds] - DB に既にある取引先ID
 * @returns {{valid: boolean, errors: string[], error?: string, counts: Object, data?: Object}}
 */
function validateImportData(data, options) {
    const opts = options || {};
    const counts = { partners: 0, items: 0, documents: 0, settings: 0, sequences: 0 };
    const fail = (errors) => ({ valid: false, errors, error: errors.join('\n'), counts });

    if (!isPlainObject(data)) return fail(['データ形式が不正です']);
    if (data.appName !== 'pado') return fail(['pado形式ではありません']);
    for (const key of ['partners', 'items', 'documents', 'docSequences']) {
        if (data[key] !== undefined && data[key] !== null && !Array.isArray(data[key])) {
            return fail([`${IMPORT_ARRAY_LABELS[key]}データの形式が不正です`]);
        }
        if (Array.isArray(data[key]) && data[key].length > IMPORT_MAX_COUNTS[key]) {
            return fail([`${IMPORT_ARRAY_LABELS[key]}データが${IMPORT_MAX_COUNTS[key]}件を超えています`]);
        }
    }

    const errors = [];
    const full = () => errors.length >= IMPORT_MAX_ERRORS;
    const push = (msg) => { if (!full()) errors.push(msg); };

    for (const field of ['version', 'exportedAt']) {
        const r = checkImportValue(data[field], F.str(100));
        if (r.error) push(`${field}: ${r.error}`);
    }

    const normalizeArray = (key, schema, uniqueFields, extraCheck) => {
        const src = Array.isArray(data[key]) ? data[key] : [];
        const out = [];
        const seen = {};
        uniqueFields.forEach(f => { seen[f] = new Set(); });
        for (let i = 0; i < src.length && !full(); i++) {
            const where = `${IMPORT_ARRAY_LABELS[key]}の${i + 1}件目（${key}[${i}]）`;
            const item = src[i];
            if (!isPlainObject(item)) { push(`${where}: オブジェクトではありません`); continue; }
            const r = normalizeBySchema(item, schema);
            r.errors.forEach(e => push(`${where}の「${e.field}」: ${e.message}`));
            if (r.errors.length) continue;
            const dup = uniqueFields.find(f => r.value[f] !== undefined && r.value[f] !== '' && seen[f].has(r.value[f]));
            if (dup) { push(`${where}の「${dup}」: 同じファイルの中で重複しています`); continue; }
            uniqueFields.forEach(f => { if (r.value[f] !== undefined && r.value[f] !== '') seen[f].add(r.value[f]); });
            if (extraCheck) {
                const msg = extraCheck(r.value);
                if (msg) { push(`${where}の${msg}`); continue; }
            }
            out.push(r.value);
        }
        return { out, ids: seen.id };
    };

    const partners = normalizeArray('partners', PARTNER_SCHEMA, ['id', 'partnerCode']);
    const partnerIds = new Set([...(opts.existingPartnerIds || []), ...partners.ids]);
    const items = normalizeArray('items', ITEM_SCHEMA, ['id', 'itemCode']);
    // 別の id で同じ帳票番号を持つ帳票も重複として拒否する（空の番号は対象外）
    const documents = normalizeArray('documents', DOCUMENT_SCHEMA, ['id', 'docNumber'], (d) =>
        (d.partnerId && !partnerIds.has(d.partnerId)) ? '「partnerId」: 既存にもファイル内にも無い取引先を指しています' : null);
    const sequences = normalizeArray('docSequences', DOC_SEQUENCE_SCHEMA, ['id']);
    const settings = normalizeSettings(data.settings, push);

    if (errors.length) return fail(errors);

    counts.partners = partners.out.length;
    counts.items = items.out.length;
    counts.documents = documents.out.length;
    counts.settings = Object.keys(settings).length;
    counts.sequences = sequences.out.length;
    return {
        valid: true,
        errors: [],
        counts,
        data: {
            appName: 'pado',
            partners: partners.out,
            items: items.out,
            documents: documents.out,
            docSequences: sequences.out,
            settings
        }
    };
}

// ============================================================
// 3-5. フォーマット
// ============================================================

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * "YYYY-MM-DD" を実在する日付として解釈し、ローカル時刻の0時の Date を返す
 * （new Date('YYYY-MM-DD') は UTC と解釈され、西側のタイムゾーンで前日になるため使わない）
 * @param {*} str
 * @returns {Date|null} 形式が違う・実在しない日付なら null
 */
function parseDateOnly(str) {
    if (typeof str !== 'string') return null;
    const m = DATE_ONLY_RE.exec(str);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const date = new Date(y, mo - 1, d);
    date.setFullYear(y); // 0〜99年が1900年代に読み替えられるのを防ぐ
    if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
    return date;
}

/**
 * "YYYY-MM-DD" 形式で実在する日付か
 * @param {*} str
 * @returns {boolean}
 */
function isValidDateString(str) {
    return parseDateOnly(str) !== null;
}

/**
 * ローカルの年月日を "YYYY-MM-DD" にする（toISOString は UTC なので、日本の0〜9時に前日になる）
 * @param {Date} [date] - 省略時は現在
 * @returns {string}
 */
function formatLocalDate(date) {
    const d = date || new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 日付の文字列を Date にする。"YYYY-MM-DD" はローカル日付として読む */
function toLocalDate(dateStr) {
    const d = parseDateOnly(dateStr);
    if (d) return d;
    if (typeof dateStr !== 'string' || DATE_ONLY_RE.test(dateStr)) return null;
    const other = new Date(dateStr);
    return isNaN(other.getTime()) ? null : other;
}

/** 和暦テーブル（元号の開始日はローカル日付） */
const ERA_TABLE = [
    { name: '令和', start: new Date(2019, 4, 1) },
    { name: '平成', start: new Date(1989, 0, 8) },
    { name: '昭和', start: new Date(1926, 11, 25) },
    { name: '大正', start: new Date(1912, 6, 30) },
    { name: '明治', start: new Date(1868, 0, 25) }
];

/**
 * 日付を和暦に変換する
 * @param {string} dateStr - 'YYYY-MM-DD'
 * @returns {string} '令和X年M月D日'
 */
function formatDateJapanese(dateStr) {
    if (!dateStr) return '';
    const d = toLocalDate(dateStr);
    if (!d) return dateStr;

    for (const era of ERA_TABLE) {
        if (d >= era.start) {
            const year = d.getFullYear() - era.start.getFullYear() + 1;
            const yearStr = year === 1 ? '元' : String(year);
            return `${era.name}${yearStr}年${d.getMonth() + 1}月${d.getDate()}日`;
        }
    }
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/**
 * 金額を通貨書式にフォーマットする（3桁カンマ区切り）
 * @param {number} amount
 * @returns {string} '1,234,567'
 */
function formatCurrency(amount) {
    if (amount == null || isNaN(amount)) return '0';
    return Math.floor(amount).toLocaleString('ja-JP');
}

/**
 * 金額を円表記にフォーマットする
 * @param {number} amount
 * @returns {string} '¥1,234,567'
 */
function formatYen(amount) {
    return '¥' + formatCurrency(amount);
}

/**
 * 日付を YYYY/MM/DD 形式にフォーマットする
 * @param {string} dateStr - 'YYYY-MM-DD'
 * @returns {string} 'YYYY/MM/DD' or '---'
 */
function formatDate(dateStr) {
    const d = toLocalDate(dateStr);
    if (!d) return '---';
    return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 月末日を返す
 * @param {string} dateStr - 'YYYY-MM-DD'
 * @returns {string} 'YYYY-MM-DD' or '---'
 */
function endOfMonth(dateStr) {
    const d = toLocalDate(dateStr);
    if (!d) return '---';
    const y = d.getFullYear(), m = d.getMonth();
    const last = new Date(y, m + 1, 0);
    return `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}-${String(last.getDate()).padStart(2, '0')}`;
}

/**
 * 日付に日数を加算する
 * @param {string} dateStr - 'YYYY-MM-DD'
 * @param {number} days - 加算日数
 * @returns {string} 'YYYY-MM-DD' or '---'
 */
function addDays(dateStr, days) {
    const d = toLocalDate(dateStr);
    if (!d) return '---';
    d.setDate(d.getDate() + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * HTMLエスケープ
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
    // 0 や false も文字として出す（!str だと数量0が空になる）
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 角印テキストを指定文字数で折り返す
 * @param {string} text - 角印テキスト
 * @param {number} wrapCount - 1列あたりの文字数（0以下で折返しなし）
 * @returns {string} 改行区切りのテキスト
 */
function formatSealText(text, wrapCount) {
    if (!text || !wrapCount || wrapCount <= 0) return text || '';
    const chars = Array.from(text);
    const columns = [];
    for (let i = 0; i < chars.length; i += wrapCount) {
        columns.push(chars.slice(i, i + wrapCount).join(''));
    }
    return columns.join('\n');
}

// ============================================================
// 3-6. 帳票変換
// ============================================================

/** 帳票種別の日本語名 */
const DOC_TYPE_LABELS = {
    estimate: '見積書',
    purchase_order: '発注書',
    invoice: '請求書',
    delivery_note: '納品書',
    sales_slip: '売上伝票',
    purchase_slip: '仕入伝票',
    receipt: '領収書'
};

/** 変換可能な組み合わせ */
const CONVERSION_RULES = {
    estimate: ['invoice', 'purchase_order', 'delivery_note'],
    purchase_order: ['purchase_slip', 'delivery_note'],
    invoice: ['receipt', 'sales_slip'],
    delivery_note: ['invoice', 'sales_slip'],
    sales_slip: ['invoice', 'receipt'],
    purchase_slip: [],
    receipt: []
};

/**
 * 帳票間のデータを引き継いで新帳票を作成する
 * @param {Object} sourceDoc - 変換元帳票
 * @param {string} targetDocType - 変換先の帳票種別
 * @param {Object} companyInfo - 自社情報
 * @param {Object} taxSettings - 税設定
 * @returns {Object} 変換後の帳票データ（未保存）
 */
function buildConvertedDocument(sourceDoc, targetDocType, companyInfo, taxSettings) {
    const now = formatLocalDate();
    const converted = {
        docType: targetDocType,
        docNumber: '', // 保存時に採番
        status: 'draft',
        issueDate: now,
        partnerId: sourceDoc.partnerId,
        partnerSnapshot: sourceDoc.partnerSnapshot ? { ...sourceDoc.partnerSnapshot } : null,
        lineItems: sourceDoc.lineItems ? sourceDoc.lineItems.map(line => ({
            ...line,
            id: crypto.randomUUID ? crypto.randomUUID() : 'li_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)
        })) : [],
        notes: sourceDoc.notes || '',
        internalMemo: '',
        sourceDocId: sourceDoc.id,
        sourceDocType: sourceDoc.docType,
        sourceDocNumber: sourceDoc.docNumber,
        sellerSnapshot: companyInfo ? {
            companyName: companyInfo.companyName,
            invoiceRegNumber: companyInfo.invoiceRegNumber,
            zipCode: companyInfo.zipCode,
            address: companyInfo.address,
            phone: companyInfo.phone,
            bankInfo: companyInfo.bankInfo,
            sealText: companyInfo.sealText || '',
            sealWrapCount: companyInfo.sealWrapCount || 0
        } : null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };

    // 種別固有フィールドの設定
    if (targetDocType === 'invoice') {
        converted.dueDate = sourceDoc.dueDate || '';
        converted.paymentTerms = sourceDoc.paymentTerms || '';
    } else if (targetDocType === 'receipt') {
        // 領収書の場合、金額情報を但し書きに変換
        const summary = sourceDoc.taxSummary || calculateTaxSummary(sourceDoc.lineItems || [], taxSettings);
        converted.receiptOf = sourceDoc.receiptOf || '';
        converted.paymentMethod = sourceDoc.paymentMethod || '';
        converted.taxSummary = summary;
        converted.revenueStampRequired = isRevenueStampRequired(summary.subtotal, converted.paymentMethod);
        converted.revenueStampAmount = getRevenueStampAmount(summary.subtotal, converted.paymentMethod);
    } else if (targetDocType === 'delivery_note') {
        converted.deliveryDate = now;
    } else if (targetDocType === 'estimate') {
        // デフォルト30日有効
        converted.validUntil = addDays(now, 30);
    }

    // 税サマリー再計算
    if (converted.lineItems.length > 0 && targetDocType !== 'receipt') {
        converted.taxSummary = calculateTaxSummary(converted.lineItems, taxSettings);
    }

    return converted;
}

// ============================================================
// エクスポート（Node.js / ブラウザ両対応）
// ============================================================

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        calcLineAmount,
        applyRounding,
        calculateTaxSummary,
        DEFAULT_DOC_PREFIXES,
        getFiscalYear,
        generateDocNumber,
        generatePartnerCode,
        MAX_DOC_SEQUENCE,
        nextDocSequenceNumber,
        docNumberBase,
        generateItemCode,
        REVENUE_STAMP_TABLE,
        isRevenueStampRequired,
        getRevenueStampAmount,
        fixCreditCardReceiptStamp,
        validateItem,
        validatePartner,
        validateInvoiceRegNumber,
        validateDocument,
        validateImportData,
        ERA_TABLE,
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
        calcTaxAmount,
        resolveTaxSettings,
        normalizeDigits,
        rebuildDocSequences,
        SELECTABLE_DOC_STATUSES,
        LEGACY_DOC_STATUSES,
        VALID_DOC_STATUSES,
        DOC_STATUS_LABELS,
        DOC_TYPES,
        CONFIGURABLE_DOC_TYPES,
        normalizeDisplaySettings,
        checkImportFileSize,
        IMPORT_MAX_FILE_BYTES,
        parseDateOnly,
        isValidDateString,
        formatLocalDate
    };
}
