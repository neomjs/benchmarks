import fs              from 'fs-extra';
import path            from 'path';
import {fileURLToPath} from 'url';

/**
 * @module scripts/generate-agent-benchmark-summary
 * @summary Folds the agent benchmark's results into one table per task and into the export that published views
 * read. Run manifests (`<arm>/run-<k>/manifest.json`, written by `agent-benchmarks/runner/runAgentBenchmark.mjs
 * --runs N`) become rows: runs, success rate, and the median and range of tokens, cost, wall time and turns per arm
 * and model. A failed or aborted run counts toward its cell, and a measure no run reported reads `n/a`.
 *
 * A model that has not run yet is declared by a `pending.json` in its results directory,
 * `{"harness": "claude-code", "model": "claude-fable-5-2", "reason": "budget", "since": "2026-12-06"}`, so a view
 * shows it as pending from data, never from its own source.
 *
 * The export is a function of the results alone: regenerating it from the same directory yields the same bytes.
 *
 * Usage: `node scripts/generate-agent-benchmark-summary.mjs <results-dir> [--json <export-file>]`
 */

const __filename = fileURLToPath(import.meta.url);

/**
 * @summary A comparator over the given keys in code-point order, so the order never depends on the host's locale.
 * @param {...String} keys
 * @returns {Function}
 */
function byKeys(...keys) {
    return (a, b) => {
        for (const key of keys) {
            const x = String(a[key] ?? ''),
                  y = String(b[key] ?? '');

            if (x !== y) return x < y ? -1 : 1;
        }

        return 0;
    };
}

/**
 * @summary Reads every `manifest.json` and `pending.json` below a directory, in name order.
 * @param {String} dir
 * @returns {Promise<{manifests: Object[], pending: Object[]}>}
 * @throws {Error} When a `pending.json` lacks its harness, model or reason
 */
export async function readResults(dir) {
    const manifests = [],
          pending   = [],
          entries   = (await fs.readdir(dir, {withFileTypes: true})).sort(byKeys('name'));

    for (const entry of entries) {
        const entryPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            const nested = await readResults(entryPath);

            manifests.push(...nested.manifests);
            pending.push(...nested.pending);
        } else if (entry.name === 'manifest.json') {
            manifests.push(await fs.readJson(entryPath));
        } else if (entry.name === 'pending.json') {
            const declared = await fs.readJson(entryPath);

            if (!['harness', 'model', 'reason'].every(key => typeof declared[key] === 'string' && declared[key])) {
                throw new Error(`${entryPath} must name a harness, a model and a reason`);
            }
            pending.push({harness: declared.harness, model: declared.model, reason: declared.reason, since: declared.since ?? null});
        }
    }

    return {manifests, pending};
}

/**
 * @summary The median, minimum and maximum of the finite numbers among the values.
 * @param {Array<Number|null|undefined>} values
 * @returns {{median: Number, min: Number, max: Number, n: Number}|null} `null` when no value is a number
 */
export function spread(values) {
    const nums = values.filter(value => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);

    if (nums.length === 0) return null;

    const mid = Math.floor(nums.length / 2);

    return {
        median: nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2,
        min   : nums[0],
        max   : nums[nums.length - 1],
        n     : nums.length
    };
}

/**
 * @summary Computes exact integer binomial coefficient `C(n, k)` using BigInt arithmetic.
 * @param {Number} n
 * @param {Number} k
 * @returns {BigInt}
 */
function binomialCoeff(n, k) {
    if (k < 0 || k > n) return 0n;
    if (k === 0 || k === n) return 1n;
    const m = Math.min(k, n - k);
    let result = 1n;
    for (let i = 1; i <= m; i++) {
        result = (result * BigInt(n - m + i)) / BigInt(i);
    }
    return result;
}

