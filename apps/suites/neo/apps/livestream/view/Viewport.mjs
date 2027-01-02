import BaseViewport     from '../../../node_modules/neo.mjs/src/container/Viewport.mjs';
import Button           from '../../../node_modules/neo.mjs/src/button/Base.mjs';
import Component        from '../../../node_modules/neo.mjs/src/component/Base.mjs';
import Container        from '../../../node_modules/neo.mjs/src/container/Base.mjs';
import GridContainer    from './GridContainer.mjs';
import Label            from '../../../node_modules/neo.mjs/src/component/Label.mjs';
import StreamController from '../StreamController.mjs';
import TextField        from '../../../node_modules/neo.mjs/src/form/field/Text.mjs';
import {GRID_LAYOUT}    from '../../../../shared/liveStream/streamGenerator.mjs';

/**
 * @class LiveStream.view.Viewport
 * @extends Neo.container.Viewport
 * @summary Root viewport hosting the Live Stream status/control toolbar and the 50,000 × 50 GridContainer.
 */
class Viewport extends BaseViewport {
    static config = {
        /**
         * @member {String} className='LiveStream.view.Viewport'
         * @protected
         */
        className: 'LiveStream.view.Viewport',
        /**
         * @member {String[]} cls=['livestream-viewport']
         * @reactive
         */
        cls: ['livestream-viewport'],
        /**
         * @member {Object} layout={ntype:'vbox',align:'stretch'}
         * @reactive
         */
        layout: {ntype: 'vbox', align: 'stretch'},
        /**
         * @member {Object[]} items
         */
        items: [{
            module: Container,
            cls   : ['livestream-toolbar'],
            flex  : 'none',
            height: GRID_LAYOUT.toolbarHeight,
            layout: {ntype: 'hbox', align: 'center'},
            items : [{
                module: Label,
                cls   : ['livestream-title'],
                text  : 'Live Stream Ticker · Neo.mjs'
            }, {
                module   : Label,
                cls      : ['livestream-badge'],
                reference: 'dataset-badge',
                text     : '50,000 × 50 · App Worker'
            }, {
                module   : Button,
                cls      : ['livestream-btn'],
                handler  : 'up.onToggleStreamClick',
                reference: 'stream-toggle-btn',
                text     : 'Start 60 Hz Stream'
            }, {
                module         : TextField,
                clearable      : true,
                cls            : ['livestream-filter'],
                editable       : true,
                hideError      : true,
                labelPosition  : 'left',
                labelText      : 'Firstname',
                labelWidth     : 78,
                listeners      : {change: 'up.onFirstnameFilterChange'},
                placeholderText: 'e.g. Amanda',
                reference      : 'firstname-filter-field',
                width          : 228
            }, {
                module: Component,
                flex  : 1
            }, {
                module   : Label,
                cls      : ['livestream-status'],
                reference: 'stream-status-label',
                text     : 'Rows: 50,000'
            }]
        }, {
            module   : GridContainer,
            cls      : ['livestream-grid'],
            flex     : 1,
            reference: 'grid'
        }]
    }

    /**
     * @summary Wires viewport references to `StreamController` and subscribes to Store count updates.
     */
    onConstructed() {
        super.onConstructed();

        const me   = this,
              grid = me.getItem('grid');

        if (grid) {
            StreamController.registerGrid(grid, me);

            const {store} = grid;
            if (store) {
                const badge = me.getItem('dataset-badge');
                if (badge) {
                    badge.text = `${store.amountRows.toLocaleString()} × ${store.amountColumns} · App Worker`;
                }

                const syncCount = () => {
                    if (!StreamController.isStreaming) {
                        const status = me.getItem('stream-status-label');
                        if (status) {
                            status.text = `Rows: ${store.count.toLocaleString()}`;
                        }
                    }
                };

                store.on({
                    filter: syncCount,
                    load  : syncCount
                });
                syncCount();
            }
        }
    }

    /**
     * @summary Toggles the 60 Hz App Worker live stream from the toolbar button.
     */
    onToggleStreamClick() {
        if (StreamController.isStreaming) {
            StreamController.stopStream();
        } else {
            StreamController.startStream();
            this.updateStreamStatus('Streaming 60 Hz...', true);
        }
    }

    /**
     * @summary Applies the toolbar Firstname filter directly to the Store.
     * @param {Object} data
     */
    onFirstnameFilterChange(data) {
        const grid  = this.getItem('grid'),
              store = grid?.store;

        if (store) {
            const filter = store.getFilter('firstname');
            if (filter) {
                filter.value = data.value || null;
            }
        }
    }

    /**
     * @summary Synchronizes the toolbar filter input when `StreamController.setFilter()` is called remotely.
     * @param {String} value
     */
    syncFilterField(value) {
        const field = this.getItem('firstname-filter-field');
        if (field && field.value !== (value || null)) {
            field.setSilent({value: value || null});
            field.update();
        }
    }

    /**
     * @summary Updates the toolbar status label and Start/Stop button state.
     * @param {String} text
     * @param {Boolean} active
     */
    updateStreamStatus(text, active) {
        const label = this.getItem('stream-status-label'),
              btn   = this.getItem('stream-toggle-btn');

        if (label) {
            label.text = text;
        }
        if (btn) {
            btn.text = active ? 'Stop 60 Hz Stream' : 'Start 60 Hz Stream';
            btn.toggleCls('livestream-btn-active', active);
        }
    }
}

export default Neo.setupClass(Viewport);
