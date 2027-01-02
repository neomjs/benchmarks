import path            from 'node:path';
import {fileURLToPath} from 'node:url';

/**
 * @module apps/suites/react/apps/localFirst/vite.config
 * @summary Dedicated isolated Vite 7 configuration for the React Local-First benchmark app so its
 * production bundle ships only React, AG Grid React, and the 3 AG Grid Community modules it registers
 * rather than sharing the multi-entry `AllCommunityModule` vendor chunk from other suites.
 */

const appDir        = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(appDir, '../..');

/**
 * @summary Builds the standalone Vite configuration for the React Local-First production bundle.
 * @param {Object} [options]
 * @param {String} [options.rootDir=appDir]
 * @param {String} [options.outDir]
 * @param {Array}  [options.plugins=[]]
 * @returns {Object}
 */
export function buildLocalFirstViteConfig({
    rootDir = appDir,
    outDir  = path.join(workspaceRoot, 'dist', 'localFirst'),
    plugins = []
} = {}) {
    return {
        base   : './',
        root   : rootDir,
        plugins,
        build  : {
            outDir,
            emptyOutDir: true
        }
    };
}

/**
 * @summary Async default Vite config entry point loading `@vitejs/plugin-react` for the isolated Local-First build.
 * @returns {Promise<Object>}
 */
export default async function defineLocalFirstConfig() {
    const {default: react} = await import('@vitejs/plugin-react');
    return buildLocalFirstViteConfig({plugins: [react()]});
}
