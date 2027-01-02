# React Shared Benchmark Suites Workspace

Shared multi-entry React 19 + AG Grid 36 + Vite 7 workspace (matching `apps/bigData/react` dependency versions) for the four Epic `#44` benchmark suites (`#54`, `#55`, `#56`, `#57`).

## Adding a Suite App (`#54`–`#57`)

1. Create `apps/suites/react/apps/<suite>/index.html` and its React entry module (e.g. `apps/suites/react/apps/<suite>/main.jsx`).
2. `vite.config.mjs` automatically discovers every `apps/<suite>/index.html` directory into `build.rollupOptions.input` — no config edit required.
3. Install and build once from this directory:
   ```bash
   npm install
   npm run build
   ```
4. Serve `apps/suites/react/dist/` from the suite's Playwright runner using `tests/utils/static-server.mjs` and open `/apps/<suite>/index.html`.
