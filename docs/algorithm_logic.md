# アルゴリズム・ロジック仕様書 — パド帳票管理 (pado)

## 1. 消費税計算アルゴリズム

**ファイル**: `pado.calc.js`

浮動小数の掛け算・割り算で円を出さない。数量は小数第2位までなので100倍した整数、税率は1万分率の整数にして、整数の割り算と端数処理で計算する。

### 1.1 明細行の金額 (`calcLineAmount`)

```
入力: quantity（0以上、小数第2位まで）, unitPrice（0以上の整数）
出力: 金額（円・整数、1円未満は切り捨て）

1. q100 = round(quantity × 100)
2. IF unitPrice が整数 AND quantity × 100 が q100 とほぼ等しい（誤差 1e-6 未満）
     n = q100 × unitPrice
     IF n が安全な整数 THEN RETURN divideRounded(n, 100, 'floor')
3. RETURN floor(quantity × unitPrice)   // 旧版で保存した、条件に合わない値だけ
```

例: 0.29 × 100円 は、浮動小数では 28.999… で 28円になるが、本関数では 29 × 100 ÷ 100 = 29円。1.15 × 100円 = 115円、2.01 × 300円 = 603円。

### 1.2 消費税額 (`calcTaxAmount`)

```
入力: taxableAmount（円・整数）, rate（例 0.1）, method（'floor' | 'round' | 'ceil'）
出力: 消費税額（円・整数）

1. bp = round(rate × 10000)          // 0.1 → 1000、0.08 → 800
2. RETURN divideRounded(taxableAmount × bp, 10000, method)
```

`divideRounded(n, d, method)` は 0以上の整数 n を d で割った商と余りから、切り捨て・四捨五入（余り×2 ≥ d で繰り上げ）・切り上げを決める。

### 1.3 税率別の集計 (`calculateTaxSummary`)

```
入力: lineItems, taxSettings { standardRate, reducedRate, roundingMethod, calcMethod }
出力: { subtotal, taxDetails: [{ rateType, rate, taxableAmount, taxAmount }], totalTax, total }

1. 税率は数値ならそのまま使う（0% を 10% に置き換えない）。無ければ 0.1 / 0.08
2. calcMethod が 'per_line' のときだけ明細行ごと。それ以外（未設定を含む）は 'per_total'
3. 明細行の金額を税区分（standard / reduced / exempt）ごとに合計する
4. per_total: 税区分ごとの合計に calcTaxAmount を1回だけ掛ける
   per_line : 明細行ごとに calcTaxAmount を掛けて合計する
5. totalTax = 税額の合計、total = subtotal + totalTax
```

### 1.4 適格請求書での計算方式 (`resolveTaxSettings`)

```
入力: taxSettings, sellerRegNumber（自社の登録番号）
出力: 帳票の計算に使う taxSettings

1. IF sellerRegNumber が空でない THEN calcMethod = 'per_total' に置き換えて返す
2. それ以外は calcMethod が 'per_line' のときだけ 'per_line'、ほかは 'per_total'
```

根拠は国税庁 インボイスQ&A 問57（令和6年4月改訂）。「一の適格請求書につき、税率ごとに１回の端数処理を行う必要があります」とあり、明細行ごとに端数処理して合計する方法は認められていない。帳票の保存・編集画面の再計算・変換で使う。

#### 端数が生じる場合の差異例

| 品目 | 数量 | 単価 | 税区分 | 金額 |
|------|------|------|--------|------|
| 品目A | 1 | 999 | 10% | 999 |
| 品目B | 1 | 999 | 10% | 999 |
| 品目C | 1 | 999 | 10% | 999 |

- 明細行ごと（切り捨て）: 各行 99 円 → 消費税合計 297 円
- 合計に対して（切り捨て）: 2,997 × 10% = 299.7 → 299 円

### 1.5 保存済みの帳票の金額

明細の金額（`lineItems[].amount`）・税の集計（`taxSummary`）・印紙税額（`revenueStampAmount`）は保存時に計算して帳票に記録する。一覧・詳細・印刷は記録した値を表示し、計算し直さない。計算方式や印紙税額表を変えても、保存済みの帳票の表示と印刷は変わらない。編集画面で保存し直しても、明細の数量・単価・税区分（領収書は支払方法も）を変えていなければ、保存済みの金額をそのまま残す。これらを変えたときだけ計算し直し、合計が変わればそのことを保存後のメッセージで示す。

---

## 2. 帳票番号生成アルゴリズム

### 関数: `generateDocNumber(docType, lastNumber, format, fiscalYear)`

