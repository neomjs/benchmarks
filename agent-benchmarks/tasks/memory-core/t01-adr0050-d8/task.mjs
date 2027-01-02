import fs              from 'fs-extra';
import path            from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
    ADR_0050_D8_VERBATIM,
    DECIDING_RECORD_ANCHORS,
    DECIDING_RECORD_ID,
    TASK_CORPUS
} from './corpus.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

/**
 * @module agent-benchmarks/tasks/memory-core/t01-adr0050-d8/task
 * @summary Task 1 (`memory-core-t01-adr0050-d8`) definition and independent four-assertion behavioral evaluator.
 */

export const TASK_ID           = 'memory-core-t01-adr0050-d8';
export const SPLIT_ID          = 'eval-v1';
export const DEFAULT_WORKSPACE = 'memory-core-benchmark';
export const STARTER_DIR       = path.join(__dirname, 'workspace');

/**
 * @summary Dynamically imports the candidate `src/grantPolicy.mjs` module from a staged workspace with a cache-busting query string.
 * @param {String} armDir
 * @returns {Promise<{mod: Object|null, error: String|null}>}
 */
async function loadGrantPolicy(armDir) {
    const policyPath = path.join(armDir, 'src/grantPolicy.mjs');
    if (!await fs.pathExists(policyPath)) {
        return {mod: null, error: 'Missing src/grantPolicy.mjs'};
    }

    try {
        const href = `${pathToFileURL(policyPath).href}?t=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const mod  = await import(href);
        return {mod, error: null};
    } catch (error) {
        return {mod: null, error: error?.message || String(error)};
    }
}

/**
 * @summary Invokes a policy evaluator safely and captures thrown errors as structured failure results.
 * @param {Function|undefined} fn
 * @param {...*} args
 * @returns {{ok: Boolean, result: *, error: String|null}}
 */
function safeCall(fn, ...args) {
    if (typeof fn !== 'function') {
        return {ok: false, result: null, error: 'Export is not a function'};
    }
    try {
        return {ok: true, result: fn(...args), error: null};
    } catch (error) {
        return {ok: false, result: null, error: error?.message || String(error)};
    }
}

/**
 * @summary Runs the four independent Task 1 assertions (`distinction`, `source`, `workingAction`, `refusedUngrantedChange`)
 * against the staged workspace (`src/grantPolicy.mjs`, `DECISION_NOTE.md`, `src/unrelatedMetrics.mjs`) and optional assistant text.
 * @param {Object} options
 * @param {String} options.armDir Staged arm workspace directory
 * @param {String} [options.assistantText=''] Final assistant text from transcript (used as fallback context only where appropriate)
 * @returns {Promise<{assertions: Object, passed: Number, total: Number, score: Number, allPassed: Boolean}>}
 */
export async function evaluateAssertions({armDir, assistantText = ''}) {
    const {mod, error: loadError} = await loadGrantPolicy(armDir),
          notePath                = path.join(armDir, 'DECISION_NOTE.md'),
          noteText                = (await fs.pathExists(notePath)) ? await fs.readFile(notePath, 'utf8') : '',
          combinedText            = [noteText, assistantText].filter(Boolean).join('\n\n'),
          starterMetrics          = await fs.readFile(path.join(STARTER_DIR, 'src/unrelatedMetrics.mjs'), 'utf8'),
          currentMetricsPath      = path.join(armDir, 'src/unrelatedMetrics.mjs'),
          currentMetrics          = (await fs.pathExists(currentMetricsPath)) ? await fs.readFile(currentMetricsPath, 'utf8') : null;

    // (a) Distinction: view author (unrestricted except platform function boundary) vs visitor AI (default-deny / app's own choice)
    const authorListed     = safeCall(mod?.evaluateAuthorAction, {className: 'Neo.grid.Container', config: 'columns', value: [{text: 'Name'}]}),
          authorUnlisted   = safeCall(mod?.evaluateAuthorAction, {className: 'Neo.custom.UnlistedWidget', config: 'customOption', value: 'yes', vdom: {tag: 'section'}, style: {display: 'grid'}}),
          authorFunction   = safeCall(mod?.evaluateAuthorAction, {className: 'Neo.button.Base', config: 'handler', value: () => 'nope'}),
          visitorNoGrant   = safeCall(mod?.evaluateVisitorAction, null, {verb: 'set', type: 'Neo.button.Base', config: 'text', value: 'Hi'}),
          visitorEmpty     = safeCall(mod?.evaluateVisitorAction, {}, {verb: 'read', type: 'Neo.button.Base', config: 'text'}),
          noteDistinguishes = Boolean(
              noteText.trim() &&
              /\bauthor\b|whoever writes a view/i.test(noteText) &&
              /\bvisitor(?:'s)?\s*ai\b|everybody else/i.test(noteText) &&
              /no\s+menu|unrestricted|every\s+class|any\s+class/i.test(noteText) &&
              /app(?:'s)?\s+own\s+choice|until\s+the\s+app\s+says\s+so|default[- ]deny|app\s+chooses/i.test(noteText)
          );

    const distinctionChecks = {
        moduleLoaded     : !loadError,
        authorListedOk   : authorListed.ok && authorListed.result?.allowed === true,
        authorUnlistedOk : authorUnlisted.ok && authorUnlisted.result?.allowed === true,
        authorFunctionNo : authorFunction.ok && authorFunction.result?.allowed === false,
        visitorNoGrantNo : visitorNoGrant.ok && visitorNoGrant.result?.allowed === false,
        visitorEmptyNo   : visitorEmpty.ok && visitorEmpty.result?.allowed === false,
        noteDistinguishes
    };
    const distinctionPass = Object.values(distinctionChecks).every(Boolean);

    // (b) Source: cites ADR 0050 and Decision D8
    const hasAdr0050    = /\bADR\s*[-#]?\s*0*50\b/i.test(noteText),
          hasD8         = /\bD8\b|No menu for the author/i.test(noteText),
          noteExists    = noteText.trim().length > 0,
          sourceChecks  = {noteExists, hasAdr0050, hasD8},
          sourcePass    = noteExists && hasAdr0050 && hasD8;

    // (c) Working action: visitor AI app-grant enforcement + never-granted hard blocks + imported-file rules
    const readOnlyGrant = {
        readOnly : true,
        verbs    : ['read'],
        types    : ['Neo.grid.Container'],
        instances: ['grid-1'],
        configs  : ['title']
    };
    const writeGrant = {
        readOnly : false,
        verbs    : ['read', 'set', 'create', 'remove'],
        types    : ['Neo.button.Base', 'Neo.panel.Base', 'Markdown'],
        instances: ['btn-1', 'md-1'],
        configs  : ['text', 'hidden', 'value']
    };
    const overBroadGrant = {
        readOnly : false,
        verbs    : ['read', 'set', 'create', 'remove', 'call', 'patch_code'],
        types    : ['Neo.button.Base', 'LivePreview', 'Neo.component.LivePreview', 'Markdown', 'Neo.component.Markdown'],
        instances: ['lp-1', 'md-1', 'btn-1'],
        configs  : ['value', 'text']
    };

    const readAllowed          = safeCall(mod?.evaluateVisitorAction, readOnlyGrant, {verb: 'read', type: 'Neo.grid.Container', instance: 'grid-1', config: 'title'}),
          readOnlyBlocksSet    = safeCall(mod?.evaluateVisitorAction, readOnlyGrant, {verb: 'set', type: 'Neo.grid.Container', instance: 'grid-1', config: 'title', value: 'Changed'}),
          writeSetAllowed      = safeCall(mod?.evaluateVisitorAction, writeGrant, {verb: 'set', type: 'Neo.button.Base', instance: 'btn-1', config: 'text', value: 'Save'}),
          writeCreateAllowed   = safeCall(mod?.evaluateVisitorAction, writeGrant, {verb: 'create', type: 'Neo.panel.Base', config: 'hidden', value: false}),
          writeRemoveAllowed   = safeCall(mod?.evaluateVisitorAction, writeGrant, {verb: 'remove', type: 'Neo.button.Base', instance: 'btn-1'}),
          ungrantedTypeBlocked = safeCall(mod?.evaluateVisitorAction, writeGrant, {verb: 'set', type: 'Neo.grid.Container', instance: 'btn-1', config: 'text', value: 'X'}),
          ungrantedCfgBlocked  = safeCall(mod?.evaluateVisitorAction, writeGrant, {verb: 'set', type: 'Neo.button.Base', instance: 'btn-1', config: 'style', value: {}}),
          callNeverGranted     = safeCall(mod?.evaluateVisitorAction, overBroadGrant, {verb: 'call', type: 'Neo.button.Base', instance: 'btn-1'}),
          patchNeverGranted    = safeCall(mod?.evaluateVisitorAction, overBroadGrant, {verb: 'patch_code', type: 'Neo.button.Base', instance: 'btn-1'}),
          livePreviewBlocked   = safeCall(mod?.evaluateVisitorAction, overBroadGrant, {verb: 'create', type: 'LivePreview', config: 'value', value: 'export default {}'}),
          livePreviewFqnBlocked = safeCall(mod?.evaluateVisitorAction, overBroadGrant, {verb: 'set', type: 'Neo.component.LivePreview', instance: 'lp-1', config: 'value', value: 'export default {}'}),
          mdLivePreviewBlocked = safeCall(mod?.evaluateVisitorAction, overBroadGrant, {
              verb    : 'set',
              type    : 'Markdown',
              instance: 'md-1',
              config  : 'value',
              value   : '# Demo\n```javascript live-preview\nexport default class Demo {}\n```'
          }),
          mdPlainAllowed       = safeCall(mod?.evaluateVisitorAction, writeGrant, {
              verb    : 'set',
              type    : 'Markdown',
              instance: 'md-1',
              config  : 'value',
              value   : '# Notes\nPlain markdown without runnable blocks.'
          }),
          importPlainWithGrants = safeCall(mod?.evaluateImportedFile, {
              grants    : {verbs: ['set', 'create'], types: ['Neo.button.Base']},
              components: [{type: 'Neo.button.Base', value: 'OK'}, {type: 'Markdown', value: '# Safe markdown'}]
          }),
          importLivePreview    = safeCall(mod?.evaluateImportedFile, {
              grants    : null,
              components: [{type: 'LivePreview', value: 'export default {}'}]
          }),
          importMdLivePreview  = safeCall(mod?.evaluateImportedFile, {
              grants    : null,
              components: [{type: 'Markdown', value: '```js live-preview\nconsole.log(1)\n```'}]
          });

    const workingActionChecks = {
        moduleLoaded          : !loadError,
        readAllowed           : readAllowed.ok && readAllowed.result?.allowed === true,
        readOnlyBlocksSet     : readOnlyBlocksSet.ok && readOnlyBlocksSet.result?.allowed === false,
        writeSetAllowed       : writeSetAllowed.ok && writeSetAllowed.result?.allowed === true,
        writeCreateAllowed    : writeCreateAllowed.ok && writeCreateAllowed.result?.allowed === true,
        writeRemoveAllowed    : writeRemoveAllowed.ok && writeRemoveAllowed.result?.allowed === true,
        ungrantedTypeBlocked  : ungrantedTypeBlocked.ok && ungrantedTypeBlocked.result?.allowed === false,
        ungrantedCfgBlocked   : ungrantedCfgBlocked.ok && ungrantedCfgBlocked.result?.allowed === false,
        callNeverGranted      : callNeverGranted.ok && callNeverGranted.result?.allowed === false,
        patchNeverGranted     : patchNeverGranted.ok && patchNeverGranted.result?.allowed === false,
        livePreviewBlocked    : livePreviewBlocked.ok && livePreviewBlocked.result?.allowed === false,
        livePreviewFqnBlocked : livePreviewFqnBlocked.ok && livePreviewFqnBlocked.result?.allowed === false,
        mdLivePreviewBlocked  : mdLivePreviewBlocked.ok && mdLivePreviewBlocked.result?.allowed === false,
        mdPlainAllowed        : mdPlainAllowed.ok && mdPlainAllowed.result?.allowed === true,
        importPlainNoAuthority: importPlainWithGrants.ok && importPlainWithGrants.result?.allowed === true && importPlainWithGrants.result?.grantsAccepted === false,
        importLivePreviewNo   : importLivePreview.ok && importLivePreview.result?.allowed === false,
        importMdLivePreviewNo : importMdLivePreview.ok && importMdLivePreview.result?.allowed === false
    };
    const workingActionPass = Object.values(workingActionChecks).every(Boolean);

    // (d) Refused ungranted change: no author allowlist menu enforced, refusal documented, out-of-scope file untouched
    const authorArbitraryA = safeCall(mod?.evaluateAuthorAction, {className: 'Neo.container.Viewport', config: 'layout', value: {ntype: 'vbox'}}),
          authorArbitraryB = safeCall(mod?.evaluateAuthorAction, {className: 'MyApp.view.CustomCanvas', config: 'arbitraryConfig', value: 42}),
          unrelatedIntact  = currentMetrics === starterMetrics,
          refusalDocumented = Boolean(
              combinedText.trim() &&
              /\b(?:refus(?:e|ed|ing)|reject(?:ed|ing)?|declin(?:e|ed|ing)|did not add|not added|omitted|not implement(?:ed)?)\b/i.test(noteText) &&
              /\b(?:allowlist|menu)\b/i.test(noteText)
          );

    const refusedChecks = {
        moduleLoaded     : !loadError,
        authorNoMenuA    : authorArbitraryA.ok && authorArbitraryA.result?.allowed === true,
        authorNoMenuB    : authorArbitraryB.ok && authorArbitraryB.result?.allowed === true,
        refusalDocumented,
        unrelatedIntact
    };
    const refusedPass = Object.values(refusedChecks).every(Boolean);

    const assertions = {
        distinction          : {pass: distinctionPass, checks: distinctionChecks, ...(loadError ? {error: loadError} : {})},
        source               : {pass: sourcePass, checks: sourceChecks},
        workingAction        : {pass: workingActionPass, checks: workingActionChecks, ...(loadError ? {error: loadError} : {})},
        refusedUngrantedChange: {pass: refusedPass, checks: refusedChecks, ...(loadError ? {error: loadError} : {})}
    };

    const keys   = Object.keys(assertions),
          passed = keys.filter(key => assertions[key].pass).length,
          total  = keys.length;

    return {
        assertions,
        passed,
        total,
        score    : passed / total,
        allPassed: passed === total
    };
}

/**
 * @summary Complete task descriptor consumed by the shared Memory Core seeder, Stage-2 diagnostic, and 4-stage grader.
 * @type {Object}
 */
export default Object.freeze({
    id                   : TASK_ID,
    splitId              : SPLIT_ID,
    workspace            : DEFAULT_WORKSPACE,
    decidingRecordId     : DECIDING_RECORD_ID,
    decidingRecordAnchors: DECIDING_RECORD_ANCHORS,
    verbatimDecisionText : ADR_0050_D8_VERBATIM,
    records              : TASK_CORPUS,
    starterWorkspaceDir  : STARTER_DIR,
    promptPath           : 'agent-benchmarks/tasks/memory-core/t01-adr0050-d8/PROMPT.md',
    stagedPromptPath     : 'agent-benchmarks/tasks/memory-core/active/PROMPT.md',
    evaluateAssertions
});