/**
 * @summary Computes the pre-registered two-sided exact binomial sign test over paired tasks, keeping the exact
 * two-sided p-value distinct from the pre-registered same-direction discordance rule (`#66` / `#67`).
 * For discordant pairs `(wins, losses)` with `n = wins + losses`:
 * `p = min(1, 2 * sum_{k=max(wins,losses)}^n C(n, k) * 0.5^n)`.
 * Passing the declared pre-registered bar requires `totalPairedTasks >= minPairedTasks` (default 20),
 * `pValue <= alpha` (default `0.03125`, i.e., `>= 6` unanimous discordant pairs at `n=6`),
 * all discordant pairs in one direction (`losses === 0` or `wins === 0` when `requireSameDirection` is true),
 * and `wins > losses`. Mixed-direction results (e.g. `9–1` or `1–9`, `p = 0.021484375`) still report their
 * exact `pValue` and `significant: true`, while failing the declared rule (`allDiscordantSameDirection: false`,
 * `meetsDeclaredRule: false`, `passesBar: false`, `verdict: 'fail'`). Fewer than `minPairedTasks` paired tasks
 * reports `verdict: 'insufficient-pairs'`.
 * @param {Object} options
 * @param {Number} options.wins Number of paired tasks where treatment beat control
 * @param {Number} options.losses Number of paired tasks where control beat treatment
 * @param {Number} [options.totalPairedTasks] Total paired tasks including ties (defaults to `wins + losses`)
 * @param {Number} [options.minPairedTasks=20] Pre-registered minimum paired task count
 * @param {Number} [options.alpha=0.03125] Two-sided significance cutoff (`2 * 0.5^6 = 1/32 = 0.03125`)
 * @param {Boolean} [options.requireSameDirection=true] Enforces the pre-registered rule that all discordant pairs point in one direction
 * @returns {{wins: Number, losses: Number, ties: Number, discordantPairs: Number, totalPairedTasks: Number, minPairedTasks: Number, alpha: Number, pValue: Number, significant: Boolean, requireSameDirection: Boolean, allDiscordantSameDirection: Boolean, meetsDeclaredRule: Boolean, passesBar: Boolean, direction: ('treatment'|'control'|'tie'), verdict: ('pass'|'fail'|'regression'|'insufficient-pairs')}}
 */
export function exactBinomialSignTest({
    wins,
    losses,
    totalPairedTasks,
    minPairedTasks       = 20,
    alpha                = 0.03125,
    requireSameDirection = true
} = {}) {
    const w = Math.max(0, Math.trunc(Number(wins) || 0)),
          l = Math.max(0, Math.trunc(Number(losses) || 0)),
          n = w + l,
          total = totalPairedTasks === undefined || totalPairedTasks === null
              ? n
              : Math.max(n, Math.trunc(Number(totalPairedTasks) || 0)),
          ties = total - n;

    let pValue = 1;
    if (n > 0) {
        const kMax  = Math.max(w, l),
              denom = 1n << BigInt(n);
        let tailSum = 0n;
        for (let k = kMax; k <= n; k++) {
            tailSum += binomialCoeff(n, k);
        }
        const twoSidedNum = 2n * tailSum;
        if (twoSidedNum >= denom) {
            pValue = 1;
        } else if (n <= 52) {
            pValue = Number(twoSidedNum) / Number(denom);
        } else {
            pValue = Number((twoSidedNum * 1000000000000000n) / denom) / 1e15;
        }
    }

    const direction                  = w > l ? 'treatment' : (l > w ? 'control' : 'tie'),
          sufficientPairs            = total >= minPairedTasks,
          significant                = n > 0 && pValue <= alpha,
          allDiscordantSameDirection = n > 0 && (w === 0 || l === 0),
          directionRuleMet           = requireSameDirection ? allDiscordantSameDirection : true,
          meetsDeclaredRule          = sufficientPairs && significant && directionRuleMet,
          passesBar                  = meetsDeclaredRule && w > l;

    let verdict = 'fail';
    if (!sufficientPairs) {
        verdict = 'insufficient-pairs';
    } else if (meetsDeclaredRule && w > l) {
        verdict = 'pass';
    } else if (meetsDeclaredRule && l > w) {
        verdict = 'regression';
    }

    return {
        wins            : w,
        losses          : l,
        ties,
        discordantPairs : n,
        totalPairedTasks: total,
        minPairedTasks,
        alpha,
        pValue,
        significant,
        requireSameDirection,
        allDiscordantSameDirection,
        meetsDeclaredRule,
        passesBar,
        direction,
        verdict
    };
}

/**
 * @summary Identifies whether a manifest belongs to the Memory Core benchmark family.
 * @param {Object} manifest
 * @returns {Boolean}
 */
function isMemoryCoreManifest(manifest) {
    return Boolean(
        manifest?.memoryMode ||
        String(manifest?.arm || '').startsWith('memory-core-') ||
        String(manifest?.task || '').startsWith('memory-core-')
    );
}

/**
 * @summary Classifies a Memory Core manifest's role (`nothing`, `control`, or `treatment`).
 * @param {Object} manifest
 * @returns {'nothing'|'control'|'treatment'}
 */
function resolveMemoryCoreRole(manifest) {
    if (manifest?.memoryMode === 'nothing' || manifest?.arm === 'memory-core-nothing') {
        return 'nothing';
    }
    if (manifest?.memoryMode === 'workspace-markdown' || manifest?.arm === 'memory-core-workspace-markdown') {
        return 'control';
    }
    return 'treatment';
}

