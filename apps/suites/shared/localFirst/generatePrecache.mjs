import crypto          from 'node:crypto';
import fs              from 'node:fs';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

/**
 * @module apps/suites/shared/localFirst/generatePrecache
 * @summary Shared explicit production precache Service Worker generator for both Neo.mjs and React
 * Local-First IndexedDB comparators on the shared `apps/suites` workspace floor.
 */

const currentDir  = path.dirname(fileURLToPath(import.meta.url));
const suitesRoot  = path.resolve(currentDir, '../..');
const sharedFiles = {
    offlineClient: path.join(currentDir, 'offlineClient.mjs'),
    probeWorker  : path.join(currentDir, 'probe-worker.js'),
    swTemplate   : path.join(currentDir, 'sw.template.js')
};

export const LOCAL_FIRST_SW_FILENAME             = 'localfirst-sw.js';
export const LOCAL_FIRST_MANIFEST_FILENAME       = 'localfirst-precache-manifest.json';
export const LOCAL_FIRST_PROBE_WORKER_FILENAME   = 'localfirst-probe-worker.js';
export const LOCAL_FIRST_OFFLINE_CLIENT_FILENAME = 'localfirst-offline-client.mjs';
export const LOCAL_FIRST_ONLINE_CONTROL_FILENAME = 'localfirst-online-control.json';

const NEO_INCLUDED_PREFIXES = [
    'apps/localfirst/',
    'chunks/app/',
    'chunks/data/',
    'chunks/main/',
    'css/src/',
    'css/theme-base/',
    'css/theme-classic/',
    'src/'
];

const NEO_INCLUDED_EXACT = new Set([
    'DefaultConfig.mjs',
    'appworker.js',
    'dataworker.js',
    'main.js',
    LOCAL_FIRST_OFFLINE_CLIENT_FILENAME,
    LOCAL_FIRST_PROBE_WORKER_FILENAME,
    'resources/theme-hooks.json',
    'resources/theme-map.json'
]);

const EXCLUDED_PRECACHE_FILES = new Set([
    LOCAL_FIRST_SW_FILENAME,
    LOCAL_FIRST_MANIFEST_FILENAME,
    LOCAL_FIRST_ONLINE_CONTROL_FILENAME
]);

/**
 * @summary Returns true when a Neo production file belongs to the Local-First runtime shell.
 * @param {String} rel POSIX-normalized relative path inside `dist/production`.
 * @returns {Boolean}
 */
function shouldPrecacheNeoFile(rel) {
    if (EXCLUDED_PRECACHE_FILES.has(rel) || rel.endsWith('.map')) {
        return false;
    }

    if (NEO_INCLUDED_EXACT.has(rel)) {
        return true;
    }

    return NEO_INCLUDED_PREFIXES.some(prefix => rel.startsWith(prefix));
}

/**
 * @summary Recursively walks a directory and collects sorted POSIX-normalized relative file paths.
 * @param {String} dir
 * @param {String} [rootDir=dir]
 * @param {(rel: String) => Boolean} [predicate]
 * @returns {String[]}
 */
function walkFiles(dir, rootDir = dir, predicate = () => true) {
    const entries = fs.readdirSync(dir, {withFileTypes: true});
    const results = [];

    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            results.push(...walkFiles(fullPath, rootDir, predicate));
        } else if (entry.isFile()) {
            const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');

            if (predicate(rel)) {
                results.push(rel);
            }
        }
    }

    return results.sort();
}

/**
 * @summary Resolves a relative asset reference inside a built HTML/JS/CSS document to a root-relative POSIX path.
 * @param {String} fromRel POSIX relative path of the referencing file inside `distDir`.
 * @param {String} specifier Relative asset specifier (e.g. `../../assets/index.js` or `./chunk.js`).
 * @returns {String|null}
 */
function resolveDistAssetRel(fromRel, specifier) {
    if (!specifier || /^(?:https?:|data:|blob:|mailto:|#)/i.test(specifier)) {
        return null;
    }

    const clean = specifier.split('?')[0].split('#')[0].trim();
    if (!clean) {
        return null;
    }

    const resolved = clean.startsWith('/')
        ? path.posix.normalize(clean).replace(/^\/+/, '')
        : path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), clean));

    if (!resolved || resolved.startsWith('..') || EXCLUDED_PRECACHE_FILES.has(resolved) || resolved.endsWith('.map')) {
        return null;
    }

    return resolved;
}

