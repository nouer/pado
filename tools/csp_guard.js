'use strict';
/**
 * E2E の間の CSP 違反を集める。1件でも出たら、そのテストを失敗にするために使う。
 *
 *   const csp = require('../tools/csp_guard');
 *   await csp.attach(page);                 // goto の前に（同じ page の再読み込み・移動をまたいで集める）
 *   csp.expectNone(page);                   // afterEach などで。出ていれば例外
 *
 * 集めるもの: ページの securitypolicyviolation イベント（違反した指示・ブロックした URL・場所）と、
 * コンソールの「Refused to …」「Content Security Policy」の文言。
 */

async function attach(page) {
    if (!page || page.__cspGuard) return;
    const found = [];
    page.__cspGuard = found;
    await page.exposeFunction('__padoReportCsp', (text) => { found.push(text); });
    await page.evaluateOnNewDocument(() => {
        document.addEventListener('securitypolicyviolation', (e) => {
            const where = e.sourceFile ? ` ${e.sourceFile}:${e.lineNumber}` : '';
            window.__padoReportCsp(`${e.violatedDirective} ${e.blockedURI || ''}${where} ${location.pathname}`);
        });
    });
    page.on('console', (msg) => {
        const text = msg.text();
        if (/Content Security Policy|Refused to (execute|load|apply|connect|frame)/i.test(text)) found.push(`console: ${text}`);
    });
}

/** ここまでに集めた違反を返し、記録を空にする */
function take(page) {
    const found = (page && page.__cspGuard) || [];
    return found.splice(0, found.length);
}

/** 違反が1件でもあれば例外にする */
function expectNone(page, where = '') {
    const found = take(page);
    if (found.length > 0) {
        throw new Error(`CSP の違反が ${found.length} 件ありました${where ? `（${where}）` : ''}:\n${found.join('\n')}`);
    }
}

module.exports = { attach, take, expectNone };