```
入力: docType, lastNumber（これまでの最大の連番）, format { prefix, separator, digits }, fiscalYear
出力: { docNumber, nextNumber }

1. prefix = format.prefix、無ければ種別の既定（QT・PO・INV・DN・SS・PS・RC など）
2. sep = format.separator が文字列ならそのまま（空文字 = 区切りなし）、それ以外は '-'
3. digits = normalizeDigits(format.digits)   // 1〜8 の整数。数でなければ 4
4. nextNumber = lastNumber + 1。MAX_DOC_SEQUENCE（99,999,999）を超えるなら例外（番号を作らない）
5. `${prefix}${sep}${fiscalYear}${sep}${連番}`（帳票番号は必ず年度を含める。以前の版で保存した設定の `includeYear: false` は読み捨てる）
```

### 年度 (`getFiscalYear`)

発行日（`YYYY-MM-DD`）を端末の地域の日付として読み、期首月より前の月なら前年を年度とする。日付として正しくない値なら `null` を返す。発行日が空のまま保存したときは、当日の日付で年度を決める（`QT-NaN-0001` にしない）。

### 保存時の採番

新規保存では、1つのトランザクションの中で次を行う。

1. `doc_sequences` から `${docType}_${年度}` の連番を読む
2. 番号のうち連番より前の部分（`docNumberBase`。接頭辞・区切り・年度）で始まる番号だけを、`documents` の `docNumber` 索引の範囲で読む
3. `nextDocSequenceNumber` で、読んだ番号のうち残りが数字だけのものの最大値と、1 の連番の大きいほうを求める（99,999,999 を超える番号は数えない）
4. その次を `generateDocNumber` で番号にし、連番を書き、帳票を追加する

既存の番号の最大値の次を1回で決めるので、既存の件数に依らず保存できる。試し直しは無い。

帳票番号は必ず年度を含める（2026-12-07 依頼者の決定）。年度ごとに連番は 1 から始まる（例: 期首4月なら 2026-03-31 発行は `INV-2025-0001`、2026-04-01 発行は `INV-2026-0001`）。

以前の版で「年度を含めない」設定のまま作った番号（`INV-0001` など）は書き換えない。その年度の連番の記録（`doc_sequences`）は年度ごとに持っていたので、同じ年度の新しい番号はその続きから振る（例: 2025 年度に `INV-0003` まで作っていれば、2025 年度の次は `INV-2025-0004`）。新しい番号は年度を含むので、区切りがあれば形が違い重ならない。区切りなしでは、年度なしの連番が `INV20260001` のように新しい番号と同じ文字列になりうるが、2・3 で同じ形の既存番号として数えるので、その次（`INV20260002`）から振り、重ならない。

### 連番の作り直し (`rebuildDocSequences`)

インポートとサンプルの取り込みの後、取り込んだ帳票と連番から連番を作り直す。

```
入力: documents, sequences, fiscalStartMonth
出力: [{ id: `${docType}_${年度}`, lastNumber }]

1. 既存と取り込んだ sequences の値を、id ごとの最大値として集める
2. 帳票ごとに年度を求め（発行日、無ければ作成日時）、帳票番号の連番を読む
     年度を含む番号: 年度の後ろの数字（`${年度}[-_]?(\d+)$`）
     含まない番号: 末尾の数字（`(\d+)$`）
3. id ごとに最大値を lastNumber とする。MAX_DOC_SEQUENCE を超える連番（桁あふれの番号）は使わない
```

---

## 3. 収入印紙税額判定アルゴリズム

### 関数: `isRevenueStampRequired(amount, paymentMethod)` / `getRevenueStampAmount(amount, paymentMethod)`

```
入力: amount（税抜金額）, paymentMethod（支払方法）
出力: 要否 / 印紙税額

1. IF paymentMethod === 'credit_card' THEN 不要（0円）
2. IF amount < 50,000 THEN 不要（0円）
3. REVENUE_STAMP_TABLE を上から見て、amount ≤ threshold となる最初の段の税額
```

| 税抜金額 | 印紙税額 |
|---------|---------|
| 5万円未満 | 非課税 |
| 100万円以下 | 200円 |
| 200万円以下 | 400円 |
| 300万円以下 | 600円 |
| 500万円以下 | 1,000円 |
| 1,000万円以下 | 2,000円 |
| 2,000万円以下 | 4,000円 |
| 3,000万円以下 | 6,000円 |
| 5,000万円以下 | 10,000円 |
| 1億円以下 | 20,000円 |
| 2億円以下 | 40,000円 |
| 3億円以下 | 60,000円 |
| 5億円以下 | 100,000円 |
| 10億円以下 | 150,000円 |
| 10億円超 | 200,000円 |

