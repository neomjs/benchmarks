import {isDescriptor, mergeFrom} from '../../../node_modules/neo.mjs/src/core/ConfigSymbols.mjs';
import BaseViewport              from '../../../node_modules/neo.mjs/src/container/Viewport.mjs';
import Component                 from '../../../node_modules/neo.mjs/src/component/Base.mjs';
import Container                 from '../../../node_modules/neo.mjs/src/container/Base.mjs';
import DetailPanel               from './DetailPanel.mjs';
import EmptyState                from '../../../node_modules/neo.mjs/src/component/EmptyState.mjs';
import FilterToolbar             from './FilterToolbar.mjs';
import Label                     from '../../../node_modules/neo.mjs/src/component/Label.mjs';
import PendingGrid               from './PendingGrid.mjs';
import ResultsGrid               from './ResultsGrid.mjs';
import Toolbar                   from '../../../node_modules/neo.mjs/src/toolbar/Base.mjs';
import ViewportController        from './ViewportController.mjs';
import ViewportStateProvider     from './ViewportStateProvider.mjs';

/**
 * @summary Root viewport for the static Agent Benchmark Results Explorer reading `summary.json`.
 *
 * Composes a header bar, store-backed filter toolbar, primary `Neo.grid.Container`, contextual
 * `Neo.component.EmptyState` surfaces, per-run provenance detail panel, and declared-pending grid
 * using declarative keyed `items` and `[mergeFrom]` child customization hooks.
 *
 * @class Explorer.view.Viewport
 * @extends Neo.container.Viewport
 */
class Viewport extends BaseViewport {
    static config = {
        /**
         * @member {String} className='Explorer.view.Viewport'
         * @protected
         */
        className: 'Explorer.view.Viewport',
        /**
         * @member {String[]} cls=['explorer-viewport']
         */
        cls: ['explorer-viewport'],
        /**
         * @member {Neo.controller.Component} controller=ViewportController
         */
        controller: ViewportController,
        /**
         * Optional override config merged into the per-run provenance detail panel.
         * @member {Object|null} detailPanelConfig_=null
         * @reactive
         */
        detailPanelConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * Optional override config merged into the filter toolbar.
         * @member {Object|null} filterToolbarConfig_=null
         * @reactive
         */
        filterToolbarConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * @member {Object} items
         */
        items: {
            [isDescriptor]: true,
            clone         : 'deep',
            merge         : 'deep',
            value         : {
                'explorer-header': {
                    module: Container,
                    cls   : ['explorer-header'],
                    flex  : 'none',
                    layout: {ntype: 'hbox', align: 'center'},
                    tag   : 'header',
                    weight: 10,
                    items : [{
                        module: Component,
                        cls   : ['explorer-header-title'],
                        flex  : 'none',
                        tag   : 'h1',
                        text  : 'Agent Benchmark Results Explorer'
                    }, {
                        module: Component,
                        cls   : ['explorer-header-spacer'],
                        flex  : 1
                    }, {
                        module   : Component,
                        bind     : {text: 'headerMetaText'},
                        cls      : ['explorer-header-meta'],
                        flex     : 'none',
                        reference: 'header-meta'
                    }]
                },
                'filter-toolbar': {
                    module     : FilterToolbar,
                    [mergeFrom]: 'filterToolbarConfig',
                    flex       : 'none',
                    weight     : 20
                },
                'main-stage': {
                    module: Container,
                    cls   : ['explorer-main-stage'],
                    flex  : 1,
                    tag   : 'main',
                    weight: 30,
                    items : {
                        'dataset-empty-state': {
                            module      : EmptyState,
                            bind        : {
                                description: 'emptyDescription',
                                hidden     : data => !data.showDatasetEmpty,
                                text       : 'emptyTitle'
                            },
                            cls         : ['explorer-empty-state'],
                            contentAlign: 'center',
                            flex        : 1,
                            weight      : 10
                        },
                        'filter-empty-state': {
                            module       : EmptyState,
                            actionHandler: 'onResetFilters',
                            actionText   : 'Reset Filters',
                            bind         : {hidden: data => !data.showFilterEmpty},
                            cls          : ['explorer-empty-state'],
                            contentAlign : 'center',
                            description  : 'No measured benchmark cells match the active Task, Model Family, and Harness filters.',
                            flex         : 1,
                            text         : 'No matching benchmark cells',
                            weight       : 20
                        },
                        'results-grid': {
                            module     : ResultsGrid,
                            [mergeFrom]: 'resultsGridConfig',
                            bind       : {hidden: data => !data.showResultsGrid},
                            flex       : 1,
                            weight     : 30
                        },
                        'detail-panel': {
                            module     : DetailPanel,
                            [mergeFrom]: 'detailPanelConfig',
                            bind       : {hidden: data => !data.detailOpen},
                            flex       : 'none',
                            weight     : 40
                        },
                        'pending-section': {
                            module: Container,
                            bind  : {hidden: data => !data.showPendingPanel},
                            cls   : ['explorer-pending-section'],
                            flex  : 'none',
                            weight: 50,
                            items : [{
                                module   : Toolbar,
                                cls      : ['explorer-pending-header'],
                                flex     : 'none',
                                reference: 'pending-header-toolbar',
                                items    : [{
                                    module   : Label,
                                    bind     : {text: 'pendingHeaderText'},
                                    cls      : ['explorer-pending-title'],
                                    reference: 'pending-header-title'
                                }]
                            }, {
                                module     : PendingGrid,
                                [mergeFrom]: 'pendingGridConfig',
                                flex       : 1,
                                reference  : 'pending-grid'
                            }]
                        }
                    }
                }
            }
        },
        /**
         * Optional override config merged into the declared-pending `Neo.grid.Container`.
         * @member {Object|null} pendingGridConfig_=null
         * @reactive
         */
        pendingGridConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * Optional override config merged into the primary results `Neo.grid.Container`.
         * @member {Object|null} resultsGridConfig_=null
         * @reactive
         */
        resultsGridConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * @member {Neo.state.Provider} stateProvider=ViewportStateProvider
         */
        stateProvider: ViewportStateProvider
    }
}

export default Neo.setupClass(Viewport);