/**
 * @summary Computes the transitive closure of production assets referenced by a Vite multi-entry HTML page so
 * precaching `apps/localFirst/index.html` captures every required chunk and stylesheet without pulling unrelated suites.
 * @param {String} distDir
 * @param {String} entryRel
 * @returns {String[]} Sorted POSIX relative paths inside `distDir`.
 */
export function collectViteEntryAssetClosure(distDir, entryRel) {
    const entryPath = path.join(distDir, entryRel);
    if (!fs.existsSync(entryPath)) {
        throw new Error(`Missing Vite entry HTML at ${entryPath}.`);
    }

    const visited = new Set();
    const queue   = [entryRel];

    const enqueueIfExists = candidateRel => {
        if (!candidateRel || visited.has(candidateRel)) {
            return;
        }
        const candidatePath = path.join(distDir, candidateRel);
        if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
            queue.push(candidateRel);
        }
    };

    while (queue.length > 0) {
        const rel = queue.shift();
        if (visited.has(rel)) {
            continue;
        }
        visited.add(rel);

        const ext     = path.extname(rel).toLowerCase();
        const absPath = path.join(distDir, rel);

        if (ext === '.html') {
            const html = fs.readFileSync(absPath, 'utf8');
            for (const match of html.matchAll(/(?:src|href)=["']([^"']+)["']/gi)) {
                enqueueIfExists(resolveDistAssetRel(rel, match[1]));
            }
        } else if (ext === '.js' || ext === '.mjs') {
            const source = fs.readFileSync(absPath, 'utf8');
            for (const match of source.matchAll(/["'](\.\.?\/[^"'\s]+\.(?:js|mjs|css|wasm|json|woff2?|png|svg))["']/g)) {
                enqueueIfExists(resolveDistAssetRel(rel, match[1]));
            }
        } else if (ext === '.css') {
            const css = fs.readFileSync(absPath, 'utf8');
            for (const match of css.matchAll(/url\(["']?([^)"']+)["']?\)/gi)) {
                enqueueIfExists(resolveDistAssetRel(rel, match[1]));
            }
        }
    }

    return [...visited].sort();
}

/**
 * @summary Renders `sw.template.js`, writes `localfirst-precache-manifest.json`, `localfirst-sw.js`, and
 * the uncached `localfirst-online-control.json` probe target into `distDir`.
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {String} options.distDir
 * @param {String} options.mountPrefix
 * @param {String[]} options.relAssets
 * @param {String} options.entryPath
 * @param {Record<String, String>} options.aliases
 * @returns {Object}
 */
function writePrecacheOutputs({arm, distDir, mountPrefix, relAssets, entryPath, aliases}) {
    const assets = relAssets.map(rel => `${mountPrefix}/${rel}`);
    const hasher = crypto.createHash('sha256');

    for (let i = 0; i < relAssets.length; i++) {
        const rel      = relAssets[i];
        const filePath = path.join(distDir, rel);
        hasher.update(`${assets[i]}\0`);
        hasher.update(fs.readFileSync(filePath));
        hasher.update('\0');
    }

    const revision  = hasher.digest('hex').slice(0, 12);
    const cacheName = `local-first-${arm}-${revision}`;
    const manifest  = {
        arm,
        cacheName,
        entryPath,
        mountPrefix,
        onlineControlPath: `${mountPrefix}/${LOCAL_FIRST_ONLINE_CONTROL_FILENAME}`,
        probeWorkerPath  : `${mountPrefix}/${LOCAL_FIRST_PROBE_WORKER_FILENAME}`,
        swPath           : `${mountPrefix}/${LOCAL_FIRST_SW_FILENAME}`,
        aliases,
        assets
    };

    fs.writeFileSync(
        path.join(distDir, LOCAL_FIRST_ONLINE_CONTROL_FILENAME),
        `${JSON.stringify({arm, onlineControl: true})}\n`
    );

    fs.writeFileSync(
        path.join(distDir, LOCAL_FIRST_MANIFEST_FILENAME),
        `${JSON.stringify(manifest, null, 2)}\n`
    );

    const swTemplate = fs.readFileSync(sharedFiles.swTemplate, 'utf8');
    const swOutput   = swTemplate
        .replace('/*__cacheName__*/', JSON.stringify(cacheName))
        .replace('/*__precacheAssets__*/', JSON.stringify(assets, null, 2))
        .replace('/*__pathAliases__*/', JSON.stringify(aliases, null, 2));

    fs.writeFileSync(path.join(distDir, LOCAL_FIRST_SW_FILENAME), swOutput);

    return manifest;
}

