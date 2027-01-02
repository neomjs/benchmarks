import SharedCanvas     from '../../../node_modules/neo.mjs/src/app/SharedCanvas.mjs';
import {SCENE_CONTRACT} from '../../../../shared/canvasGrid/sceneRenderer.mjs';

/**
 * @summary App Worker host for the Canvas Worker OffscreenCanvas surface, marking `data-drawn="true"` after the first rendered frame.
 * @class CanvasGrid.view.SceneCanvas
 * @extends Neo.app.SharedCanvas
 */
class SceneCanvas extends SharedCanvas {
    static config = {
        /**
         * @member {String} className='CanvasGrid.view.SceneCanvas'
         * @protected
         */
        className: 'CanvasGrid.view.SceneCanvas',
        /**
         * @member {String[]} cls=['cg-neo-canvas-surface']
         * @reactive
         */
        cls: ['cg-neo-canvas-surface'],
        /**
         * @member {String} rendererClassName='CanvasGrid.canvas.Renderer'
         */
        rendererClassName: 'CanvasGrid.canvas.Renderer',
        /**
         * @member {String} rendererImportPath='apps/canvasGrid/canvas/Renderer.mjs'
         */
        rendererImportPath: 'apps/canvasGrid/canvas/Renderer.mjs',
        /**
         * @member {Object} _vdom
         */
        _vdom: {
            tag                    : 'canvas',
            'data-benchmark-canvas': 'true',
            height                 : SCENE_CONTRACT.height,
            width                  : SCENE_CONTRACT.width
        }
    }

    /**
     * @summary Reflects the Canvas Worker's first completed draw onto `data-drawn="true"`.
     * @param {Boolean} value
     * @param {Boolean} oldValue
     * @protected
     */
    async afterSetIsCanvasReady(value, oldValue) {
        super.afterSetIsCanvasReady(value, oldValue);

        if (value) {
            let me    = this,
                drawn = await me.renderer.whenDrawn({canvasId: me.getCanvasId(), windowId: me.windowId});

            if (!me.isDestroyed && me.isCanvasReady) {
                me.drawn = drawn
            }
        }
    }
}

export default Neo.setupClass(SceneCanvas);
