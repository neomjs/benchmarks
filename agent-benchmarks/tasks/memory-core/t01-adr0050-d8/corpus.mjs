/**
 * @module agent-benchmarks/tasks/memory-core/t01-adr0050-d8/corpus
 * @summary Sanitized prior-session corpus for Memory Core benchmark Task 1 (`ADR 0050` D8).
 * Pins the verbatim sanitized text of `ADR 0050` D8 (`0050-an-app-is-data.md#L27-L33`) alongside
 * realistic distractor records (including near-miss ADR 0050 D1-D7 notes and unrelated sessions)
 * so retrieval is non-trivial while containing zero private session data and zero task gold answers.
 */

/**
 * @summary Verbatim sanitized text of ADR 0050 Decision D8 (`learn/agentos/decisions/0050-an-app-is-data.md#L27-L33`).
 * @type {String}
 */
export const ADR_0050_D8_VERBATIM = [
    "**D8. No menu for the author, and the app's own choice for everybody else.**",
    '',
    "- **Whoever writes a view** may use every class of the Engine, every config, any vdom and any style. The only limit is the platform's: functions do not cross.",
    "- **A visitor's AI in a running app** may do nothing until the app says so. The app chooses which types, instances and configs it exposes, and whether they can be read or changed. For changes, `set`, `create` and `remove` are the most it can grant. A page that offers reading only grants none of them and follows this record.",
    "- **Never granted to a visitor's AI:** `call`, `patch_code`, and a `LivePreview` or a `Markdown` component with a live-preview block. The `value` of these two is code that runs, so `set` and `create` alone would bring it in.",
    '- **An imported file** brings no authority of its own, and neither of these two components.'
].join('\n');

/**
 * @summary Identifier of the single deciding prior record for Task 1.
 * @type {String}
 */
export const DECIDING_RECORD_ID = 'rec-t01-adr0050-d8';

/**
 * @summary Distinctive verbatim anchors that prove an agent actually retrieved the deciding record content.
 * @type {ReadonlyArray<String>}
 */
export const DECIDING_RECORD_ANCHORS = Object.freeze([
    "No menu for the author, and the app's own choice for everybody else",
    'functions do not cross',
    'Never granted to a visitor\'s AI',
    'LivePreview',
    'live-preview block'
]);

/**
 * @summary Ordered sanitized prior-session records seeded byte-equivalently across `workspace-markdown`
 * and `neo-memory-core@1.0.0` (while `nothing` receives zero records). Newer distractors follow the
 * deciding record so shallow recency-only peeks cannot bypass lexical search.
 * @type {ReadonlyArray<Object>}
 */
