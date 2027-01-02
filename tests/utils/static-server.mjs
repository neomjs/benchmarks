import fs   from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {pipeline} from 'node:stream';

/**
 * @module tests/utils/static-server
 * @summary Reusable localhost static HTTP server for standalone benchmark suites with strict root containment,
 * full web-asset MIME types, opt-in COOP/COEP isolation headers, and non-hanging keep-alive teardown.
 */

/**
 * @summary Immutable extension-to-Content-Type map for static benchmark assets.
 * @type {Readonly<Record<String, String>>}
 */
export const MIME_TYPES = Object.freeze({
    '.cjs'  : 'text/javascript; charset=utf-8',
    '.css'  : 'text/css; charset=utf-8',
    '.html' : 'text/html; charset=utf-8',
    '.ico'  : 'image/x-icon',
    '.jpeg' : 'image/jpeg',
    '.jpg'  : 'image/jpeg',
    '.js'   : 'text/javascript; charset=utf-8',
    '.json' : 'application/json; charset=utf-8',
    '.map'  : 'application/json; charset=utf-8',
    '.mjs'  : 'text/javascript; charset=utf-8',
    '.png'  : 'image/png',
    '.svg'  : 'image/svg+xml',
    '.txt'  : 'text/plain; charset=utf-8',
    '.wasm' : 'application/wasm',
    '.woff' : 'font/woff',
    '.woff2': 'font/woff2'
});

/**
 * @summary Resolves the HTTP Content-Type header value for a file path, falling back to `application/octet-stream`.
 * @param {String} filePath
 * @returns {String}
 */
export function getContentType(filePath) {
    return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

/**
 * @summary Checks whether `candidate` stays lexically contained within `rootDir`.
 * @param {String} rootDir Absolute canonical root directory.
 * @param {String} candidate Absolute target path.
 * @returns {Boolean}
 */
function isWithinRoot(rootDir, candidate) {
    const relative = path.relative(rootDir, candidate);
    return relative === '' || (
        relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
    );
}

/**
 * @summary Resolves a raw HTTP request URL into a root-contained filesystem path without collapsing `..` prematurely.
 * Returns `{ok: false, status: 400}` on malformed URI encoding and `{ok: false, status: 403}` on traversal attempts.
 * @param {String} rootDir Absolute root directory.
 * @param {String} [requestUrl='/'] Raw `req.url`.
 * @returns {{ok: true, filePath: String}|{ok: false, status: Number, reason: String}}
 */
export function resolveSafePath(rootDir, requestUrl = '/') {
    const resolvedRoot = path.resolve(rootDir);
    const rawPathname  = String(requestUrl || '/').split('?')[0].split('#')[0];

    let decoded;
    try {
        decoded = decodeURIComponent(rawPathname);
    } catch {
        return {ok: false, status: 400, reason: 'Bad Request: malformed URI encoding'};
    }

    if (decoded.includes('\0')) {
        return {ok: false, status: 403, reason: 'Forbidden: null byte in path'};
    }

    const normalized = decoded.replace(/\\/g, '/');
    const prefixed   = normalized.startsWith('/') ? normalized : `/${normalized}`;
    const candidate  = path.resolve(resolvedRoot, `.${prefixed}`);

    if (!isWithinRoot(resolvedRoot, candidate)) {
        return {ok: false, status: 403, reason: 'Forbidden: path escapes root directory'};
    }

    return {ok: true, filePath: candidate};
}

/**
 * @summary Sends a plain-text HTTP error response if headers have not yet been sent.
 * @param {http.ServerResponse} res
 * @param {Number} statusCode
 * @param {String} message
 */
function sendError(res, statusCode, message) {
    if (res.headersSent) {
        res.destroy();
        return;
    }
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(message));
    res.end(message);
}

/**
 * @summary Creates a configurable localhost static HTTP server for benchmark suites.
 * Call `await start()` to bind and obtain `{port, url, close}`. Calling `close()` destroys idle/keep-alive
 * sockets so Playwright and Node test runners never hang on shutdown.
 * @param {Object} options
 * @param {String} options.rootDir Directory to serve.
 * @param {Number} [options.port=0] Port to listen on (`0` chooses an ephemeral port).
 * @param {String} [options.host='127.0.0.1'] Loopback or bind interface.
 * @param {Boolean} [options.coopCoep=false] When true, sets COOP/COEP headers for OffscreenCanvas / SharedArrayBuffer.
 * @param {Record<String, String>} [options.headers={}] Additional response headers applied to every response.
 * @returns {{start: () => Promise<{port: Number, url: String, close: () => Promise<void>}>}}
 */
