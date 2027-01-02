import StreamController from './StreamController.mjs';
import Viewport         from './view/Viewport.mjs';

export const onStart = () => {
    // Ensure StreamController singleton is initialized and registers its remote main-thread proxy
    void StreamController;

    return Neo.app({
        mainView: Viewport,
        name    : 'LiveStream'
    });
};
