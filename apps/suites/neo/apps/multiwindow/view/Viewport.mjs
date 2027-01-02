import BaseViewport       from '../../../node_modules/neo.mjs/src/container/Viewport.mjs';
import Button             from '../../../node_modules/neo.mjs/src/button/Base.mjs';
import Label              from '../../../node_modules/neo.mjs/src/component/Label.mjs';
import OrdersGrid         from './OrdersGrid.mjs';
import Toolbar            from '../../../node_modules/neo.mjs/src/toolbar/Base.mjs';
import ViewportController from './ViewportController.mjs';
import {GRID_LAYOUT}      from '../../../../shared/multiWindow/dataset.mjs';

/**
 * @summary Primary Master window hosting benchmark mutation/filter/sort controls and the 50,000-row shared grid.
 * @class MultiWindow.view.Viewport
 * @extends Neo.container.Viewport
 */
class Viewport extends BaseViewport {
    static config = {
        /**
         * @member {String} className='MultiWindow.view.Viewport'
         * @protected
         */
        className: 'MultiWindow.view.Viewport',
        /**
         * @member {String[]} cls=['multiwindow-viewport']
         * @reactive
         */
        cls: ['multiwindow-viewport'],
        /**
         * @member {Neo.controller.Component} controller=ViewportController
         * @reactive
         */
        controller: ViewportController,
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
            cls      : ['multiwindow-toolbar'],
            flex     : 'none',
            height   : GRID_LAYOUT.toolbarHeight,
            reference: 'master-toolbar',
            items    : [{
                module   : Button,
                handler  : 'onOpenDetailWindowClick',
                reference: 'open-detail-window',
                text     : 'Open Detail Window'
            }, {
                module   : Button,
                handler  : 'onEditSingleRowClick',
                reference: 'edit-single-row',
                text     : 'Edit Single Row'
            }, {
                module   : Button,
                handler  : 'onBulkUpdateClick',
                reference: 'bulk-update-1000',
                text     : 'Bulk Update 1,000 Rows'
            }, {
                module   : Button,
                handler  : 'onFilterEmeaClick',
                reference: 'filter-region-emea',
                text     : 'Filter EMEA'
            }, {
                module   : Button,
                handler  : 'onFilterAllClick',
                reference: 'filter-region-all',
                text     : 'Filter ALL'
            }, {
                module   : Button,
                handler  : 'onSortNotionalDescClick',
                reference: 'sort-notional-desc',
                text     : 'Sort Notional DESC'
            }, {
                module   : Button,
                handler  : 'onSortIdAscClick',
                reference: 'sort-id-asc',
                text     : 'Sort ID ASC'
            }, '->', {
                module: Label,
                cls   : ['multiwindow-badge-caption'],
                text  : 'Rows:'
            }, {
                module   : Label,
                cls      : ['multiwindow-badge-value'],
                reference: 'master-row-count',
                text     : '0'
            }, {
                module: Label,
                cls   : ['multiwindow-badge-caption'],
                text  : 'Rev:'
            }, {
                module   : Label,
                cls      : ['multiwindow-badge-value'],
                reference: 'master-revision',
                text     : 'initial'
            }]
        }, {
            module   : OrdersGrid,
            reference: 'master-grid'
        }]
    }

    /**
     * @summary Projects each referenced control's `reference` key onto its DOM `data-testid` attribute before mount.
     */
    onConstructed() {
        super.onConstructed();

        const testIds = [
            'master-toolbar',
            'open-detail-window',
            'edit-single-row',
            'bulk-update-1000',
            'filter-region-emea',
            'filter-region-all',
            'sort-notional-desc',
            'sort-id-asc',
            'master-row-count',
            'master-revision',
            'master-grid'
        ];

        for (const id of testIds) {
            const cmp = this.getItem(id);

            if (cmp) {
                cmp.vdom.data = {...cmp.vdom.data, testid: id}
            }
        }
    }
}

export default Neo.setupClass(Viewport);
