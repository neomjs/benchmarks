const cacheName      = /*__cacheName__*/;
const precacheAssets = /*__precacheAssets__*/;
const pathAliases    = /*__pathAliases__*/;
const precacheSet    = new Set(precacheAssets);

self.addEventListener('install', event => {
    event.waitUntil((async () => {
        const cache = await caches.open(cacheName);

        await Promise.all(precacheAssets.map(async assetPath => {
            const request  = new Request(assetPath, {cache: 'reload'});
            const response = await fetch(request);

            if (!response.ok) {
                throw new Error(`Failed to precache ${assetPath}: HTTP ${response.status}`);
            }

            await cache.put(new URL(assetPath, self.location.origin).href, response);
        }));

        await self.skipWaiting();
    })());
});

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const keys = await caches.keys();

        await Promise.all(
            keys.filter(key => key !== cacheName).map(key => caches.delete(key))
        );

        await self.clients.claim();
    })());
});

self.addEventListener('fetch', event => {
    const {request} = event;

    if (request.method !== 'GET') {
        return;
    }

    const url = new URL(request.url);

    if (url.origin !== self.location.origin) {
        return;
    }

    const canonicalPath = pathAliases[url.pathname] || url.pathname;

    if (!precacheSet.has(canonicalPath)) {
        event.respondWith(fetch(request, {cache: 'no-store'}));
        return;
    }

    const cacheKey = new URL(canonicalPath, self.location.origin).href;

    event.respondWith((async () => {
        const cache  = await caches.open(cacheName);
        const cached = await cache.match(cacheKey);

        if (cached) {
            return cached;
        }

        return new Response(`Missing precached asset: ${canonicalPath}`, {status: 504});
    })());
});

self.addEventListener('message', event => {
    const {data, ports, source} = event;

    if (data?.action === 'getVersion' && source) {
        source.postMessage({
            action : 'reply',
            data   : {version: null},
            replyId: data.id
        });
        return;
    }

    const replyPort = ports?.[0];

    if (!replyPort || !data?.type) {
        return;
    }

    if (data.type === 'getPrecacheStatus') {
        event.waitUntil((async () => {
            const cache   = await caches.open(cacheName);
            const matches = await Promise.all(
                precacheAssets.map(assetPath => cache.match(new URL(assetPath, self.location.origin).href))
            );
            const cachedCount = matches.filter(Boolean).length;

            replyPort.postMessage({
                cacheName,
                cachedCount,
                complete     : cachedCount === precacheAssets.length && precacheAssets.length > 0,
                expectedCount: precacheAssets.length
            });
        })());
        return;
    }

    if (data.type === 'probeOffline') {
        event.waitUntil((async () => {
            try {
                const response = await fetch(data.url, {cache: 'no-store'});

                replyPort.postMessage({
                    global: 'serviceWorker',
                    ok    : true,
                    status: response.status
                });
            } catch (error) {
                replyPort.postMessage({
                    error : error?.message || String(error),
                    global: 'serviceWorker',
                    ok    : false
                });
            }
        })());
    }
});
