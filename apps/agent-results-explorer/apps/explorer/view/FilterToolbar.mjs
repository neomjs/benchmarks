import {isDescriptor, mergeFrom} from '../../../node_modules/neo.mjs/src/core/ConfigSymbols.mjs';
import Button                    from '../../../node_modules/neo.mjs/src/button/Base.mjs';
import SelectField               from '../../../node_modules/neo.mjs/src/form/field/Select.mjs';
import StatusBadge               from '../../../node_modules/neo.mjs/src/component/StatusBadge.mjs';
import ThemeSwitcher             from '../../../node_modules/neo.mjs/src/button/ThemeSwitcher.mjs';
import Toolbar                   from '../../../node_modules/neo.mjs/src/toolbar/Base.mjs';

/**
 * @summary Filter toolbar for narrowing benchmark results by task, model family, and harness.
 *
 * Exposes native `Neo.form.field.Select` controls backed by dynamically populated option lists from
 * `summary.json`, a filter-reset action, a dataset status badge, and a Neo theme switcher.
 *
 * @class Explorer.view.FilterToolbar
 * @extends Neo.toolbar.Base
 */
class FilterToolbar extends Toolbar {
    static config = {
        /**
         * @member {String} className='Explorer.view.FilterToolbar'
         * @protected
         */
        className: 'Explorer.view.FilterToolbar',
        /**
         * @member {String[]} cls=['explorer-filter-toolbar']
         */
        cls: ['explorer-filter-toolbar'],
        /**
         * Optional override config merged into the model-family select field.
         * @member {Object|null} familyFilterConfig_=null
         * @reactive
         */
        familyFilterConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * Optional override config merged into the harness select field.
         * @member {Object|null} harnessFilterConfig_=null
         * @reactive
         */
        harnessFilterConfig_: {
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
                'task-filter': {
                    module         : SelectField,
                    [mergeFrom]    : 'taskFilterConfig',
                    cls            : ['explorer-filter-field'],
                    customizable   : false,
                    flex           : 'none',
                    labelPosition  : 'left',
                    labelText      : 'Task',
                    labelWidth     : 44,
                    listeners      : {change: 'onTaskFilterChange'},
                    placeholderText: 'All tasks',
                    weight         : 10
                },
                'family-filter': {
                    module         : SelectField,
                    [mergeFrom]    : 'familyFilterConfig',
                    cls            : ['explorer-filter-field'],
                    customizable   : false,
                    flex           : 'none',
                    labelPosition  : 'left',
                    labelText      : 'Family',
                    labelWidth     : 56,
                    listeners      : {change: 'onFamilyFilterChange'},
                    placeholderText: 'All families',
                    weight         : 20
                },
                'harness-filter': {
                    module         : SelectField,
                    [mergeFrom]    : 'harnessFilterConfig',
                    cls            : ['explorer-filter-field'],
                    customizable   : false,
                    flex           : 'none',
                    labelPosition  : 'left',
                    labelText      : 'Harness',
                    labelWidth     : 66,
                    listeners      : {change: 'onHarnessFilterChange'},
                    placeholderText: 'All harnesses',
                    weight         : 30
                },
                'reset-filters-button': {
                    module : Button,
                    bind   : {disabled: data => !data.hasActiveFilters},
                    cls    : ['explorer-reset-button'],
                    flex   : 'none',
                    handler: 'onResetFilters',
                    text   : 'Reset Filters',
                    weight : 40
                },
                'toolbar-spacer': {
                    ntype : 'component',
                    cls   : ['explorer-toolbar-spacer'],
                    flex  : 1,
                    weight: 50
                },
                'dataset-status-badge': {
                    module : StatusBadge,
                    bind   : {
                        state: 'statusBadgeState',
                        text : 'statusBadgeText'
                    },
                    cls    : ['explorer-status-badge'],
                    flex   : 'none',
                    iconCls: false,
                    weight : 60
                },
                'theme-switcher': {
                    module: ThemeSwitcher,
                    flex  : 'none',
                    weight: 70
                }
            }
        },
        /**
         * Optional override config merged into the task select field.
         * @member {Object|null} taskFilterConfig_=null
         * @reactive
         */
        taskFilterConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        }
    }
}

export default Neo.setupClass(FilterToolbar);
