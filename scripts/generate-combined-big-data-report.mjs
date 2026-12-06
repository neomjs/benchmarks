import fs from 'fs-extra';
import path from 'path';

const OUTPUT_FILE = 'COMBINED_BIG_DATA_REPORT.md';
const FRAMEWORKS = ['neo', 'react'];
const FRAMEWORK_DISPLAY_NAMES = {
    neo: 'Neo.mjs',
    react: 'React + AG Grid'
};
const BROWSERS = ['chromium', 'firefox', 'webkit'];
const MODES = ['dev', 'prod'];

function getReceiptPath() {
    const receiptArg = process.argv.find(arg => arg.startsWith('--receipt='));
    if (!receiptArg) return null;

    const receiptPath = receiptArg.slice('--receipt='.length);
    if (!receiptPath || path.isAbsolute(receiptPath) || path.normalize(receiptPath).split(path.sep).includes('..')) {
        throw new Error('--receipt must be a non-empty repository-relative path without parent traversal');
    }
    return receiptPath;
}

function getLoadRange(receipt, framework) {
    const samples = receipt.runs
        ?.filter(run => run.framework === framework)
        .map(run => run.loadBefore?.[0])
        .filter(value => Number.isFinite(value));

    if (!samples?.length) return undefined;
    return `${Math.min(...samples).toFixed(2)}–${Math.max(...samples).toFixed(2)}`;
}

function getBenchmarkSystemInfoFromReceipt(receipt, receiptPath) {
    const host = receipt.host ?? {};
    const platform = {macOS: 'darwin', Linux: 'linux', Windows: 'win32'}[host.os];
    const neoLoad = getLoadRange(receipt, 'neo');
    const reactLoad = getLoadRange(receipt, 'react');
    const loadAverages = neoLoad && reactLoad ? `Neo ${neoLoad}, AG Grid ${reactLoad}` : undefined;

    return {
        os: host.os,
        osVersion: host.osVersion,
        cpuModel: host.model,
        cpuCores: host.cores,
        totalMemory: host.totalMemoryGB,
        nodeVersion: host.nodeVersion,
        playwrightVersion: host.playwrightVersion,
        platform: host.platform ?? platform,
        arch: host.arch,
        measurement: {
            browser: host.browser,
            loadAverages,
            pairs: receipt.pairs,
            neoUseVdomWorker: receipt.neoTopology?.configuredUseVdomWorker,
            receipt: receiptPath
        },
        libraries: {
            neo: receipt.neo,
            react: receipt.react,
            agGridCommunity: receipt.agGrid
        },
        browsers: {chrome: host.browser}
    };
}

function getStatsFromReceipt(receipt) {
    const results = {neo: {}, react: {}};

    for (const run of receipt.runs ?? []) {
        if (!Object.hasOwn(results, run.framework)) continue;

        for (const test of run.tests ?? []) {
            // Playwright's "expected" status means the test met its expected outcome.
            if (test.status !== 'expected' || !test.project) continue;

            for (const [metricName, value] of Object.entries(test.metrics ?? {})) {
                if (!Number.isFinite(value)) continue;
                results[run.framework][metricName] ??= {};
                results[run.framework][metricName][test.project] ??= [];
                results[run.framework][metricName][test.project].push(value);
            }
        }
    }

    return Object.fromEntries(FRAMEWORKS.map(framework => [framework, summarizeMetrics(results[framework])]));
}

function getStandardDeviation(arr) {
    if (arr.length < 2) return 0;
    const n = arr.length;
    const mean = arr.reduce((a, b) => a + b) / n;
    return Math.sqrt(arr.map(x => Math.pow(x - mean, 2)).reduce((a, b) => a + b) / n);
}

