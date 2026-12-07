'use strict';
/**
 * アップデートの E2E 用の配信。配る版（local_app のディレクトリ）を途中で差し替えられる。
 * 本番（Vercel）と同じ形で返す:
 *   - 応答ヘッダーは配っている版の vercel.json の headers（CSP 等）
 *   - Cache-Control: public, max-age=0, must-revalidate、ETag・Last-Modified と 304
 *   - テストのファイル（*.test.js・*.spec.js）は配らない
 * 127.0.0.1 は安全なオリジンなので、Service Worker がそのまま動く。
 *
 *   const vs = await startVersionServer(rootDir);
 *   vs.setRoot(otherDir);   // 次の要求から別の版を配る
 *   vs.setDown(true);       // つながらない（接続をすぐ切る）状態にする
 *   vs.requests             // 受けた要求の pathname の記録
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.webmanifest': 'application/manifest+json'
};

function vercelHeaders(root) {
    try {
        const conf = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf-8'));
        return Object.fromEntries(((conf.headers || [])[0] || { headers: [] }).headers.map(h => [h.key, h.value]));
    } catch (e) {
        return {};
    }
}

function startVersionServer(initialRoot, { port = 0 } = {}) {
    const state = { root: initialRoot, down: false, requests: [] };
    const server = http.createServer((req, res) => {
        if (state.down) { req.socket.destroy(); return; }
        const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
        state.requests.push(pathname);
        const headers = { ...vercelHeaders(state.root), 'Cache-Control': 'public, max-age=0, must-revalidate' };
        if (/\.(test|spec)\.js$/.test(pathname)) { res.writeHead(404, headers); res.end(); return; }
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const file = path.resolve(state.root, rel);
        if (!file.startsWith(path.resolve(state.root) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
            res.writeHead(404, headers);
            res.end('not found');
            return;
        }
        const body = fs.readFileSync(file);
        const etag = `"${crypto.createHash('sha1').update(body).digest('hex')}"`;
        const out = {
            ...headers,
            'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
            ETag: etag,
            'Last-Modified': fs.statSync(file).mtime.toUTCString()
        };
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, out); res.end(); return; }
        res.writeHead(200, out);
        res.end(req.method === 'HEAD' ? undefined : body);
    });
    return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        state,
        setRoot(dir) { state.root = dir; },
        setDown(down) { state.down = down; },
        get requests() { return state.requests; },
        close() {
            server.closeAllConnections();
            return new Promise(r => server.close(r));
        }
    })));
}

module.exports = { startVersionServer };
