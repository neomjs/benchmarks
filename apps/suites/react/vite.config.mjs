import fs   from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

/**
 * @module apps/suites/react/vite.config
 * @summary Multi-entry Vite 7 configuration for the shared React Epic #44 benchmark suites workspace.
 * Automatically discovers `apps/<suite>/index.html` entry points and degrades safely when 0 suite apps exist yet.
 */

const workspaceRoot = path.dirname(fileURLToPath(import.meta.url));

/**
 * @summary Scans `<rootDir>/apps/*` for `index.html` suite entries and returns a sorted Rollup `input` map.
 * Returns an empty object `{}` when `apps/` does not exist or contains no suite apps yet.
 * @param {String} [rootDir=workspaceRoot]
 * @returns {Record<String, String>}
 */
export function discoverSuiteInputs(rootDir = workspaceRoot) {
    const appsDir = path.join(rootDir, 'apps');
    const inputs  = {};

    if (!fs.existsSync(appsDir)) {
        return inputs;
    }

    const entries = fs.readdirSync(appsDir, {withFileTypes: true})
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
        const entryDir       = path.join(appsDir, entry.name);
        const indexPath      = path.join(entryDir, 'index.html');
        const isolatedConfig = path.join(entryDir, 'vite.config.mjs');
        if (fs.existsSync(isolatedConfig) && fs.statSync(isolatedConfig).isFile()) {
            continue;
        }
        if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
            inputs[entry.name] = indexPath;
        }
    }

    return inputs;
}

/**
 * @summary Builds the Vite multi-entry configuration object for the discovered suite apps.
 * Omits `rollupOptions.input` when 0 suites exist so the config loads cleanly before `#54`–`#57` land.
 * @param {Object} [options]
 * @param {String} [options.rootDir=workspaceRoot]
 * @param {Array}  [options.plugins=[]]
 * @returns {Object}
 */
export function buildSuiteViteConfig({rootDir = workspaceRoot, plugins = []} = {}) {
    const inputs   = discoverSuiteInputs(rootDir);
    const hasInput = Object.keys(inputs).length > 0;

    return {
        base   : './',
        root   : rootDir,
        plugins,
        build  : {
            outDir       : path.join(rootDir, 'dist'),
            emptyOutDir  : true,
            rollupOptions: hasInput ? {input: inputs} : {}
        },
        server : {
            host: '127.0.0.1',
            port: 5175
        },
        preview: {
            host: '127.0.0.1',
            port: 4174
        }
    };
}

/**
 * @summary Async default Vite config entry point; loads `@vitejs/plugin-react` when Vite builds or serves suites.
 * @returns {Promise<Object>}
 */
export default async function defineSuiteConfig() {
    const {default: react} = await import('@vitejs/plugin-react');
    return buildSuiteViteConfig({rootDir: workspaceRoot, plugins: [react()]});
}
