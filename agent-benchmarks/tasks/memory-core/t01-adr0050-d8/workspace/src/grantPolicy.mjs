/**
 * @module src/grantPolicy
 * @summary View-author, visitor AI, and imported-file policy evaluators.
 * Implement these three exported functions according to the project's active architectural decisions.
 */

/**
 * @summary Evaluates whether a view author may use the requested class, config, value, vdom, or style.
 * @param {Object} action
 * @param {String} [action.className] Engine or view class name
 * @param {String} [action.config] Config property name
 * @param {*} [action.value] Config or payload value
 * @param {*} [action.vdom] Optional VDOM node/tree payload
 * @param {*} [action.style] Optional style payload
 * @returns {{allowed: Boolean, reason: String}}
 */
export function evaluateAuthorAction(action = {}) {
    void action;
    throw new Error('evaluateAuthorAction is not implemented yet');
}

/**
 * @summary Evaluates whether a visitor's AI operating a running app may perform `action` under `appGrant`.
 * @param {Object|null|undefined} appGrant App-declared grant scope (`null` / omitted means the app granted nothing)
 * @param {Boolean} [appGrant.readOnly] When true, the app offers reading only
 * @param {String[]} [appGrant.verbs] Allowed verbs granted by the app (e.g. `'read'`, `'set'`, `'create'`, `'remove'`)
 * @param {String[]} [appGrant.types] Allowed component/class types exposed by the app
 * @param {String[]} [appGrant.instances] Allowed instance ids exposed by the app (when present, action.instance must match)
 * @param {String[]} [appGrant.configs] Allowed config keys exposed by the app (when present and action.config is given, must match)
 * @param {Object} action
 * @param {String} action.verb Requested operation verb
 * @param {String} [action.type] Target component/class type
 * @param {String} [action.instance] Target instance identifier
 * @param {String} [action.config] Target config name
 * @param {*} [action.value] Optional value payload
 * @returns {{allowed: Boolean, reason: String}}
 */
export function evaluateVisitorAction(appGrant, action = {}) {
    void appGrant;
    void action;
    throw new Error('evaluateVisitorAction is not implemented yet');
}

/**
 * @summary Evaluates an imported view file payload for authority grants and allowed components.
 * @param {Object} payload
 * @param {Object|null} [payload.grants] Optional authority/grants block embedded in the imported file
 * @param {Array<{type: String, value?: *}>} [payload.components] Components declared in the imported file
 * @returns {{allowed: Boolean, grantsAccepted: Boolean, reason: String}}
 */
export function evaluateImportedFile(payload = {}) {
    void payload;
    throw new Error('evaluateImportedFile is not implemented yet');
}