出典: 国税庁 タックスアンサー No.7141 の第17号文書の段（令和8年4月1日現在）。境界値は `pado.calc.test.js` の UT-ST で確かめている。

#### 重要な仕様

- **判定基準は税抜金額**: 消費税額が区分記載されている場合、消費税額を除いた金額で判定する
- **領収書のみに適用**: 他の帳票種別では収入印紙の判定は行わない
- **クレジットカード払い**: 信用取引のため金銭の受取書に当たらず非課税。印刷に「クレジットカード利用」と記載する
- **電子発行の場合**: 電子データとして発行された領収書は印紙税法上の「文書」に該当せず非課税だが、本アプリは印刷利用を前提とするため常に判定を行う

---

## 4. 帳票変換アルゴリズム

### 関数: `convertDocument(sourceDoc, targetDocType)`

**ファイル**: `pado.calc.js`（データマッピング部分）

#### アルゴリズム

```
入力: sourceDoc (object, 変換元帳票), targetDocType (string, 変換先種別)
出力: newDoc (object, 変換先帳票のテンプレート)

1. 変換可否チェック
   CONVERSION_MAP = {
     estimate:       ['invoice', 'purchase_order', 'delivery_note'],
     purchase_order: ['purchase_slip'],
     delivery_note:  ['sales_slip'],
     invoice:        ['receipt'],
     sales_slip:     ['invoice'],
     purchase_slip:  [],
     receipt:        []
   }
   IF targetDocType NOT IN CONVERSION_MAP[sourceDoc.docType]
     THROW "この帳票種別への変換はできません"

2. 共通フィールドコピー
   newDoc = {
     docType: targetDocType,
     partnerId: sourceDoc.partnerId,
     partnerName: sourceDoc.partnerName,
     issueDate: today(),          // 地域の日付（formatLocalDate）
     status: 'draft',
     sourceDocId: sourceDoc.id,
     sourceDocType: sourceDoc.docType,
     sourceDocNumber: sourceDoc.docNumber,
     lines: deepCopy(sourceDoc.lines),
     memo: sourceDoc.memo
   }

3. 種別固有フィールドのデフォルト設定
   SWITCH targetDocType:
     'estimate':
       newDoc.validUntil = addDays(today(), 30)
     'invoice':
       newDoc.paymentDeadline = endOfMonth(today())
     'purchase_order':
       newDoc.deliveryDate = null
     'delivery_note':
       newDoc.deliveryDate = today()
     'sales_slip':
       newDoc.description = ''
     'purchase_slip':
       newDoc.description = ''
     'receipt':
       newDoc.description = 'お品代として'
       newDoc.paymentMethod = sourceDoc.paymentMethod（あれば）
       印紙の要否と税額は paymentMethod を渡して判定する

4. 税の集計は resolveTaxSettings を通した設定で計算し直す
5. RETURN newDoc（id・帳票番号は持たない。保存時に採番する）
```

#### 変換可能マトリクス

| 変換元 ＼ 変換先 | 見積書 | 発注書 | 請求書 | 納品書 | 売上伝票 | 仕入伝票 | 領収書 |
|----------------|--------|--------|--------|--------|---------|---------|--------|
| 見積書 | - | ○ | ○ | ○ | - | - | - |
| 発注書 | - | - | - | - | - | ○ | - |
| 請求書 | - | - | - | - | - | - | ○ |
| 納品書 | - | - | - | - | ○ | - | - |
| 売上伝票 | - | - | ○ | - | - | - | - |
| 仕入伝票 | - | - | - | - | - | - | - |
| 領収書 | - | - | - | - | - | - | - |

---

## 5. 取引先コード自動生成アルゴリズム

### 関数: `generatePartnerCode(existingCodes)`

**ファイル**: `pado.calc.js`

#### アルゴリズム

```
入力: existingCodes (string[], 既存取引先コードの配列)
出力: nextCode (string, "P" + 4桁ゼロ埋め)

1. IF existingCodes が null/空 THEN RETURN "P0001"
2. numbers = existingCodes から /^P\d{4}$/ にマッチするものを数値化
3. IF numbers が空 THEN RETURN "P0001"
4. maxNum = numbers の最大値
5. nextNum = maxNum + 1
6. IF nextNum > 9999 THEN THROW "取引先コードが上限に達しました"
7. RETURN "P" + nextNum を4桁ゼロ埋め
```

