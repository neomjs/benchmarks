import Viewport from './view/Viewport.mjs';

/**
 * @summary Boots the primary Master window application inside the shared App Worker.
 * @returns {Neo.controller.Application}
 */
export const onStart = () => Neo.app({
    mainView: Viewport,
    name    : 'MultiWindow'
});