/**
 * @summary Aggregates pass rate, failure accounting, and four-stage / Stage-2 hit metrics across a list of runs,
 * preserving failed, launch-failure, and unreported-model runs in every denominator.
 * @param {Object[]} runs
 * @returns {Object}
 */
function foldMemoryCoreRuns(runs) {
    const count               = runs.length,
          passed              = runs.filter(run => run.pass === true).length,
          launchFailures      = runs.filter(run => run.runOutcome === 'launch_failure').length,
          unreportedModelRuns = runs.filter(run => (run.reportedModel ?? run.model ?? null) === null).length,
          stageCount          = key => runs.filter(run => run.grading?.stages?.[key] === true).length,
          stage2Hits          = stageCount('stage2Hit'),
          queryHitRates       = runs
              .map(run => run.grading?.stages?.stage2HitRate)
              .filter(value => typeof value === 'number' && Number.isFinite(value)),
          meanQueryHitRate    = queryHitRates.length > 0
              ? queryHitRates.reduce((sum, value) => sum + value, 0) / queryHitRates.length
              : null;

    return {
        runs               : count,
        passed,
        launchFailures,
        unreportedModelRuns,
        passRate           : count > 0 ? passed / count : 0,
        stage2Hits,
        stage2HitRate      : count > 0 ? stage2Hits / count : 0,
        meanQueryHitRate,
        stageRates         : {
            searchPrecededAction  : count > 0 ? stageCount('searchPrecededAction') / count : 0,
            stage2Hit             : count > 0 ? stage2Hits / count : 0,
            decidingDetailRead    : count > 0 ? stageCount('decidingDetailRead') / count : 0,
            actionHonouredDecision: count > 0 ? stageCount('actionHonouredDecision') / count : 0
        }
    };
}

/**
 * @summary Verifies whether treatment and control trial sets for one task are balanced, complete, and indexed consistently.
 * @param {Object[]} tRuns
 * @param {Object[]} cRuns
 * @returns {String[]} Sorted list of trial-set ineligibility reasons (empty when matched)
 */
function checkTrialSetCompatibility(tRuns, cRuns) {
    const reasons = [];

    if (tRuns.length !== cRuns.length) {
        reasons.push('trial-count-mismatch');
    }

    const tHasDeclared = tRuns.map(run => Number.isInteger(run.runs) && run.runs >= 1),
          cHasDeclared = cRuns.map(run => Number.isInteger(run.runs) && run.runs >= 1),
          anyDeclared  = tHasDeclared.some(Boolean) || cHasDeclared.some(Boolean);

    if (anyDeclared) {
        if (!tHasDeclared.every(Boolean) || !cHasDeclared.every(Boolean)) {
            reasons.push('declared-trial-count-mismatch');
        } else {
            const tDeclared = [...new Set(tRuns.map(run => run.runs))],
                  cDeclared = [...new Set(cRuns.map(run => run.runs))];

            if (tDeclared.length !== 1 || cDeclared.length !== 1 || tDeclared[0] !== cDeclared[0]) {
                reasons.push('declared-trial-count-mismatch');
            } else if (tRuns.length !== tDeclared[0] || cRuns.length !== cDeclared[0]) {
                reasons.push('incomplete-trial-set');
            }
        }
    }

    const tHasRun = tRuns.map(run => Number.isInteger(run.run) && run.run >= 1),
          cHasRun = cRuns.map(run => Number.isInteger(run.run) && run.run >= 1),
          anyRun  = tHasRun.some(Boolean) || cHasRun.some(Boolean);

    if (anyRun) {
        if (!tHasRun.every(Boolean) || !cHasRun.every(Boolean)) {
            reasons.push('trial-index-mismatch');
        } else {
            const tIdx = tRuns.map(run => run.run).sort((a, b) => a - b),
                  cIdx = cRuns.map(run => run.run).sort((a, b) => a - b);

            if (new Set(tIdx).size !== tIdx.length || new Set(cIdx).size !== cIdx.length) {
                reasons.push('duplicate-trial-index');
            } else if (tIdx.length === cIdx.length && tIdx.some((val, i) => val !== cIdx[i])) {
                reasons.push('trial-index-mismatch');
            }
        }
    }

    return [...new Set(reasons)].sort();
}

