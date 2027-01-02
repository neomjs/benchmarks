import Model     from '../../../node_modules/neo.mjs/src/data/Model.mjs';
import ResultRow from './ResultRow.mjs';

/**
 * @summary Represents a declared unmeasured model entry from `summary.json`'s `pending` array.
 *
 * Keeps pending models data-driven from `pending.json` declarations rather than hardcoded in UI source.
 *
 * @class Explorer.model.PendingCell
 * @extends Neo.data.Model
 */
class PendingCell extends Model {
    static config = {
        /**
         * @member {String} className='Explorer.model.PendingCell'
         * @protected
         */
        className: 'Explorer.model.PendingCell',
        /**
         * @member {Object[]} fields
         */
        fields: [{
            name: 'family',
            type: 'String'
        }, {
            name: 'harness',
            type: 'String'
        }, {
            name: 'id',
            type: 'String'
        }, {
            name: 'model',
            type: 'String'
        }, {
            name: 'reason',
            type: 'String'
        }, {
            name: 'since',
            type: 'String'
        }]
    }

    /**
     * @summary Normalizes a raw `pending` declaration from `summary.json` into a store record payload.
     * @param {Object} entry Raw pending entry `{harness, model, reason, since}`
     * @param {Number} index Zero-based entry index for deterministic key uniqueness
     * @returns {Object}
     */
    static fromPendingEntry(entry, index) {
        let harness = String(entry.harness || 'unknown'),
            model   = String(entry.model   || 'unknown');

        return {
            family : ResultRow.deriveFamily(model, harness),
            harness,
            id     : `${harness}::${model}::${index}`,
            model,
            reason : String(entry.reason || 'n/a'),
            since  : entry.since ? String(entry.since) : 'n/a'
        }
    }
}

export default Neo.setupClass(PendingCell);
