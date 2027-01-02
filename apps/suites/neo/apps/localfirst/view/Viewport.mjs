import BaseViewport  from '../../../node_modules/neo.mjs/src/container/Viewport.mjs';
import {GRID_LAYOUT} from '../../../../shared/localFirst/dataset.mjs';
import GridContainer from './GridContainer.mjs';

/**
 * @summary Root viewport displaying the locked 48px local-first status bar and virtualized 50,000-row grid.
 * @class LocalFirst.view.Viewport
 * @extends Neo.container.Viewport
 */
class Viewport extends BaseViewport {
    static config = {
        /**
         * @member {String} className='LocalFirst.view.Viewport'
         * @protected
         */
        className: 'LocalFirst.view.Viewport',
        /**
         * @member {String[]} cls=['localfirst-viewport']
         * @reactive
         */
        cls: ['localfirst-viewport'],
        /**
         * @member {Object} layout={ntype:'vbox',align:'stretch'}
         * @reactive
         */
        layout: {ntype: 'vbox', align: 'stretch'},
        /**
         * @member {Object[]} items
         */
        items: [{
            ntype    : 'component',
            cls      : ['localfirst-header'],
            flex     : 'none',
            height   : GRID_LAYOUT.toolbarHeight,
            reference: 'status-bar',
            vdom     : {
                tag: 'header',
                cn : [
                    {tag: 'strong', cls: ['localfirst-title'], text: 'Local-First IndexedDB Benchmark (Neo.mjs Data Worker)'},
                    {tag: 'span',   cls: ['localfirst-meta'],  text: 'Hydrating...'}
                ]
            }
        }, {
            module   : GridContainer,
            flex     : 1,
            reference: 'grid'
        }]
    }

    /**
     * @summary Initializes the root data attributes on the viewport VDOM before first mount.
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);

        Object.assign(this.vdom, {
            'data-edit-count'     : '0',
            'data-hydrated'       : 'false',
            'data-last-edit-id'   : '',
            'data-last-edit-note' : '',
            'data-local-first-app': 'neo',
            'data-row-count'      : '0',
            'data-storage-state'  : 'loading'
        });
    }

    /**
     * @summary Updates root DOM data attributes and the status header atomically in a single VDOM commit.
     * @param {Object} state
     * @param {Number} state.editCount
     * @param {Boolean} state.hydrated
     * @param {Number|null} [state.lastEditId]
     * @param {String} [state.lastEditNote='']
     * @param {Number} state.rowCount
     * @param {String} state.storageState
     * @returns {Promise<void>}
     */
    async setHydrationState({editCount, hydrated, lastEditId = null, lastEditNote = '', rowCount, storageState}) {
        let me        = this,
            statusBar = me.getReference('status-bar');

        Object.assign(me.vdom, {
            'data-edit-count'     : String(editCount ?? 0),
            'data-hydrated'       : String(Boolean(hydrated)),
            'data-last-edit-id'   : lastEditId ? String(lastEditId) : '',
            'data-last-edit-note' : lastEditNote || '',
            'data-local-first-app': 'neo',
            'data-row-count'      : String(rowCount ?? 0),
            'data-storage-state'  : storageState || 'loading'
        });

        const updates = [me.promiseUpdate()];

        if (statusBar?.vdom?.cn?.[1]) {
            const suffix = lastEditNote ? ` | Last: ${lastEditNote}` : '';
            statusBar.vdom.cn[1].text = `State: ${storageState} | Rows: ${rowCount} | Edits: ${editCount}${suffix}`;
            updates.push(statusBar.promiseUpdate());
        }

        await Promise.all(updates);
    }
}

export default Neo.setupClass(Viewport);