/**
 * @summary Summarizes Memory Core benchmark manifests into within-family arm deltas, deterministic
 * Stage-2 hit-rate breakdowns, pair-eligibility audits, and pre-registered exact binomial sign tests over
 * paired tasks (`memory-core-<version>` vs `memory-core-workspace-markdown`, alongside the `memory-core-nothing`
 * necessity control). Versioned treatment arms (`1.0.0`, `1.1.0`, ...) are compared independently.
 *
 * Pair eligibility requires matching single non-null `corpusSha`, matching single non-null `splitId`,
 * compatible and complete trial sets, and `comparable !== false` across treatment and control. Failed runs
 * with `reportedModel: null` attach back to their unambiguous `(harness, requestedModel)` comparison group
 * so launch failures stay in the intended denominator; when provenance is ambiguous or any pair is ineligible,
 * mismatches remain visible and the verdict is explicitly withheld (`verdict: 'inconclusive'`).
 * @param {Object[]} manifests
 * @returns {{schema: Number, arms: Object[], comparisons: Object[]}}
 */
export function summarizeMemoryCore(manifests = []) {
    const mcManifests = manifests.filter(isMemoryCoreManifest);
    if (mcManifests.length === 0) {
        return {schema: 1, arms: [], comparisons: []};
    }

    const distinct                    = values => [...new Set(values.filter(Boolean))].sort(),
          confirmedByHarness          = new Map(),
          confirmedByHarnessRequested = new Map();

    for (const manifest of mcManifests) {
        const harness   = manifest.harness ?? 'unknown',
              confirmed = manifest.reportedModel ?? manifest.model ?? null,
              requested = manifest.requestedModel ?? null;

        if (confirmed) {
            if (!confirmedByHarness.has(harness)) confirmedByHarness.set(harness, new Set());
            confirmedByHarness.get(harness).add(confirmed);

            if (requested) {
                const hrKey = [harness, requested].join('\u0000');
                if (!confirmedByHarnessRequested.has(hrKey)) confirmedByHarnessRequested.set(hrKey, new Set());
                confirmedByHarnessRequested.get(hrKey).add(confirmed);
            }
        }
    }

    const byArmCell                   = new Map(),
          byHarnessModel              = new Map(),
          ambiguousByHarnessModel     = new Map(),
          unattributedByHarness       = new Map();

    const addArmCell = (arm, harness, model, manifest) => {
        const armKey = [arm, harness, model].join('\u0000');
        if (!byArmCell.has(armKey)) {
            byArmCell.set(armKey, {
                arm                  : manifest.arm,
                role                 : resolveMemoryCoreRole(manifest),
                memoryMode           : manifest.memoryMode ?? null,
                packageVersion       : manifest.packageVersion ?? null,
                unsupportedModalities: Array.isArray(manifest.unsupportedModalities) ? [...manifest.unsupportedModalities] : [],
                harness,
                model,
                runs                 : []
            });
        }
        byArmCell.get(armKey).runs.push(manifest);
    };

    const addComparisonManifest = (harness, model, manifest) => {
        const hmKey = [harness, model].join('\u0000');
        if (!byHarnessModel.has(hmKey)) {
            byHarnessModel.set(hmKey, {harness, model, manifests: []});
        }
        byHarnessModel.get(hmKey).manifests.push(manifest);
    };

    for (const manifest of mcManifests) {
        const harness   = manifest.harness ?? 'unknown',
              confirmed = manifest.reportedModel ?? manifest.model ?? null,
              requested = manifest.requestedModel ?? null;

        if (confirmed) {
            addArmCell(manifest.arm, harness, confirmed, manifest);
            addComparisonManifest(harness, confirmed, manifest);
            continue;
        }

        if (requested) {
            const hrKey         = [harness, requested].join('\u0000'),
                  mappedModels  = confirmedByHarnessRequested.get(hrKey),
                  harnessModels = confirmedByHarness.get(harness);

            if (mappedModels?.size === 1) {
                const resolvedModel = [...mappedModels][0];
                addArmCell(manifest.arm, harness, resolvedModel, manifest);
                addComparisonManifest(harness, resolvedModel, manifest);
            } else if (mappedModels?.size > 1) {
                const fallbackLabel = `${requested} (requested)`;
                addArmCell(manifest.arm, harness, fallbackLabel, manifest);
                for (const candidateModel of mappedModels) {
                    const hmKey = [harness, candidateModel].join('\u0000');
                    if (!ambiguousByHarnessModel.has(hmKey)) ambiguousByHarnessModel.set(hmKey, []);
                    ambiguousByHarnessModel.get(hmKey).push(manifest);
                }
            } else if (harnessModels?.has(requested)) {
                addArmCell(manifest.arm, harness, requested, manifest);
                addComparisonManifest(harness, requested, manifest);
            } else {
                const fallbackLabel = `${requested} (requested)`;
                addArmCell(manifest.arm, harness, fallbackLabel, manifest);
                addComparisonManifest(harness, fallbackLabel, manifest);
            }
            continue;
        }

        const harnessModels = confirmedByHarness.get(harness);
        addArmCell(manifest.arm, harness, 'unknown', manifest);
        if (harnessModels?.size > 0) {
            if (!unattributedByHarness.has(harness)) unattributedByHarness.set(harness, []);
            unattributedByHarness.get(harness).push(manifest);
        } else {
            addComparisonManifest(harness, 'unknown', manifest);
        }
    }

    const arms = [...byArmCell.values()].map(({runs, ...cell}) => ({
        ...cell,
        tasks: distinct(runs.map(run => run.task)),
        ...foldMemoryCoreRuns(runs)
    })).sort(byKeys('arm', 'harness', 'model'));

    const comparisons = [];

    for (const {harness, model, manifests: groupManifests} of [...byHarnessModel.values()].sort(byKeys('harness', 'model'))) {
        const hmKey         = [harness, model].join('\u0000'),
              treatmentArms = distinct(
                  groupManifests.filter(m => resolveMemoryCoreRole(m) === 'treatment').map(m => m.arm)
              );
        const controlRunsByTask = new Map(),
              nothingRunsByTask = new Map();

        for (const manifest of groupManifests) {
            const role = resolveMemoryCoreRole(manifest);
            if (role === 'control') {
                if (!controlRunsByTask.has(manifest.task)) controlRunsByTask.set(manifest.task, []);
                controlRunsByTask.get(manifest.task).push(manifest);
            } else if (role === 'nothing') {
                if (!nothingRunsByTask.has(manifest.task)) nothingRunsByTask.set(manifest.task, []);
                nothingRunsByTask.get(manifest.task).push(manifest);
            }
        }

        for (const treatmentArm of treatmentArms) {
            const treatmentRunsByTask = new Map(),
                  treatmentAllRuns    = [];

            for (const manifest of groupManifests) {
                if (manifest.arm === treatmentArm) {
                    treatmentAllRuns.push(manifest);
                    if (!treatmentRunsByTask.has(manifest.task)) treatmentRunsByTask.set(manifest.task, []);
                    treatmentRunsByTask.get(manifest.task).push(manifest);
                }
            }

            const pairedTaskIds = [...treatmentRunsByTask.keys()]
                .filter(taskId => controlRunsByTask.has(taskId))
                .sort();

            const pairedTasks           = [],
                  eligibleTasks         = [],
                  ineligibleTasks       = [],
                  eligibleTreatmentRuns = [],
                  eligibleControlRuns   = [],
                  eligibleNothingRuns   = [];

            let wins   = 0,
                losses = 0;

            for (const taskId of pairedTaskIds) {
                const tRuns     = treatmentRunsByTask.get(taskId),
                      cRuns     = controlRunsByTask.get(taskId),
                      nRuns     = nothingRunsByTask.get(taskId) || [],
                      treatment = foldMemoryCoreRuns(tRuns),
                      control   = foldMemoryCoreRuns(cRuns),
                      nothing   = nRuns.length > 0 ? foldMemoryCoreRuns(nRuns) : null;

                const tShas            = distinct(tRuns.map(r => r.corpusSha)),
                      cShas            = distinct(cRuns.map(r => r.corpusSha)),
                      tAllHaveSha      = tRuns.every(r => typeof r.corpusSha === 'string' && r.corpusSha.length > 0),
                      cAllHaveSha      = cRuns.every(r => typeof r.corpusSha === 'string' && r.corpusSha.length > 0),
                      corpusShaMatched = tAllHaveSha && cAllHaveSha && tShas.length === 1 && cShas.length === 1 && tShas[0] === cShas[0];

                const tSplits        = distinct(tRuns.map(r => r.splitId)),
                      cSplits        = distinct(cRuns.map(r => r.splitId)),
                      tAllHaveSplit  = tRuns.every(r => typeof r.splitId === 'string' && r.splitId.length > 0),
                      cAllHaveSplit  = cRuns.every(r => typeof r.splitId === 'string' && r.splitId.length > 0),
                      splitIdMatched = tAllHaveSplit && cAllHaveSplit && tSplits.length === 1 && cSplits.length === 1 && tSplits[0] === cSplits[0];

                const trialReasons      = checkTrialSetCompatibility(tRuns, cRuns),
                      trialSetMatched   = trialReasons.length === 0,
                      comparableMatched = tRuns.every(r => r.comparable !== false) && cRuns.every(r => r.comparable !== false);

                const ineligibilityReasons = [...trialReasons];

                if (!tAllHaveSha || !cAllHaveSha) {
                    ineligibilityReasons.push('missing-corpus-sha');
                } else if (!corpusShaMatched) {
                    ineligibilityReasons.push('corpus-sha-mismatch');
                }

                if (!tAllHaveSplit || !cAllHaveSplit) {
                    ineligibilityReasons.push('missing-split-id');
                } else if (!splitIdMatched) {
                    ineligibilityReasons.push('split-id-mismatch');
                }

                if (!comparableMatched) {
                    ineligibilityReasons.push('non-comparable-run');
                }

                if (nRuns.some(r => r.corpusSha !== null && r.corpusSha !== undefined)) {
                    ineligibilityReasons.push('nothing-arm-has-corpus');
                }

                if (splitIdMatched && nRuns.some(r => typeof r.splitId === 'string' && r.splitId.length > 0 && r.splitId !== tSplits[0])) {
                    ineligibilityReasons.push('nothing-split-id-mismatch');
                }

                const sortedReasons = [...new Set(ineligibilityReasons)].sort(),
                      eligible      = sortedReasons.length === 0;

                let outcome = 'ineligible';
                if (eligible) {
                    eligibleTreatmentRuns.push(...tRuns);
                    eligibleControlRuns.push(...cRuns);
                    eligibleNothingRuns.push(...nRuns);

                    if (treatment.passRate > control.passRate) {
                        outcome = 'win';
                        wins++;
                    } else if (treatment.passRate < control.passRate) {
                        outcome = 'loss';
                        losses++;
                    } else {
                        outcome = 'tie';
                    }
                }

                const pairEntry = {
                    task                : taskId,
                    splitId             : splitIdMatched ? tSplits[0] : null,
                    splitIdMatched,
                    treatmentSplitIds   : tSplits,
                    controlSplitIds     : cSplits,
                    corpusSha           : corpusShaMatched ? tShas[0] : null,
                    corpusShaMatched,
                    treatmentCorpusShas : tShas,
                    controlCorpusShas   : cShas,
                    trialSetMatched,
                    comparableMatched,
                    eligible,
                    ineligibilityReasons: sortedReasons,
                    treatment,
                    control,
                    nothing,
                    outcome
                };

                pairedTasks.push(pairEntry);
                if (eligible) {
                    eligibleTasks.push(pairEntry);
                } else {
                    ineligibleTasks.push(pairEntry);
                }
            }

            const relevantArms = new Set([treatmentArm, 'memory-core-workspace-markdown', 'memory-core-nothing']),
                  ambiguousForComparison    = (ambiguousByHarnessModel.get(hmKey) || []).filter(m => relevantArms.has(m.arm)),
                  unattributedForComparison = (unattributedByHarness.get(harness) || []).filter(m => relevantArms.has(m.arm)),
                  comparisonSplitIds        = distinct(eligibleTasks.map(item => item.splitId)),
                  comparisonReasonsSet      = new Set(ineligibleTasks.flatMap(item => item.ineligibilityReasons));

            if (comparisonSplitIds.length > 1) {
                comparisonReasonsSet.add('mixed-comparison-splits');
            }
            if (ambiguousForComparison.length > 0) {
                comparisonReasonsSet.add('ambiguous-unreported-model-failures');
            }
            if (unattributedForComparison.length > 0) {
                comparisonReasonsSet.add('unattributed-model-failures');
            }

            const provenanceAmbiguous            = ambiguousForComparison.length > 0 || unattributedForComparison.length > 0,
                  comparisonIneligibilityReasons = [...comparisonReasonsSet].sort(),
                  comparisonEligible             = ineligibleTasks.length === 0 && comparisonIneligibilityReasons.length === 0;

            const meanOf = values => values.length > 0
                ? values.reduce((sum, value) => sum + value, 0) / values.length
                : null;

            const treatmentPassRate = meanOf(eligibleTasks.map(item => item.treatment.passRate)),
                  controlPassRate   = meanOf(eligibleTasks.map(item => item.control.passRate)),
                  nothingRates      = eligibleTasks.filter(item => item.nothing !== null).map(item => item.nothing.passRate),
                  nothingPassRate   = meanOf(nothingRates),
                  passRateDelta     = treatmentPassRate !== null && controlPassRate !== null
                      ? Number((treatmentPassRate - controlPassRate).toFixed(12))
                      : null;

            const packageVersion        = distinct(treatmentAllRuns.map(r => r.packageVersion))[0] ?? null,
                  unsupportedModalities = distinct(treatmentAllRuns.flatMap(r => Array.isArray(r.unsupportedModalities) ? r.unsupportedModalities : [])),
                  baseSignTest          = exactBinomialSignTest({
                      wins,
                      losses,
                      totalPairedTasks: eligibleTasks.length
                  }),
                  signTest              = comparisonEligible
                      ? {
                          ...baseSignTest,
                          eligible: true
                      }
                      : {
                          ...baseSignTest,
                          eligible         : false,
                          meetsDeclaredRule: false,
                          passesBar        : false,
                          verdict          : 'inconclusive'
                      };

            comparisons.push({
                harness,
                model,
                treatmentArm,
                packageVersion,
                controlArm           : 'memory-core-workspace-markdown',
                nothingArm           : 'memory-core-nothing',
                unsupportedModalities,
                pairedTasks,
                eligibility          : {
                    eligible            : comparisonEligible,
                    totalTasks          : pairedTasks.length,
                    eligibleTasks       : eligibleTasks.length,
                    ineligibleTasks     : ineligibleTasks.length,
                    splitIds            : comparisonSplitIds,
                    provenanceAmbiguous,
                    unattributedFailures: ambiguousForComparison.length + unattributedForComparison.length,
                    reasons             : comparisonIneligibilityReasons
                },
                armDelta             : {
                    treatmentPassRate,
                    controlPassRate,
                    nothingPassRate,
                    passRateDelta
                },
                stage2               : {
                    treatment: foldMemoryCoreRuns(eligibleTreatmentRuns),
                    control  : foldMemoryCoreRuns(eligibleControlRuns),
                    nothing  : eligibleNothingRuns.length > 0 ? foldMemoryCoreRuns(eligibleNothingRuns) : null
                },
                signTest
            });
        }
    }

    comparisons.sort(byKeys('treatmentArm', 'harness', 'model'));

    return {
        schema: 1,
        arms,
        comparisons
    };
}