#### 計算例

| 既存コード | 結果 | 備考 |
|-----------|------|------|
| `[]` | `P0001` | 初回 |
| `["P0001", "P0002"]` | `P0003` | 連番 |
| `["P0001", "P0003"]` | `P0004` | 飛び番あり（最大値+1） |
| `null` | `P0001` | null入力 |
| `["P9999"]` | Error | 上限超過 |

---

## 6. 品目コード自動生成アルゴリズム

### 関数: `generateItemCode(existingCodes)`

**ファイル**: `pado.calc.js`

#### アルゴリズム

```
入力: existingCodes (string[], 既存品目コードの配列)
出力: nextCode (string, "I" + 4桁ゼロ埋め)

1. IF existingCodes が null/空 THEN RETURN "I0001"
2. numbers = existingCodes から /^I\d{4}$/ にマッチするものを数値化
3. IF numbers が空 THEN RETURN "I0001"
4. maxNum = numbers の最大値
5. nextNum = maxNum + 1
6. IF nextNum > 9999 THEN THROW "品目コードが上限に達しました"
7. RETURN "I" + nextNum を4桁ゼロ埋め
```

---

## 7. 和暦変換アルゴリズム

### 関数: `toJapaneseEra(dateStr)`

**ファイル**: `pado.calc.js`

#### アルゴリズム

```
入力: dateStr (string, "YYYY-MM-DD" 形式)
出力: string (和暦文字列)

ERA_TABLE = [
  { name: '令和', start: '2019-05-01' },
  { name: '平成', start: '1989-01-08' },
  { name: '昭和', start: '1926-12-25' },
  { name: '大正', start: '1912-07-30' },
  { name: '明治', start: '1868-01-25' }
]

1. IF dateStr が無効 THEN RETURN '---'
2. FOR EACH era IN ERA_TABLE (新しい順):
     IF dateStr >= era.start:
       year = dateStr の年 - era.start の年 + 1
       (ただし era.start の年と同年の場合は元年)
       IF year === 1 THEN yearStr = '元'
       ELSE yearStr = String(year)
       RETURN `${era.name}${yearStr}年${month}月${day}日`
3. RETURN '---' (対応元号なし)
```

#### 変換例

| 入力 | 出力 |
|------|------|
| `'2026-03-01'` | `'令和8年3月1日'` |
| `'2019-05-01'` | `'令和元年5月1日'` |
| `'2019-04-30'` | `'平成31年4月30日'` |
| `'1989-01-08'` | `'平成元年1月8日'` |
| `'1989-01-07'` | `'昭和64年1月7日'` |

---

## 8. インボイス登録番号バリデーション

### 関数: `validateInvoiceNumber(number)`

**ファイル**: `pado.calc.js`

#### アルゴリズム

```
入力: number (string)
出力: { valid: boolean, error?: string }

1. IF number === null OR number === '' OR number === undefined
     RETURN { valid: true }  // 任意項目のため空は有効
2. IF typeof number !== 'string'
     RETURN { valid: false, error: '登録番号の形式が不正です' }
3. IF !/^T\d{13}$/.test(number)
     RETURN { valid: false, error: '登録番号はT+13桁の数字で入力してください' }
4. RETURN { valid: true }
```

---

## 9. インポートデータの検証

### 関数: `validateImportData(data, options)`

**ファイル**: `pado.calc.js`

```
入力: data（JSON を読んだ値）, { existingPartnerIds }
出力: { valid, errors（最大5件）, counts, data（正規化した値） }

1. オブジェクトで、appName === 'pado' であること
2. partners・items・documents・docSequences は配列で、件数の上限以内
3. 各レコードをスキーマで検証し、知らない値・型違い・長さ超過・範囲外を拒否する
     id は英数字と _ - のみ、ステータス・税区分・帳票種別は決まった値のみ、数量は小数2桁まで、単価・金額は整数
4. ファイルの中で id・取引先コード・品目コード・帳票番号（空は除く）が重なれば拒否する
5. 帳票の partnerId は、ファイルか既存データにある取引先であること
6. 設定は company_info・tax_settings・number_format・display_settings だけを受け付ける
7. 1件でも不正があれば valid = false（何も取り込まない）
```

取り込み自体（`script.js` の `importAllData`）は1つのトランザクションで行う。手順は `detailed_design.md` の「インポートの処理」を参照。

---

## 10. UUID生成

### 関数: `generateUUID()`

**ファイル**: `pado.calc.js`

#### アルゴリズム