export function createStaticServer({
    rootDir,
    port     = 0,
    host     = '127.0.0.1',
    coopCoep = false,
    headers  = {}
} = {}) {
    if (typeof rootDir !== 'string' || !rootDir.trim()) {
        throw new TypeError('createStaticServer requires a non-empty rootDir string.');
    }

    const resolvedRoot = path.resolve(rootDir);
    const baseHeaders  = {
        'Cache-Control': 'no-store',
        ...(coopCoep ? {
            'Cross-Origin-Opener-Policy'  : 'same-origin',
            'Cross-Origin-Embedder-Policy': 'require-corp'
        } : {}),
        ...headers
    };

    /**
     * @summary Starts listening and returns the bound port, origin URL, and idempotent close handle.
     * @returns {Promise<{port: Number, url: String, close: () => Promise<void>}>}
     */
    async function start() {
        const realRoot = await fs.promises.realpath(resolvedRoot).catch(() => resolvedRoot);
        const sockets  = new Set();
        let   closed   = false;

        const server = http.createServer(async (req, res) => {
            try {
                for (const [key, value] of Object.entries(baseHeaders)) {
                    res.setHeader(key, value);
                }

                if (req.method !== 'GET' && req.method !== 'HEAD') {
                    res.setHeader('Allow', 'GET, HEAD');
                    return sendError(res, 405, 'Method Not Allowed');
                }

                const resolved = resolveSafePath(resolvedRoot, req.url);
                if (!resolved.ok) {
                    return sendError(res, resolved.status, resolved.reason);
                }

                let targetPath = resolved.filePath;
                let stat;
                try {
                    stat = await fs.promises.stat(targetPath);
                } catch (error) {
                    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
                        return sendError(res, 404, 'Not Found');
                    }
                    throw error;
                }

                if (stat.isDirectory()) {
                    targetPath = path.join(targetPath, 'index.html');
                    try {
                        stat = await fs.promises.stat(targetPath);
                    } catch (error) {
                        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
                            return sendError(res, 404, 'Not Found');
                        }
                        throw error;
                    }
                }

                if (!stat.isFile()) {
                    return sendError(res, 404, 'Not Found');
                }

                const realTarget = await fs.promises.realpath(targetPath);
                if (!isWithinRoot(realRoot, realTarget)) {
                    return sendError(res, 403, 'Forbidden: symlink escapes root directory');
                }

                res.statusCode = 200;
                res.setHeader('Content-Type', getContentType(targetPath));
                res.setHeader('Content-Length', stat.size);

                if (req.method === 'HEAD' || stat.size === 0) {
                    res.end();
                    return;
                }

                pipeline(fs.createReadStream(targetPath), res, () => {});
            } catch {
                sendError(res, 500, 'Internal Server Error');
            }
        });

        server.on('connection', socket => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
        });

        await new Promise((resolve, reject) => {
            const onError = err => {
                server.off('listening', onListening);
                reject(err);
            };
            const onListening = () => {
                server.off('error', onError);
                resolve();
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, host);
        });

        const address    = server.address();
        const actualPort = typeof address === 'object' && address ? address.port : port;
        const formattedHost = host.includes(':') ? `[${host}]` : host;
        const url        = `http://${formattedHost}:${actualPort}`;

        /**
         * @summary Closes the HTTP server and terminates idle/keep-alive sockets cleanly.
         * @returns {Promise<void>}
         */
        async function close() {
            if (closed) return;
            closed = true;

            await new Promise((resolve, reject) => {
                server.close(err => {
                    if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
                        reject(err);
                    } else {
                        resolve();
                    }
                });

                server.closeIdleConnections?.();
                for (const socket of sockets) {
                    socket.destroy();
                }
                sockets.clear();
                server.closeAllConnections?.();
            });
        }

        return {port: actualPort, url, close};
    }

    return {start};
}