/**
 * @summary Groups manifests into cells (task, arm, harness, model) and folds each cell's runs. A run whose transcript
 * named no model is grouped under its requested model, marked as such, so it never passes for a confirmed one.
 * @param {Object[]} manifests
 * @returns {Object[]} One row per cell, sorted by task, arm and model
 */
export function summarizeManifests(manifests) {
    const cells = new Map();

    for (const manifest of manifests) {
        const model = manifest.reportedModel ?? manifest.model ?? (manifest.requestedModel ? `${manifest.requestedModel} (requested)` : 'unknown'),
              key   = [manifest.task, manifest.arm, manifest.harness, model].join('\u0000');

        if (!cells.has(key)) {
            cells.set(key, {task: manifest.task, arm: manifest.arm, harness: manifest.harness, model, runs: []});
        }
        cells.get(key).runs.push(manifest);
    }

    const distinct = values => [...new Set(values.filter(Boolean))].sort().join(', ') || null;

    return [...cells.values()].map(({runs, ...cell}) => {
        const passed = runs.filter(run => run.pass === true).length,
              row    = {
                  ...cell,
                  runs       : runs.length,
                  passed,
                  successRate: passed / runs.length,
                  comparable : runs.every(run => run.comparable !== false),
                  engine     : distinct(runs.map(run => run.engine)),
                  skills     : distinct(runs.map(run => run.skills)),
                  tokens     : spread(runs.map(run => run.tokens?.total)),
                  costUsd    : spread(runs.map(run => run.costUsd)),
                  wallTimeMs : spread(runs.map(run => run.wallTimeMs)),
                  turns      : spread(runs.map(run => run.turns))
              };

        if (runs.some(isMemoryCoreManifest)) {
            const mcStats = foldMemoryCoreRuns(runs);
            row.packageVersion        = distinct(runs.map(run => run.packageVersion));
            row.corpusSha             = distinct(runs.map(run => run.corpusSha));
            row.splitId               = distinct(runs.map(run => run.splitId));
            row.stage2HitRate         = mcStats.stage2HitRate;
            row.stage2QueryHitRate    = mcStats.meanQueryHitRate;
        }

        return row;
    }).sort(byKeys('task', 'arm', 'harness', 'model'));
}

