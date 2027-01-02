import BaseViewport     from '../../../node_modules/neo.mjs/src/container/Viewport.mjs';
import Button           from '../../../node_modules/neo.mjs/src/button/Base.mjs';
import Container        from '../../../node_modules/neo.mjs/src/container/Base.mjs';
import Label            from '../../../node_modules/neo.mjs/src/component/Label.mjs';
import TextField        from '../../../node_modules/neo.mjs/src/form/field/Text.mjs';
import GridContainer    from './GridContainer.mjs';
import SceneCanvas      from './SceneCanvas.mjs';
import {SCENE_CONTRACT} from '../../../../shared/canvasGrid/sceneRenderer.mjs';

/**
 * @summary Split-pane viewport pairing the Canvas Worker OffscreenCanvas scene beside the 100,000-row virtualized GridContainer.
 * @class CanvasGrid.view.Viewport
 * @extends Neo.container.Viewport
 */
class Viewport extends BaseViewport {
    static config = {
        /**
         * @member {String} className='CanvasGrid.view.Viewport'
         * @protected
         */
        className: 'CanvasGrid.view.Viewport',
        /**
         * @member {String[]} cls=['cg-neo-viewport']
         * @reactive
         */
        cls: ['cg-neo-viewport'],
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
            cls   : ['cg-neo-toolbar'],
            flex  : 'none',
            height: 48,
            layout: {ntype: 'hbox', align: 'center'},
            tag   : 'header',
            items : [{
                module: Label,
                cls   : ['cg-neo-title'],
                flex  : 'none',
                text  : 'Neo.mjs OffscreenCanvas Worker + 100k Grid'
            }, {
                module    : TextField,
                cls       : ['cg-neo-filter-field'],
                clearable : false,
                editable  : true,
                flex      : 'none',
                labelText : 'Firstname',
                labelWidth: 80,
                listeners : {change: 'up.onFilterFieldChange'},
                name      : 'firstname',
                reference : 'firstname-filter',
                width     : 260
            }, {
                module : Button,
                flex   : 'none',
                handler: 'up.onClearFilterClick',
                text   : 'Clear'
            }, {
                module   : Label,
                cls      : ['cg-neo-row-count'],
                flex     : 'none',
                reference: 'row-count-label',
                text     : 'Rows: 100,000'
            }]
        }, {
            module: Container,
            cls   : ['cg-neo-split'],
            flex  : 1,
            layout: {ntype: 'hbox', align: 'start'},
            tag   : 'main',
            items : [{
                module: Container,
                cls   : ['cg-neo-canvas-pane'],
                flex  : 'none',
                height: 656,
                layout: {ntype: 'vbox', align: 'center'},
                width : 584,
                items : [{
                    module   : SceneCanvas,
                    flex     : 'none',
                    height   : SCENE_CONTRACT.height,
                    reference: 'scene-canvas',
                    width    : SCENE_CONTRACT.width
                }, {
                    module: Label,
                    cls   : ['cg-neo-canvas-caption'],
                    flex  : 'none',
                    text  : `OffscreenCanvas Worker (rAF) · ${SCENE_CONTRACT.width}×${SCENE_CONTRACT.height} · ${SCENE_CONTRACT.particleCount} particles · ${SCENE_CONTRACT.waveSeries} waves`
                }]
            }, {
                module   : GridContainer,
                flex     : 1,
                height   : 656,
                reference: 'grid'
            }]
        }]
    }

    /**
     * @summary Wires store filter/load listeners so the row counter reflects live filtered counts.
     */
    onConstructed() {
        super.onConstructed();

        let me      = this,
            grid    = me.getReference('grid'),
            {store} = grid;

        store.on({
            filter: me.updateRowCountLabel,
            load  : me.updateRowCountLabel,
            scope : me
        });

        me.updateRowCountLabel()
    }

    /**
     * @summary Clears the firstname filter field and restores all 100,000 rows.
     */
    onClearFilterClick() {
        let field = this.getReference('firstname-filter');
        if (field) {
            field.value = ''
        }
        this.applyFirstnameFilter('')
    }

    /**
     * @summary Applies deterministic firstname substring filtering to the 100k store.
     * @param {Object} data
     */
    onFilterFieldChange(data) {
        this.applyFirstnameFilter(data.value || '')
    }

    /**
     * @summary Updates the store's `firstname` filter and refreshes the row counter.
     * @param {String} value
     */
    applyFirstnameFilter(value) {
        let grid = this.getReference('grid');
        if (!grid?.store) return;

        grid.store.getFilter('firstname').value = value || null;
        this.updateRowCountLabel()
    }

    /**
     * @summary Synchronizes the toolbar row count readout with `store.getCount()`.
     */
    updateRowCountLabel() {
        let grid  = this.getReference('grid'),
            label = this.getReference('row-count-label');

        if (grid?.store && label) {
            label.text = `Rows: ${grid.store.getCount().toLocaleString('en-US')}`
        }
    }
}

export default Neo.setupClass(Viewport);
