import BenchmarkBridge from './BenchmarkBridge.mjs';
import Viewport        from './view/Viewport.mjs';

/**
 * @summary Boots the Local-First IndexedDB Neo.mjs comparator app and kicks off automatic cold hydration.
 */
export const onStart = () => {
    const app = Neo.app({
        mainView: Viewport,
        name    : 'LocalFirst'
    });

    BenchmarkBridge.bootAndHydrate(app).catch(error => {
        console.error('LocalFirst boot hydration failed:', error);
    });
};