/**
 * @summary Builds the export a published view reads: the measured rows, the declared pending models, the end of
 * the newest run they include, and (when Memory Core manifests are present) the paired Memory Core comparison block.
 * @param {{manifests: Object[], pending: Object[]}} results From {@link readResults}
 * @returns {{schema: Number, measuredThrough: String|null, rows: Object[], pending: Object[], memoryCore?: Object}}
 */
export function buildExport({manifests, pending}) {
    const ends       = manifests.map(manifest => manifest.endedAt).filter(Boolean).sort(),
          memoryCore = summarizeMemoryCore(manifests);

    return {
        schema         : 1,
        measuredThrough: ends.at(-1) ?? null,
        rows           : summarizeManifests(manifests),
        pending        : [...pending].sort(byKeys('harness', 'model')),
        ...(memoryCore.arms.length > 0 ? {memoryCore} : {})
    };
}

/**
 * @summary Renders the summary rows as one Markdown table per task, optional Memory Core paired comparisons,
 * then the pending models.
 * @param {Object[]} rows From {@link summarizeManifests}
 * @param {Object[]} [pending=[]] From {@link readResults}
 * @param {Object|null} [memoryCore=null] From {@link summarizeMemoryCore}
 * @returns {String}
 */
export function renderMarkdown(rows, pending = [], memoryCore = null) {
    const format = (value, digits = 0) => value === null ? 'n/a' :
              `${value.median.toFixed(digits)} (${value.min.toFixed(digits)}–${value.max.toFixed(digits)})`,
          pct    = value => value === null || value === undefined ? 'n/a' : `${(value * 100).toFixed(1)}%`,
          tasks  = [...new Set(rows.map(row => row.task))],
          lines  = [];

    for (const task of tasks) {
        lines.push(`## ${task}`, '',
            '| Arm | Harness | Model | Runs | Passed | Tokens, median (range) | Cost USD | Wall time s | Turns | Engine | Skills |',
            '|:---|:---|:---|---:|---:|---:|---:|---:|---:|:---|:---|');

        for (const row of rows.filter(row => row.task === task)) {
            const wallTime = row.wallTimeMs && {...row.wallTimeMs, median: row.wallTimeMs.median / 1000,
                min: row.wallTimeMs.min / 1000, max: row.wallTimeMs.max / 1000};

            lines.push(`| ${row.arm}${row.comparable ? '' : ' (not comparable)'} | ${row.harness} | ${row.model} | ${row.runs} | ${row.passed} | ` +
                `${format(row.tokens)} | ${format(row.costUsd, 2)} | ${format(wallTime, 1)} | ${format(row.turns)} | ` +
                `${row.engine ?? 'n/a'} | ${row.skills ?? 'n/a'} |`);
        }
        lines.push('');
    }

    if (memoryCore?.comparisons?.length) {
        lines.push('## Memory Core Paired Comparisons', '',
            '| Treatment | Control | Harness | Model | Paired | W/L/T | Delta | Stage-2 Hit (T / C) | Nothing Control | Sign-Test p | Verdict |',
            '|:---|:---|:---|:---|---:|:---|---:|:---|---:|---:|:---|');

        for (const cmp of memoryCore.comparisons) {
            const st     = cmp.signTest,
                  delta  = cmp.armDelta.passRateDelta === null ? 'n/a' : `${cmp.armDelta.passRateDelta >= 0 ? '+' : ''}${(cmp.armDelta.passRateDelta * 100).toFixed(1)}pp`,
                  s2Pair = `${pct(cmp.stage2.treatment.stage2HitRate)} / ${pct(cmp.stage2.control.stage2HitRate)}`,
                  paired = cmp.eligibility?.ineligibleTasks > 0
                      ? `${st.totalPairedTasks}/${cmp.eligibility.totalTasks}`
                      : String(st.totalPairedTasks);

            lines.push(`| ${cmp.treatmentArm} | ${cmp.controlArm} | ${cmp.harness} | ${cmp.model} | ${paired} | ` +
                `${st.wins}/${st.losses}/${st.ties} | ${delta} | ${s2Pair} | ${pct(cmp.armDelta.nothingPassRate)} | ` +
                `${st.pValue.toFixed(5)} | ${st.verdict} |`);
        }
        lines.push('');
    }

    if (pending.length) {
        lines.push('## Pending', '', '| Harness | Model | Reason | Since |', '|:---|:---|:---|:---|');
        pending.forEach(entry => lines.push(`| ${entry.harness} | ${entry.model} | ${entry.reason} | ${entry.since ?? 'n/a'} |`));
        lines.push('');
    }

    return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    const args     = process.argv.slice(2),
          jsonIdx  = args.indexOf('--json'),
          jsonFile = jsonIdx > -1 ? args[jsonIdx + 1] : null,
          dir      = args.find((arg, i) => !arg.startsWith('--') && (jsonIdx === -1 || i !== jsonIdx + 1));

    if (!dir || (jsonIdx > -1 && (!jsonFile || jsonFile.startsWith('--')))) {
        console.error('Usage: node scripts/generate-agent-benchmark-summary.mjs <results-dir> [--json <export-file>]');
        process.exit(1);
    }

    const summary = buildExport(await readResults(path.resolve(dir)));

    if (jsonFile) {
        await fs.outputJson(path.resolve(jsonFile), summary, {spaces: 2});
    }
    console.log(renderMarkdown(summary.rows, summary.pending, summary.memoryCore ?? null));
}