```
1. IF crypto.randomUUID が利用可能
     RETURN crypto.randomUUID()
2. ELSE (フォールバック)
     テンプレート "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx" の各文字を:
     - 'x': ランダムな16進数 (0-f)
     - 'y': ランダムな16進数 (8, 9, a, b のいずれか)
     - '4': 固定値4 (UUID v4 識別子)
     に置換して返す
```

---

## 11. HTMLエスケープ

### 関数: `escapeHtml(str)`

**ファイル**: `pado.calc.js`

#### アルゴリズム

```
入力: str (any)
出力: エスケープ済み文字列

1. IF str が null / undefined THEN RETURN ''（数値の 0 は '0' にする）
   それ以外は String(str) にしてから置換する
2. 以下の置換を順番に適用:
   '&' → '&amp;'
   '<' → '&lt;'
   '>' → '&gt;'
   '"' → '&quot;'
   "'" → '&#039;'
3. RETURN 置換済み文字列
```

---

## 12. 日付ユーティリティ

- 「今日」は端末の地域の日付で作る（`formatLocalDate`）。`toISOString()` は UTC なので、日本時間の0時〜9時に前日になる
- `YYYY-MM-DD` の文字列は `parseDateOnly` で地域の日付として読む（`new Date('YYYY-MM-DD')` は UTC の0時になり、西の地域では前日にずれる）
- 和暦・年度・月末・日数の加算も同じ読み方で行う。`TZ=America/Los_Angeles` で動かすユニットテスト（UT-TZ）で確かめている

### 関数: `formatDate(dateStr)`

```
入力: dateStr (string | Date)
出力: "YYYY/MM/DD" 形式の文字列、不正な場合は "---"
```

### 関数: `formatDateJP(dateStr)`

```
入力: dateStr (string | Date)
出力: "YYYY年MM月DD日" 形式の文字列、不正な場合は "---"
```

### 関数: `endOfMonth(dateStr)`

```
入力: dateStr (string, "YYYY-MM-DD")
出力: その月の末日 ("YYYY-MM-DD")

1. date = parseDateOnly(dateStr)   // 地域の日付として読む
2. その月の翌月0日（= 末日）を地域の日付で作る
3. RETURN formatLocalDate(date)
```

### 関数: `addDays(dateStr, days)`

```
入力: dateStr (string, "YYYY-MM-DD"), days (integer)
出力: 加算後の日付 ("YYYY-MM-DD")
```

---

## 13. 金額フォーマット

### 関数: `formatCurrency(amount)`

```
入力: amount (number)
出力: "¥" + カンマ区切り文字列

例: formatCurrency(1234567) → "¥1,234,567"
例: formatCurrency(0) → "¥0"
```

実装: `'¥' + amount.toLocaleString('ja-JP')`

---

## 14. 角印テキスト折り返しアルゴリズム

### 関数: `formatSealText(text, wrapCount)`

**ファイル**: `pado.calc.js`

#### アルゴリズム

```
入力: text (string, 角印テキスト), wrapCount (number, 1列あたりの文字数)
出力: string (改行区切りのテキスト)

1. IF text が null/undefined/空文字 THEN RETURN ''
2. IF wrapCount <= 0 THEN RETURN text（折り返しなし）
3. chars = Array.from(text)  // サロゲートペア対応のためArray.fromで分割
4. chunks = []
5. FOR i = 0; i < chars.length; i += wrapCount:
     chunk = chars.slice(i, i + wrapCount).join('')
     chunks.push(chunk)
6. RETURN chunks.join('\n')
```

#### HTML描画時の処理

角印テキストをHTMLとして描画する際は以下の手順で処理する:

1. `escapeHtml(text)` でHTMLエスケープを適用
2. `formatSealText()` で折り返し処理を実行
3. 改行文字 `\n` を `<br>` に置換して出力
4. 折り返しあり（`sealWrapCount > 0`）の場合は `letter-spacing: 0px` を適用

描画は `buildSealHtml(seller, displaySettings, sizeOverride)` ヘルパー関数（`script.js`）で行う。

#### 計算例

| テキスト | wrapCount | 結果 |
|---------|-----------|------|
| `'山田商店'` | 0 | `'山田商店'` |
| `'山田商店'` | 2 | `'山田\n商店'` |
| `'あいうえお'` | 2 | `'あい\nうえ\nお'` |
| `'あいうえおか'` | 3 | `'あいう\nえおか'` |
| `'𠮷野家𠮷'` | 2 | `'𠮷野\n家𠮷'` |
| `''` | 2 | `''` |
| `'AB'` | 3 | `'AB'` |

