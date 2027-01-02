# Neo.mjs Shared Benchmark Suites Workspace

Shared multi-app Neo.mjs workspace (`neo.mjs@14.3.0`, matching `apps/bigData/neo`) for the four Epic `#44` benchmark suites (`#54`, `#55`, `#56`, `#57`). All suites share one `node_modules/` install and one thread/theme build rather than duplicating four separate Neo workspaces.

## Adding a Suite App (`#54`–`#57`)

1. Create `apps/suites/neo/apps/<suiteName>/` with:
   - `index.html` loading `../../src/MicroLoader.mjs` as a module script
   - `neo-config.json` (mirroring `apps/bigData/neo/apps/bigdata/neo-config.json`, setting `"appPath": "../../apps/<suiteName>/app.mjs"`, `"basePath": "../../"`, `"mainPath": "../node_modules/neo.mjs/src/Main.mjs"`, and `"workerBasePath": "../../node_modules/neo.mjs/src/worker/"`)
   - `app.mjs` and suite views/stores/workers
2. Append the suite app's PascalCase name to `apps/suites/neo/buildScripts/myApps.json` under `"apps"`.
3. Install and build once from this directory:
   ```bash
   npm install
   npm run build-all -- -l no
   ```
4. Serve `apps/suites/neo/dist/production/` (or `apps/suites/neo/` in dev) from the suite's Playwright runner using `tests/utils/static-server.mjs` (enable `coopCoep: true` for OffscreenCanvas / SharedArrayBuffer suites).
