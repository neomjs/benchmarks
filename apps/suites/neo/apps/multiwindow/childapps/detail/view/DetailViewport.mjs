import BaseViewport             from '../../../../../node_modules/neo.mjs/src/container/Viewport.mjs';
import DetailViewportController from './DetailViewportController.mjs';
import Label                    from '../../../../../node_modules/neo.mjs/src/component/Label.mjs';
import OrdersGrid               from '../../../view/OrdersGrid.mjs';
import Toolbar                  from '../../../../../node_modules/neo.mjs/src/toolbar/Base.mjs';
import {GRID_LAYOUT}            from '../../../../../../shared/multiWindow/dataset.mjs';

/**
 * @summary Window 2 live synchronized Detail/Summary viewport backed directly by the SharedWorker store.
 * @class MultiWindowDetail.view.DetailViewport
 * @extends Neo.container.Viewport
 */
class DetailViewport extends BaseViewport {
    static config = {
        /**
         * @member {String} className='MultiWindowDetail.view.DetailViewport'
         * @protected
         */
        className: 'MultiWindowDetail.view.DetailViewport',
        /**
         * @member {String[]} cls=['multiwindow-detail-viewport']
         * @reactive
         */
        cls: ['multiwindow-detail-viewport'],
        /**
         * @member {Neo.controller.Component} controller=DetailViewportController
         * @reactive
         */
        controller: DetailViewportController,
        /**
         * @member {Object} layout={ntype:'vbox',align:'stretch'}
         * @reactive
         */
        layout: {ntype: 'vbox', align: 'stretch'},
        /**
         * @member {Object[]} items
         */
        items: [{
            module   : Toolbar,
            cls      : ['multiwindow-summary-bar'],
            flex     : 'none',
            height   : GRID_LAYOUT.toolbarHeight,
            reference: 'detail-summary',
            items    : [{
                module: Label,
                cls   : ['multiwindow-badge-caption'],
                text  : 'Detail Window (SharedWorker) · Rows:'
            }, {
                module   : Label,
                cls      : ['multiwindow-badge-value'],
                reference: 'detail-row-count',
                text     : '0'
            }, {
                module: Label,
                cls   : ['multiwindow-badge-caption'],
                text  : 'Revised:'
            }, {
                module   : Label,
                cls      : ['multiwindow-badge-value'],
                reference: 'detail-revised-count',
                text     : '0'
            }, {
                module: Label,
                cls   : ['multiwindow-badge-caption'],
                text  : 'Total Notional:'
            }, {
                module   : Label,
                cls      : ['multiwindow-badge-value'],
                reference: 'detail-total-notional',
                text     : '0'
            }, {
                module: Label,
                cls   : ['multiwindow-badge-caption'],
                text  : 'Filter:'
            }, {
                module   : Label,
                cls      : ['multiwindow-badge-value'],
                reference: 'detail-filter-state',
                text     : 'ALL'
            }, {
                module: Label,
                cls   : ['multiwindow-badge-caption'],
                text  : 'Sort:'
            }, {
                module   : Label,
                cls      : ['multiwindow-badge-value'],
                reference: 'detail-sort-state',
                text     : 'id:ASC'
            }, {
                module: Label,
                cls   : ['multiwindow-badge-caption'],
                text  : 'Rev:'
            }, {
                module   : Label,
                cls      : ['multiwindow-badge-value'],
                reference: 'detail-revision',
                text     : 'initial'
            }]
        }, {
            module   : OrdersGrid,
            reference: 'detail-grid'
        }]
    }

    /**
     * @summary Projects each referenced summary node's `reference` key onto its DOM `data-testid` attribute before mount.
     */
    onConstructed() {
        super.onConstructed();

        const testIds = [
            'detail-summary',
            'detail-row-count',
            'detail-revised-count',
            'detail-total-notional',
            'detail-filter-state',
            'detail-sort-state',
            'detail-revision',
            'detail-grid'
        ];

        for (const id of testIds) {
            const cmp = this.getItem(id);

            if (cmp) {
                cmp.vdom.data = {...cmp.vdom.data, testid: id}
            }
        }
    }
}

export default Neo.setupClass(DetailViewport);