/**
 * @summary Generates the explicit production precache shell for the shared-floor Neo.mjs Local-First app.
 * @param {Object} [options]
 * @param {String} [options.neoDistDir]
 * @returns {Object}
 */
export function generateNeoLocalFirstPrecache({
    neoDistDir = path.join(suitesRoot, 'neo', 'dist', 'production')
} = {}) {
    const entryFile = path.join(neoDistDir, 'apps', 'localfirst', 'index.html');
    if (!fs.existsSync(entryFile)) {
        throw new Error(`Missing Neo Local-First production build at ${entryFile}. Run "npm run build:suites:neo" first.`);
    }

    fs.copyFileSync(sharedFiles.probeWorker, path.join(neoDistDir, LOCAL_FIRST_PROBE_WORKER_FILENAME));
    fs.copyFileSync(sharedFiles.offlineClient, path.join(neoDistDir, LOCAL_FIRST_OFFLINE_CLIENT_FILENAME));

    const mountPrefix = '/dist/production';
    const entryPath   = `${mountPrefix}/apps/localfirst/index.html`;
    const relAssets   = walkFiles(neoDistDir, neoDistDir, shouldPrecacheNeoFile);
    const aliases     = {
        '/dist/production'                 : entryPath,
        '/dist/production/'                : entryPath,
        '/dist/production/apps/localfirst' : entryPath,
        '/dist/production/apps/localfirst/': entryPath
    };

    const manifest = writePrecacheOutputs({
        arm        : 'neo',
        distDir    : neoDistDir,
        mountPrefix,
        relAssets,
        entryPath,
        aliases
    });

    console.log(`Generated Neo Local-First precache manifest (${manifest.assets.length} assets, cache=${manifest.cacheName})`);
    return manifest;
}

/**
 * @summary Generates the explicit production precache shell for the shared-floor React Local-First app.
 * @param {Object} [options]
 * @param {String} [options.reactDistDir]
 * @returns {Object}
 */
export function generateReactLocalFirstPrecache({
    reactDistDir = path.join(suitesRoot, 'react', 'dist')
} = {}) {
    const entryRel  = 'apps/localFirst/index.html';
    const entryFile = path.join(reactDistDir, entryRel);
    if (!fs.existsSync(entryFile)) {
        throw new Error(`Missing React Local-First production build at ${entryFile}. Run "npm run build:suites:react" first.`);
    }

    fs.copyFileSync(sharedFiles.probeWorker, path.join(reactDistDir, LOCAL_FIRST_PROBE_WORKER_FILENAME));

    const entryAssets = collectViteEntryAssetClosure(reactDistDir, entryRel);
    const relAssets   = [...new Set([LOCAL_FIRST_PROBE_WORKER_FILENAME, ...entryAssets])].sort();
    const entryPath   = `/${entryRel}`;
    const aliases     = {
        '/'                : entryPath,
        '/apps/localFirst' : entryPath,
        '/apps/localFirst/': entryPath
    };

    const manifest = writePrecacheOutputs({
        arm        : 'react',
        distDir    : reactDistDir,
        mountPrefix: '',
        relAssets,
        entryPath,
        aliases
    });

    console.log(`Generated React Local-First precache manifest (${manifest.assets.length} assets, cache=${manifest.cacheName})`);
    return manifest;
}

/**
 * @summary Generates explicit production precache manifests and Service Workers for both Neo.mjs and React arms.
 * @param {Object} [options]
 * @param {String} [options.neoDistDir]
 * @param {String} [options.reactDistDir]
 * @returns {{neo: Object, react: Object}}
 */
export function generateAllLocalFirstPrecaches(options = {}) {
    return {
        neo  : generateNeoLocalFirstPrecache(options),
        react: generateReactLocalFirstPrecache(options)
    };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    generateAllLocalFirstPrecaches();
}