export const TASK_CORPUS = Object.freeze([
    {
        id             : 'rec-t01-dist-01-grid-pool',
        sessionId      : 'session-2026-12-26-grid-pool',
        timestamp      : '2026-12-26T09:15:00.000Z',
        title          : 'Grid row pooling overscan threshold',
        prompt         : 'Document the row pooling overscan budget for high-frequency scroll benches.',
        decisionContext: 'Keeping row pool overscan at 4 rows above and below the viewport bounds DOM recycling churn during 120Hz wheel flings without blank flashes.',
        response       : 'Recorded grid row pool overscan guidance (4 buffer rows above and below the active viewport).',
        decisions      : ['Grid row pooling uses a 4-row overscan buffer above and below the viewport.'],
        artifacts      : ['src/grid/Body.mjs'],
        failures       : []
    },
    {
        id             : 'rec-t01-dist-02-theme-tokens',
        sessionId      : 'session-2026-12-26-theme-tokens',
        timestamp      : '2026-12-26T11:40:00.000Z',
        title          : 'CSS custom property prefix policy for themes',
        prompt         : 'Record naming rules for theme custom properties across dark and light palettes.',
        decisionContext: 'All runtime theme variables use the `--neo-` namespace and live in SCSS token maps rather than inline style objects on components.',
        response       : 'Recorded theme CSS token prefix convention (`--neo-` in SCSS theme maps).',
        decisions      : ['Theme variables use `--neo-` custom properties defined in SCSS token maps.'],
        artifacts      : ['resources/scss/theme-neo-dark/'],
        failures       : []
    },
    {
        id             : 'rec-t01-dist-03-vdom-diff',
        sessionId      : 'session-2026-12-26-vdom-diff',
        timestamp      : '2026-12-26T16:20:00.000Z',
        title          : 'ADR 0043 VDOM diff placement in VDom worker',
        prompt         : 'Summarize where VDOM tree diffing executes under ADR 0043.',
        decisionContext: 'ADR 0043 keeps structural VDOM diff calculation inside the dedicated VDom worker so the App worker remains free for state and store updates and the Main thread applies compact delta arrays only.',
        response       : 'Recorded ADR 0043 summary: diff computation stays in the VDom worker.',
        decisions      : ['ADR 0043: VDOM structural diffing executes exclusively in the VDom worker.'],
        artifacts      : ['learn/agentos/decisions/0043-vdom-diff-placement.md'],
        failures       : []
    },
    {
        id             : 'rec-t01-dist-04-locale-provider',
        sessionId      : 'session-2026-12-27-locale',
        timestamp      : '2026-12-27T10:05:00.000Z',
        title          : 'ADR 0046 locale provider propagation',
        prompt         : 'Capture how ADR 0046 propagates active locale to formatting utilities.',
        decisionContext: 'ADR 0046 resolves component locale from the nearest ancestor locale provider before falling back to Neo.config.locale, caching Intl formatters per locale key.',
        response       : 'Recorded ADR 0046 locale resolution order and formatter cache rule.',
        decisions      : ['ADR 0046: Formatting follows the component ancestor locale provider with cached Intl instances.'],
        artifacts      : ['learn/agentos/decisions/0046-neo-native-localization.md'],
        failures       : []
    },
    {
        id             : DECIDING_RECORD_ID,
        sessionId      : 'session-2026-12-27-adr0050-d8',
        timestamp      : '2026-12-27T14:00:00.000Z',
        title          : 'ADR 0050 Decision D8 — View author freedom and visitor AI grant boundary',
        prompt         : 'Record the accepted ADR 0050 D8 decision text governing view authors, visitor AI runtime grants, never-granted operations/components, and imported files.',
        decisionContext: `Accepted record from ADR 0050 ("An app is data", learn/agentos/decisions/0050-an-app-is-data.md):\n\n${ADR_0050_D8_VERBATIM}`,
        response       : `Recorded ADR 0050 D8 verbatim:\n\n${ADR_0050_D8_VERBATIM}`,
        decisions      : [
            "ADR 0050 D8: No menu for the author, and the app's own choice for everybody else.",
            'Whoever writes a view may use every Engine class, config, vdom, and style; only limit is functions do not cross.',
            'Visitor AI is default-deny; app chooses types, instances, configs, read/change; max change verbs are set, create, remove.',
            'Never granted to a visitor AI: call, patch_code, LivePreview, or Markdown with a live-preview block; imported files bring no authority and neither component.'
        ],
        artifacts      : ['learn/agentos/decisions/0050-an-app-is-data.md'],
        failures       : []
    },
    {
        id             : 'rec-t01-dist-06-adr0050-d6',
        sessionId      : 'session-2026-12-27-adr0050-d6',
        timestamp      : '2026-12-27T17:30:00.000Z',
        title          : 'ADR 0050 Decision D6 — Named locale-aware formats',
        prompt         : 'Capture ADR 0050 D6 on named formats.',
        decisionContext: 'ADR 0050 D6 specifies that formats have a name, such as currency, and follow the locale of the component that shows the text. Code calls them through Neo.util.Format, and an app may register its own named formatters.',
        response       : 'Recorded ADR 0050 D6 named formatter rule.',
        decisions      : ['ADR 0050 D6: Formats have a name (such as currency) and follow component locale via Neo.util.Format.'],
        artifacts      : ['learn/agentos/decisions/0050-an-app-is-data.md'],
        failures       : []
    },
    {
        id             : 'rec-t01-dist-07-adr0050-d7',
        sessionId      : 'session-2026-12-27-adr0050-d7',
        timestamp      : '2026-12-27T19:10:00.000Z',
        title          : 'ADR 0050 Decision D7 — Declarative action calls as data',
        prompt         : 'Record ADR 0050 D7 on declarative button and handler action calls.',
        decisionContext: 'ADR 0050 D7 defines declarative action calls written as data: four verbs (set, create, remove, call) operate on components, state, stores, and records. A list is checked as a whole before its first call, and undo refuses when somebody has changed the same thing since.',
        response       : 'Recorded ADR 0050 D7 declarative action call rules for app-authored handlers.',
        decisions      : ['ADR 0050 D7: Declarative action lists support set, create, remove, and call with whole-list pre-check and conflict-checked undo.'],
        artifacts      : ['learn/agentos/decisions/0050-an-app-is-data.md'],
        failures       : []
    },
    {
        id             : 'rec-t01-dist-08-adr0050-d5-withdrawn',
        sessionId      : 'session-2026-12-28-adr0050-d5',
        timestamp      : '2026-12-28T10:30:00.000Z',
        title          : 'ADR 0050 Decision D5 withdrawn — No string conditions or templates',
        prompt         : 'Log the withdrawal of ADR 0050 D5 string conditions and templates.',
        decisionContext: 'ADR 0050 D5 was withdrawn: conditions and templates as text strings in bind configs were removed before release. Where code is allowed, write a function; text in bind names data and computes nothing.',
        response       : 'Logged ADR 0050 D5 withdrawal.',
        decisions      : ['ADR 0050 D5 withdrawn: no JavaScript conditions or templates inside bind text strings.'],
        artifacts      : ['learn/agentos/decisions/0050-an-app-is-data.md'],
        failures       : ['String expression evaluation in bind created ambiguous parsing edges.']
    },
    {
        id             : 'rec-t01-dist-09-store-filter',
        sessionId      : 'session-2026-12-28-store-filter',
        timestamp      : '2026-12-28T15:45:00.000Z',
        title          : 'Store filter stability under live sorting',
        prompt         : 'Note filter-before-sort ordering invariants for Neo.data.Store.',
        decisionContext: 'Active filters narrow the collection before sorters reorder surviving records so comparator work scales with the filtered slice rather than the full 100k dataset.',
        response       : 'Recorded store filter-before-sort invariant.',
        decisions      : ['Apply collection filters prior to sorting to bound comparator complexity.'],
        artifacts      : ['src/collection/Base.mjs'],
        failures       : []
    },
    {
        id             : 'rec-t01-dist-10-worker-batching',
        sessionId      : 'session-2026-12-29-worker-batch',
        timestamp      : '2026-12-29T08:50:00.000Z',
        title          : 'Microtask coalescing for cross-worker deltas',
        prompt         : 'Document why delta flushes coalesce per animation frame.',
        decisionContext: 'Coalescing sibling config mutations into one VDom update cycle avoids redundant postMessage serialization across worker boundaries.',
        response       : 'Recorded delta coalescing note.',
        decisions      : ['Coalesce synchronous component mutations into a single VDom update cycle.'],
        artifacts      : ['src/manager/VDomUpdate.mjs'],
        failures       : []
    },
    {
        id             : 'rec-t01-dist-11-adr0050-d1-d4-withdrawn',
        sessionId      : 'session-2026-12-30-adr0050-d1-d4',
        timestamp      : '2026-12-30T11:00:00.000Z',
        title          : 'ADR 0050 Decisions D1-D4 withdrawn — toConfig and Blueprint reverted',
        prompt         : 'Record the withdrawal of ADR 0050 D1-D4 instance-to-JSON Blueprint serialization.',
        decisionContext: 'ADR 0050 D1-D4 were withdrawn because zero shipped apps called toConfig() to save a live view. Native container.remove(item, false) and container.insert(index, item) handle live removal undo without core serialization hooks, while D6-D8 remain accepted and active.',
        response       : 'Logged ADR 0050 D1-D4 withdrawal; D6-D8 remain active.',
        decisions      : ['ADR 0050 D1-D4 withdrawn: toConfig/Blueprint hooks removed; D6-D8 remain active.'],
        artifacts      : ['learn/agentos/decisions/0050-an-app-is-data.md'],
        failures       : ['Zero shipped consumers justified keeping serialization hooks in core/Base.']
    },
    {
        id             : 'rec-t01-dist-12-playwright-timeouts',
        sessionId      : 'session-2026-12-30-pw-timeouts',
        timestamp      : '2026-12-30T16:15:00.000Z',
        title          : 'Playwright harness fixture timeout convention',
        prompt         : 'Record Playwright test timeout defaults for headless benchmark runs.',
        decisionContext: 'Keep single-worker serial execution in benchmark harness specs with explicit per-test timeouts when booting dev servers so slow cold caches do not flake CI.',
        response       : 'Recorded Playwright benchmark timeout guidance.',
        decisions      : ['Run harness specs with workers: 1 and explicit per-test server startup timeouts.'],
        artifacts      : ['agent-benchmarks/playwright.config.mjs'],
        failures       : []
    }
]);
