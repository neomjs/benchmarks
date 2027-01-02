import Viewport from './view/Viewport.mjs';

/**
 * @summary Application entry point for the Neo.mjs OffscreenCanvas Worker + 100k Grid benchmark comparator.
 */
export const onStart = () => Neo.app({
    mainView: Viewport,
    name    : 'CanvasGrid'
});
