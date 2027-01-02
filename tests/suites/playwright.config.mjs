import {defineConfig, devices} from '@playwright/test';

/**
 * @summary Standalone Playwright configuration for self-managed benchmark suites under `tests/suites/`.
 */
export default defineConfig({
    testDir      : '.',
    testMatch    : ['**/*.spec.mjs'],
    fullyParallel: false,
    forbidOnly   : !!process.env.CI,
    retries      : 0,
    workers      : 1,
    reporter     : [['list']],
    projects     : [
        {
            name: 'chromium-prod',
            use : {
                ...devices['Desktop Chrome'],
                headless: true
            }
        }
    ]
});
