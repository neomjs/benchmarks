// @ts-check
import { defineConfig, devices } from '@playwright/test';

/**
 * Read environment variables from file.
 * https://github.com/motdotla/dotenv
 */
// require('dotenv').config();

const isReact = process.env.FRAMEWORK === 'react';

/**
 * @summary Resolves the Neo dev server port: 8080, or `NEO_BENCHMARK_PORT` when another server holds 8080.
 * A set value outside 1–65535 throws: a typo must never fall back to 8080, where `ensurePortsFree` stops that server.
 * @param {String} [value]
 * @returns {Number}
 */
export function resolveNeoPort(value) {
  if (value === undefined || value === '') return 8080;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`NEO_BENCHMARK_PORT must be an integer from 1 to 65535, got "${value}"`);
  }
  return port;
}

export const neoPort = resolveNeoPort(process.env.NEO_BENCHMARK_PORT);
export const reactPreviewPort = process.env.REACT_PREVIEW_PORT ? resolveNeoPort(process.env.REACT_PREVIEW_PORT) : 4173;
const neoOrigin = `http://localhost:${neoPort}`;
const reactPreviewOrigin = `http://localhost:${reactPreviewPort}`;
const devBaseURL = isReact ? 'http://localhost:5174' : neoOrigin;
const prodBaseURL = isReact ? reactPreviewOrigin : `${neoOrigin}/dist/production/`;

const isBigDataHeap = process.env.NEO_BIG_DATA_HEAP === '1';
const heapOutDir = process.env.NEO_HEAP_OUT || 'reports/big-data-heap';
const jsonOutputFile = process.env.PLAYWRIGHT_JSON_OUTPUT_FILE
  || (isBigDataHeap ? `${heapOutDir}/playwright-results.json` : 'test-results.json');
const playwrightOutputDir = process.env.PLAYWRIGHT_OUTPUT_DIR
  || (isBigDataHeap ? 'test-results/big-data-heap' : undefined);

const testIgnore = [
  /(?:^|[\\/])tests[\\/]suites[\\/]/,
  /\.test\.mjs$/
];
if (process.env.NEO_TRACE !== '1') {
  testIgnore.push(/neo-big-data-trace\.spec\.mjs/);
}
if (process.env.NEO_FIRST_READABLE !== '1') {
  testIgnore.push(/narrow-screen-first-readable-row\.spec\.mjs/);
}
if (!isBigDataHeap) {
  testIgnore.push(/big-data-heap\.spec\.mjs/);
}

/**
 * @see https://playwright.dev/docs/test-configuration
 */
export default defineConfig({
  testDir: './tests',
  /* Standalone suite specs under tests/suites/** manage their own build/server lifecycle;
   * Node unit tests (*.test.mjs) run via `node --test`, not Playwright;
   * opt-in diagnostics (hop trace, narrow-screen startup, big-data heap) stay inactive unless enabled via env. */
  testIgnore,
  ...(playwrightOutputDir ? { outputDir: playwrightOutputDir } : {}),
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* Opt out of parallel tests on CI. */
  workers: process.env.CI ? 1 : undefined,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: [
    ['list'],
    ['json', { outputFile: jsonOutputFile }],
    ['./custom-reporter.js']
  ],
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('/')`. */
    baseURL: devBaseURL,

    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    trace: 'on-first-retry',

    /* Capture video of test runs. See https://playwright.dev/docs/videos */
    video: 'retain-on-failure',
  },

  /* Configure projects for major browsers */
  projects: [
    // Development environment
    {
      name: 'chromium-dev',
      use: {
        ...devices['Desktop Chrome'],
        baseURL: devBaseURL,
      },
    },
    {
      name: 'firefox-dev',
      use: {
        ...devices['Desktop Firefox'],
        baseURL: devBaseURL,
      },
    },
    {
      name: 'webkit-dev',
      use: {
        ...devices['Desktop Safari'],
        baseURL: devBaseURL,
      },
    },
    // Production environment
    {
      name: 'chromium-prod',
      use: {
        ...devices['Desktop Chrome'],
        baseURL: prodBaseURL,
      },
    },
    {
      name: 'firefox-prod',
      use: {
        ...devices['Desktop Firefox'],
        baseURL: prodBaseURL,
      },
    },
    {
      name: 'webkit-prod',
      use: {
        ...devices['Desktop Safari'],
        baseURL: prodBaseURL,
      },
    },
    {
      name: 'angular',
      testMatch: /angular\.spec\.mjs/,
      use: {
        ...devices['Desktop Chrome'],
        baseURL: 'http://localhost:4200',
      },
    },
    {
      name: 'react',
      testMatch: /react\.spec\.mjs/,
      use: {
        ...devices['Desktop Chrome'],
        baseURL: 'http://localhost:5174',
      },
    },

    /* Test against mobile viewports. */
    // {
    //   name: 'Mobile Chrome',
    //   use: { ...devices['Pixel 5'] },
    // },
    // {
    //   name: 'Mobile Safari',
    //   use: { ...devices['iPhone 12'] },
    // },

    /* Test against branded browsers. */
    // {
    //   name: 'Microsoft Edge',
    //   use: { ...devices['Desktop Edge'], channel: 'msedge' },
    // },
    // {
    //   name: 'Google Chrome',
    //   use: { ...devices['Desktop Chrome'], channel: 'chrome' },
    // },
  ],

  /* Run your local dev server before starting the tests */
  webServer: (() => {
    const framework = process.env.FRAMEWORK;
    const app       = process.env.APP;

    if (framework === 'none') {
      return undefined;
    }

    if (framework === 'big-data-paired') {
      return [
        {
          command: `npm --prefix apps/bigData/neo run server-start:headless -- --port ${neoPort}`,
          url: `${neoOrigin}/dist/production/apps/bigdata/index.html`,
          reuseExistingServer: !process.env.CI,
        },
        {
          command: `npm --prefix apps/bigData/react run preview -- --port ${reactPreviewPort} --strictPort`,
          url: `${reactPreviewOrigin}/`,
          reuseExistingServer: !process.env.CI,
        }
      ];
    }

    const servers = {
      'angular': {
        command: 'npm --prefix apps/interactive-benchmark-angular run start',
        url: 'http://localhost:4200',
        reuseExistingServer: !process.env.CI,
      },
      'neo': {
        command: `npm --prefix apps/${app === 'bigData' ? 'bigData/neo' : 'interactive-benchmark-neo'} run server-start:headless -- --port ${neoPort}`,
        url: neoOrigin,
        reuseExistingServer: !process.env.CI,
      },
      'react': app === 'bigData' ? [
        {
          command: 'npm --prefix apps/bigData/react run dev',
          url: 'http://localhost:5174',
          reuseExistingServer: !process.env.CI,
        },
        {
          command: 'npm --prefix apps/bigData/react run build && npm --prefix apps/bigData/react run preview',
          url: reactPreviewOrigin,
          reuseExistingServer: !process.env.CI,
        }
      ] : {
        command: 'npm --prefix apps/interactive-benchmark-react run dev',
        url: 'http://localhost:5174',
        reuseExistingServer: !process.env.CI,
      }
    };

    if (framework && servers[framework]) {
      return servers[framework];
    }

    // If no framework is specified, or for 'all', run all servers.
    return Object.values(servers).flat();
  })(),
});