async function getStatsForFramework(framework) {
    const resultsDir = `./test-results-data/${framework}/big-data`;
    const results = {};
    try {
        const files = await fs.readdir(resultsDir);
        for (const file of files) {
            if (file.endsWith('.json')) {
                const filePath = path.join(resultsDir, file);
                const runData = await fs.readJson(filePath);
                for (const suite of runData.suites) {
                    for (const spec of suite.specs) {
                        for (const test of spec.tests) {
                            const browser = test.projectName;
                            if (!browser) continue;
                            for (const annotation of test.annotations) {
                                if (annotation.type === 'performance') {
                                    const performanceData = JSON.parse(annotation.description);
                                    for (const [metricName, value] of Object.entries(performanceData)) {
                                        if (!results[metricName]) results[metricName] = {};
                                        if (!results[metricName][browser]) results[metricName][browser] = [];
                                        results[metricName][browser].push(value);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    } catch (e) {
        console.error(`Could not read results from ${resultsDir}`, e);
        return {};
    }

    return summarizeMetrics(results);
}

function summarizeMetrics(results) {
    const stats = {};
    for (const metricName in results) {
        stats[metricName] = {};
        for (const browser in results[metricName]) {
            const values = results[metricName][browser];
            const sum = values.reduce((a, b) => a + b, 0);
            const avg = (sum / values.length);
            stats[metricName][browser] = {
                min: Math.min(...values).toFixed(2),
                max: Math.max(...values).toFixed(2),
                avg: avg.toFixed(2),
                stdDev: getStandardDeviation(values).toFixed(2),
                runs: values.length,
            };
        }
    }
    return stats;
}

function generateNarrativeReport(allStats, measurement = {}) {
    const md = [];
    md.push('# Big Data Showdown: Neo.mjs vs. React + AG Grid');
    md.push('\n## Executive Summary');
    md.push('This comparison measures grid updates, filtering, and render-gated scroll in the Neo.mjs and React + AG Grid Community production apps. The mutation tables distinguish total time to valid DOM from UI update time. The frame and Long Task tables report main-thread responsiveness.');
    if (measurement.neoUseVdomWorker === false) {
        md.push('\nNeo runs Grid and VDOM updates in the App Worker with `useVdomWorker: false`. Main applies the resulting DOM deltas.');
    } else if (measurement.neoUseVdomWorker === true) {
        md.push('\nThis run used a separate Neo VDom Worker for diffing. The main thread applies the DOM deltas.');
    }
    if (measurement.receipt) {
        md.push('\nThe [run receipts](' + measurement.receipt + ') retain the numeric samples, run order, test outcomes, and host load for the comparison.');
    }
    md.push('\n---\n');
    md.push('## Comparative Performance Analysis (UI Update Times)');
    md.push('Here, we compare the average production mode `UI Update Time` in milliseconds (ms). The UI phase can include scheduling, layout, and rendering. Lower is better.\n');

    const benchmarkNames = ['Change Columns from 50 to 200 (with 100k rows)', 'Change Rows from 1,000 to 100,000', 'Change Columns from 50 to 75', 'Change Rows from 1,000 to 5,000'];

    for (const benchmarkName of benchmarkNames) {
        md.push(`### ${benchmarkName}`);
        md.push('| Browser | Neo.mjs UI Time (ms) | React AG Grid UI Time (ms) | Comparison |');
        md.push('|:---|---:|---:|:---:|');

        for (const browser of BROWSERS) {
            const browserMode = `${browser}-prod`;
            const browserName = browser.charAt(0).toUpperCase() + browser.slice(1);
            const neoTime = parseFloat(allStats.neo[`${benchmarkName} (UI Update)`]?.[browserMode]?.avg);
            const reactTime = parseFloat(allStats.react[`${benchmarkName} (UI Update)`]?.[browserMode]?.avg);

            if (neoTime && reactTime) {
                if (neoTime <= reactTime) {
                    const advantage = (reactTime / neoTime).toFixed(1) + 'x faster';
                    md.push(`| **${browserName}** | **${neoTime.toFixed(2)}** | ${reactTime.toFixed(2)} | **${advantage}** |`);
                } else {
                    const slower = (neoTime / reactTime).toFixed(1) + '× slower';
                    md.push(`| **${browserName}** | ${neoTime.toFixed(2)} | ${reactTime.toFixed(2)} | ${slower} |`);
                }
            }
        }
        md.push('');
    }

    md.push('## Interactive Filtering Performance (Total Time to Valid State)');
    md.push('Average production mode `Total Time` in milliseconds (ms) across consecutive filter operations on the active dataset. Lower is better.\n');
    md.push('| Operation | Browser | Neo.mjs (ms) | React AG Grid (ms) | Comparison |');
    md.push('|:---|:---|---:|---:|:---:|');

    const filterBenchmarks = ['filter-grid (first)', 'filter-grid (second)', 'filter-grid (clear)'];
    for (const filterName of filterBenchmarks) {
        for (const browser of BROWSERS) {
            const browserMode = `${browser}-prod`;
            const browserName = browser.charAt(0).toUpperCase() + browser.slice(1);
            const neoTime = parseFloat(allStats.neo[filterName]?.[browserMode]?.avg);
            const reactTime = parseFloat(allStats.react[filterName]?.[browserMode]?.avg);

            if (neoTime && reactTime) {
                if (neoTime <= reactTime) {
                    const advantage = (reactTime / neoTime).toFixed(1) + 'x faster';
                    md.push(`| **${filterName}** | **${browserName}** | **${neoTime.toFixed(2)}** | ${reactTime.toFixed(2)} | **${advantage}** |`);
                } else {
                    const slower = (neoTime / reactTime).toFixed(1) + '× slower';
                    md.push(`| **${filterName}** | **${browserName}** | ${neoTime.toFixed(2)} | ${reactTime.toFixed(2)} | ${slower} |`);
                }
            }
        }
    }
    md.push('');

    md.push('## 2D Scrolling Performance on 100k Rows × 200 Columns (8 Render-Gated Hops)');
    md.push('Average production-mode total time in milliseconds for eight sequential render-gated jumps on the 100,000-row × 200-column grid. The three trajectories measure vertical, horizontal, and diagonal scroll. Lower is better.\n');
    md.push('| Scroll Trajectory | Browser | Neo.mjs (ms) | React AG Grid (ms) | Comparison |');
    md.push('|:---|:---|---:|---:|:---:|');

    const scrollBenchmarks = ['scroll-vertical-100k', 'scroll-horizontal-200-cols', 'scroll-diagonal-2d'];
    for (const scrollName of scrollBenchmarks) {
        for (const browser of BROWSERS) {
            const browserMode = `${browser}-prod`;
            const browserName = browser.charAt(0).toUpperCase() + browser.slice(1);
            const neoTime = parseFloat(allStats.neo[scrollName]?.[browserMode]?.avg);
            const reactTime = parseFloat(allStats.react[scrollName]?.[browserMode]?.avg);

            if (neoTime && reactTime) {
                if (neoTime <= reactTime) {
                    const advantage = (reactTime / neoTime).toFixed(1) + 'x faster';
                    md.push(`| **${scrollName}** | **${browserName}** | **${neoTime.toFixed(2)}** | ${reactTime.toFixed(2)} | **${advantage}** |`);
                } else {
                    const slower = (neoTime / reactTime).toFixed(1) + '× slower';
                    md.push(`| **${scrollName}** | **${browserName}** | ${neoTime.toFixed(2)} | ${reactTime.toFixed(2)} | ${slower} |`);
                }
            }
        }
    }
    md.push('');

    md.push('## Main-Thread Responsiveness Probe (Max RAF Delta & Long-Task Blocking)');
    md.push('Measured concurrently via `requestAnimationFrame` delta tracking and `PerformanceObserver({ type: \'longtask\' })` while the grid processes large data updates and 2D scrolling (`16.7 ms` = 60fps; `0 ms` means the probe recorded zero Long Task blocking).\n');
    md.push('| Scenario | Browser | Neo.mjs Max RAF (ms) | React AG Grid Max RAF (ms) | Neo.mjs Long-Task Block (ms) | React AG Grid Long-Task Block (ms) |');
    md.push('|:---|:---|---:|---:|---:|---:|');

    const probeScenarios = [
        'Change Columns from 50 to 200 (with 100k rows)',
        'Change Rows from 1,000 to 100,000',
        'Change Columns from 50 to 75',
        'Change Rows from 1,000 to 5,000',
        'filter-grid (first)',
        'filter-grid (second)',
        'filter-grid (clear)',
        'scroll-vertical-100k',
        'scroll-horizontal-200-cols',
        'scroll-diagonal-2d'
    ];
    for (const scenario of probeScenarios) {
        for (const browser of BROWSERS) {
            const browserMode = `${browser}-prod`;
            const browserName = browser.charAt(0).toUpperCase() + browser.slice(1);
            const neoRaf = allStats.neo[`${scenario} (Max RAF Delta)`]?.[browserMode]?.avg;
            const reactRaf = allStats.react[`${scenario} (Max RAF Delta)`]?.[browserMode]?.avg;
            const neoBlock = allStats.neo[`${scenario} (Long Task Block)`]?.[browserMode]?.avg;
            const reactBlock = allStats.react[`${scenario} (Long Task Block)`]?.[browserMode]?.avg;

            if (neoRaf !== undefined && reactRaf !== undefined) {
                md.push(`| **${scenario}** | **${browserName}** | **${neoRaf}** | ${reactRaf} | **${neoBlock ?? 'n/a'}** | ${reactBlock ?? 'n/a'} |`);
            }
        }
    }
    md.push('');
    return md.join('\n');
}

function generateCombinedDetailedReport(allStats) {
    let report = '\n---\n# Detailed Side-by-Side Results\n';
    const allBenchmarkNames = new Set();
    Object.values(allStats).forEach(frameworkStats => {
        Object.keys(frameworkStats).forEach(metricName => {
            allBenchmarkNames.add(metricName.replace(' (UI Update)', '').replace(' (Total)', ''));
        });
    });

    const sortedGroupNames = Array.from(allBenchmarkNames).sort();

    for (const groupName of sortedGroupNames) {
        report += `\n## ${groupName}\n\n`;
        const hasUiUpdateTime = Object.values(allStats).some(fwStats => fwStats[`${groupName} (UI Update)`]);

        if (hasUiUpdateTime) {
            report += '| Browser | Mode | Framework | Total Time (ms) | UI Update Time (ms) |\n';
            report += '| :--- | :--- | :--- | :--- | :--- |\n';
        } else {
            report += '| Browser | Mode | Framework | Total Time (ms) |\n';
            report += '| :--- | :--- | :--- | :--- |\n';
        }

        for (const browser of BROWSERS) {
            for (const mode of MODES) {
                const browserMode = `${browser}-${mode}`;
                const capitalizedBrowser = browser.charAt(0).toUpperCase() + browser.slice(1);

                for (const framework of FRAMEWORKS) {
                    let totalData = allStats[framework]?.[`${groupName} (Total)`]?.[browserMode];
                    if (!totalData) { // Fallback for metrics without (Total) suffix
                        totalData = allStats[framework]?.[groupName]?.[browserMode];
                    }
                    const uiUpdateData = allStats[framework]?.[`${groupName} (UI Update)`]?.[browserMode];
                    if (!totalData && !uiUpdateData) continue;

                    const totalTimeString = totalData ? `${totalData.avg} ± ${totalData.stdDev}` : 'N/A';
                    const frameworkName = FRAMEWORK_DISPLAY_NAMES[framework];

                    if (hasUiUpdateTime) {
                        const uiTimeString = uiUpdateData ? `${uiUpdateData.avg} ± ${uiUpdateData.stdDev}` : 'N/A';
                        report += `| ${capitalizedBrowser} | ${mode} | ${frameworkName} | ${totalTimeString} | ${uiTimeString} |\n`;
                    } else {
                        report += `| ${capitalizedBrowser} | ${mode} | ${frameworkName} | ${totalTimeString} |\n`;
                    }
                }
            }
        }
    }
    return report;
}

function generateBrowserVersionsMarkdown(browserInfo) {
    let table = '\n## Browser Versions\n\n| Browser    | Version     |\n|------------|-------------|\n';
    if (browserInfo && browserInfo.chrome) {
        table += `| Chrome     | ${browserInfo.chrome} |\n`;
    }
    if (browserInfo && browserInfo.firefox) {
        table += `| Firefox    | ${browserInfo.firefox} |\n`;
    }
    if (browserInfo && browserInfo.safari) {
        table += `| Safari     | ${browserInfo.safari} |\n`;
    }
    return table;
}

function generateSystemInfoMarkdown(benchmarkSystemInfo) {
    let table = '\n## System Information\n\n| Property   | Value       |\n|------------|-------------|\n';
    if (benchmarkSystemInfo) {
        if (benchmarkSystemInfo.os) table += `| OS Name    | ${benchmarkSystemInfo.os} |\n`;
        if (benchmarkSystemInfo.osVersion) table += `| OS Version | ${benchmarkSystemInfo.osVersion} |\n`;
        if (benchmarkSystemInfo.cpuModel) table += `| CPU Model  | ${benchmarkSystemInfo.cpuModel} |\n`;
        if (benchmarkSystemInfo.cpuCores) table += `| CPU Cores  | ${benchmarkSystemInfo.cpuCores} |\n`;
        if (benchmarkSystemInfo.totalMemory) table += `| Total RAM  | ${benchmarkSystemInfo.totalMemory}GB |\n`;
        if (benchmarkSystemInfo.nodeVersion) table += `| Node.js    | ${benchmarkSystemInfo.nodeVersion} |\n`;
        if (benchmarkSystemInfo.playwrightVersion) table += `| Playwright | ${benchmarkSystemInfo.playwrightVersion} |\n`;
        if (benchmarkSystemInfo.platform) table += `| Platform   | ${benchmarkSystemInfo.platform} |\n`;
        if (benchmarkSystemInfo.arch) table += `| Architecture | ${benchmarkSystemInfo.arch} |\n`;
        if (benchmarkSystemInfo.measurement?.browser) table += `| Browser used | ${benchmarkSystemInfo.measurement.browser} |\n`;
        if (benchmarkSystemInfo.measurement?.loadAverages) table += `| Host one-minute load before runs | ${benchmarkSystemInfo.measurement.loadAverages} |\n`;
        if (benchmarkSystemInfo.measurement?.pairs) table += `| Production pairs | ${benchmarkSystemInfo.measurement.pairs} |\n`;
    }
    return table;
}

function generateLibraryVersionsMarkdown(libraryInfo) {
    if (!libraryInfo) return '';
    let table = '\n## Library Versions\n\n| Library    | Version     |\n|------------|-------------|\n';
    if (libraryInfo.neo) table += `| Neo.mjs    | ${libraryInfo.neo} |\n`;
    if (libraryInfo.react) table += `| React      | ${libraryInfo.react} |\n`;
    if (libraryInfo.agGridCommunity) table += `| AG Grid Community / React | ${libraryInfo.agGridCommunity} |\n`;
    return table;
}

async function generateCombinedReport() {
    const explicitReceipt = process.argv.some(arg => arg.startsWith('--receipt='));
    try {
        const allStats = {};
        let receipt;
        const receiptPath = getReceiptPath();
        if (receiptPath) {
            receipt = await fs.readJson(receiptPath);
            if (!Array.isArray(receipt.runs) || !receipt.runs.length) {
                throw new Error('The benchmark receipt contains no runs');
            }
            Object.assign(allStats, getStatsFromReceipt(receipt));
        } else {
            for (const framework of FRAMEWORKS) {
                allStats[framework] = await getStatsForFramework(framework);
            }
        }

        let benchmarkSystemInfo = {};
        if (receiptPath) {
            benchmarkSystemInfo = getBenchmarkSystemInfoFromReceipt(receipt, receiptPath);
        } else {
            try {
                benchmarkSystemInfo = await fs.readJson('./benchmark-system-info.json');
            } catch (e) {
                console.warn('Could not load benchmark-system-info.json. System and browser info will be omitted.');
            }
        }

        let finalReport = generateNarrativeReport(allStats, benchmarkSystemInfo.measurement);
        finalReport += generateCombinedDetailedReport(allStats);

        let numberOfRuns = 0;
        const firstFrameworkStats = allStats[FRAMEWORKS[0]];
        if (Object.keys(firstFrameworkStats).length > 0) {
            const firstMetricName = Object.keys(firstFrameworkStats)[0];
            const firstBrowserMode = Object.keys(firstFrameworkStats[firstMetricName])[0];
            numberOfRuns = firstFrameworkStats[firstMetricName][firstBrowserMode].runs;
        }

        if (numberOfRuns > 0) {
            finalReport += `\n\nThe data is aggregated over **${numberOfRuns} run(s)**.\n`;
        }

        finalReport += generateSystemInfoMarkdown(benchmarkSystemInfo);
        finalReport += generateLibraryVersionsMarkdown(benchmarkSystemInfo.libraries);
        finalReport += generateBrowserVersionsMarkdown(benchmarkSystemInfo.browsers);
        
        const generationTime = new Date().toUTCString();
        finalReport += '\n---\n';
        finalReport += `*This file is auto-generated on ${generationTime}. Do not edit manually.*`;

        await fs.writeFile(OUTPUT_FILE, finalReport);
        console.log(`Benchmark report generated: ${OUTPUT_FILE}`);
    } catch (error) {
        console.error('Failed to generate combined report:', error);
        if (explicitReceipt) process.exitCode = 1;
    }
}

generateCombinedReport();
