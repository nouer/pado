/**
 * sw.js - 帳票管理アプリ (pado) Service Worker
 * アセットキャッシュによる完全オフライン対応
 */

const CACHE_NAME = 'pado-v1.0.0-4958af53e8c6';

const PRECACHE_ASSETS = [
    '/',
    '/index.html',
    '/style.css',
    '/script.js',
    '/pado.calc.js',
    '/version.js',
    '/manifest.json',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/icon-maskable-512.png',
    '/icons/apple-touch-icon.png',
    '/icons/favicon-32.png',
    '/icons/favicon-16.png',
    '/usecases_showcase.html',
    '/docs.css'
];

const SPLASH_IMAGES = [
    '/icons/splash/splash-640x1136.png',
    '/icons/splash/splash-750x1334.png',
    '/icons/splash/splash-1125x2436.png',
    '/icons/splash/splash-828x1792.png',
    '/icons/splash/splash-1170x2532.png',
    '/icons/splash/splash-1179x2556.png',
    '/icons/splash/splash-1290x2796.png',
    '/icons/splash/splash-1320x2868.png',
    '/icons/splash/splash-1536x2048.png',
    '/icons/splash/splash-1668x2388.png',
    '/icons/splash/splash-2048x2732.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then(async (cache) => {
            await cache.addAll(PRECACHE_ASSETS);
            for (const url of SPLASH_IMAGES) {
                try { await cache.add(url); } catch (e) { console.warn('splash cache skip:', url); }
            }
        })
    );
});

const CACHE_PREFIX = 'pado-';

// 常にネットワークから取る（お知らせは変化を見るため、サンプルは毎回最新を検証するため）
const NETWORK_ONLY_PATHS = ['/notify.html', '/sample_data.json'];

/**
 * キャッシュに入れてよい要求か。同じオリジンで、クエリが無く、ネットワーク専用でないものだけ
 * （クエリ付きの URL を入れると、?_t= のたびにキャッシュが増え続ける）
 */
function isCacheable(request) {
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return false;
    if (url.search) return false;
    return !NETWORK_ONLY_PATHS.includes(url.pathname);
}

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            // 自分（pado-）の古いキャッシュだけを消す。同じオリジンの他のキャッシュには触らない
            .then((keys) => Promise.all(
                keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
                    .map((key) => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') {
        return;
    }
    if (!isCacheable(event.request)) {
        const url = new URL(event.request.url);
        // ?tab= などクエリ付きで開いた画面は、オフラインならキャッシュの index.html を返す（保存はしない）
        if (event.request.mode === 'navigate' && url.origin === self.location.origin
            && !NETWORK_ONLY_PATHS.includes(url.pathname)) {
            event.respondWith(fetch(event.request).catch(() => caches.match('/index.html')));
        }
        // それ以外はブラウザに任せる（キャッシュを読まず、書かない）
        return;
    }

    event.respondWith(
        caches.match(event.request)
            .then((cached) => {
                if (cached) {
                    return cached;
                }
                return fetch(event.request).then((response) => {
                    if (!response || response.status !== 200 || response.type !== 'basic') {
                        return response;
                    }
                    const responseClone = response.clone();
                    // 保存が終わるまで Service Worker を止めない
                    event.waitUntil(
                        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseClone))
                    );
                    return response;
                });
            })
            .catch(() => {
                if (event.request.destination === 'document') {
                    return caches.match('/index.html');
                }
                return Response.error();
            })
    );
});
