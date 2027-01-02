import Base                                                     from '../../../node_modules/neo.mjs/src/canvas/Base.mjs';
import {getDatasetContractSummary}                                from '../../../../shared/canvasGrid/dataset.mjs';
import {SCENE_CONTRACT, createSceneState, drawDeterministicScene} from '../../../../shared/canvasGrid/sceneRenderer.mjs';
import {createRendererTelemetry}                                  from '../../../../shared/canvasGrid/telemetry.mjs';

const hasRaf = typeof requestAnimationFrame === 'function';

/**
 * @summary Canvas Worker OffscreenCanvas renderer executing the shared deterministic animated telemetry scene and reporting rendering-thread telemetry.
 * @class CanvasGrid.canvas.Renderer
 * @extends Neo.canvas.Base
 * @singleton
 */
class Renderer extends Base {
    static config = {
        /**
         * @member {String} className='CanvasGrid.canvas.Renderer'
         * @protected
         */
        className: 'CanvasGrid.canvas.Renderer',
        /**
         * @member {Object} remote
         * @protected
         */
        remote: {
            app: [
                'clearGraph',
                'getContract',
                'getTelemetry',
                'initGraph',
                'pause',
                'resetTelemetry',
                'resume',
                'setFrozen',
                'setTheme',
                'updateSize',
                'whenDrawn'
            ],
            main: [
                'getContract',
                'getTelemetry',
                'resetTelemetry',
                'setFrozen'
            ]
        },
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @member {Function[]} drawnWaiters=[]
     * @private
     */
    drawnWaiters = []
    /**
     * @member {Boolean} frozen=false
     */
    frozen = false
    /**
     * @member {Boolean} hasDrawn=false
     */
    hasDrawn = false
    /**
     * @member {Object} sceneState=createSceneState()
     */
    sceneState = createSceneState()
    /**
     * @member {Object} telemetry=createRendererTelemetry('canvas-worker')
     */
    telemetry = createRendererTelemetry('canvas-worker')

    /**
     * @summary Cancels the render loop and resets per-surface state while resolving any pending `whenDrawn` waiters.
     * @param {Object} [data]
     */
    clearGraph(data) {
        let me = this;

        if (!me.matchesGraph(data)) {
            return
        }

        me.hasDrawn   = false;
        me.frozen     = false;
        me.sceneState = createSceneState();
        me.telemetry.setFrozen(false);
        me.telemetry.reset();

        const waiters = me.drawnWaiters;
        me.drawnWaiters = [];
        waiters.forEach(resolve => resolve(false));

        super.clearGraph(data)
    }

    /**
     * @summary Returns the shared dataset and scene contracts executed by this Canvas Worker arm.
     * @returns {Object}
     */
    getContract() {
        return {
            arm     : 'neo-offscreencanvas-worker-100k-grid',
            label   : 'Neo.mjs OffscreenCanvas Worker + 100k Grid',
            thread  : 'canvas-worker',
            versions: {'neo.mjs': Neo.config?.version || null},
            dataset : getDatasetContractSummary(),
            scene   : SCENE_CONTRACT
        }
    }

    /**
     * @summary Returns the Canvas Worker rendering-thread telemetry snapshot.
     * @returns {Object}
     */
    getTelemetry() {
        return this.telemetry.snapshot()
    }

    /**
     * @summary Applies exact contract dimensions and DPR scaling once the OffscreenCanvas is mounted.
     * @param {Number} width
     * @param {Number} height
     */
    onGraphMounted(width, height) {
        this.applyCanvasTransform(1)
    }

    /**
     * @summary Configures the OffscreenCanvas backing store to the exact shared contract dimensions scaled by DPR.
     * @param {Number} [devicePixelRatio=1]
     * @private
     */
    applyCanvasTransform(devicePixelRatio=1) {
        let me        = this,
            {context} = me,
            dpr       = Math.min(2, devicePixelRatio || 1);

        if (context) {
            context.canvas.width  = Math.round(SCENE_CONTRACT.width * dpr);
            context.canvas.height = Math.round(SCENE_CONTRACT.height * dpr);
            context.setTransform(dpr, 0, 0, dpr, 0, 0)
        }
    }

    /**
     * @summary Executes one Canvas Worker animation tick: records rAF cadence, renders the deterministic scene unless frozen, and schedules the next frame.
     * @param {Number} [rafTimestamp]
     */
    render(rafTimestamp) {
        let me = this;

        if (!me.canRender) {
            return
        }

        me.animationId = hasRaf
            ? requestAnimationFrame(me.renderLoop)
            : setTimeout(() => me.renderLoop(performance.now()), 16);

        if (typeof rafTimestamp === 'number') {
            me.telemetry.recordRaf(rafTimestamp)
        }

        if (!me.frozen) {
            const drawStart = performance.now();
            const outcome   = drawDeterministicScene(me.context, me.sceneState, {
                width       : SCENE_CONTRACT.width,
                height      : SCENE_CONTRACT.height,
                advancePhase: true,
                label       : 'Neo Canvas Worker'
            });
            const completedAt = performance.now();

            me.telemetry.recordDraw({
                drawDurationMs: completedAt - drawStart,
                frameIndex    : outcome.frameIndex,
                phase         : outcome.phase,
                phaseAdvanced : outcome.phaseAdvanced,
                completedAt
            });

            if (!me.hasDrawn) {
                me.hasDrawn = true;
                const waiters = me.drawnWaiters;
                me.drawnWaiters = [];
                waiters.forEach(resolve => resolve(true))
            }
        }
    }

    /**
     * @summary Resets Canvas Worker telemetry counters for a clean benchmark window.
     * @returns {Object}
     */
    resetTelemetry() {
        this.telemetry.reset();
        return this.telemetry.snapshot()
    }

    /**
     * @summary Toggles frozen draw state while keeping Canvas Worker `requestAnimationFrame` active (negative-control falsifier).
     * @param {Object} [data]
     * @param {Boolean} [data.frozen=false]
     * @returns {{frozen: Boolean}}
     */
    setFrozen({frozen=false}={}) {
        this.frozen = Boolean(frozen);
        this.telemetry.setFrozen(this.frozen);
        return {frozen: this.frozen}
    }

    /**
     * @summary Keeps the OffscreenCanvas locked to the shared scene contract dimensions while respecting DPR updates.
     * @param {Object} size
     */
    updateSize(size) {
        let me = this;

        me.canvasSize = {
            devicePixelRatio: size?.devicePixelRatio || 1,
            height          : SCENE_CONTRACT.height,
            width           : SCENE_CONTRACT.width
        };

        me.applyCanvasTransform(me.canvasSize.devicePixelRatio)
    }

    /**
     * @summary Resolves `true` once the first deterministic frame has been drawn onto the OffscreenCanvas.
     * @returns {Promise<Boolean>}
     */
    whenDrawn() {
        let me = this;

        if (me.hasDrawn) {
            return Promise.resolve(true)
        }

        return new Promise(resolve => {
            me.drawnWaiters.push(resolve)
        })
    }
}

export default Neo.setupClass(Renderer);
