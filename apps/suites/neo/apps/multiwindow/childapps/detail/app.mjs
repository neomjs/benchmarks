import DetailViewport from './view/DetailViewport.mjs';

/**
 * @summary Boots Window 2 (Detail/Summary) inside the same SharedWorker as Window 1 (`MultiWindow`).
 * @returns {Neo.controller.Application}
 */
export const onStart = () => Neo.app({
    mainView: DetailViewport,
    name    : 'MultiWindowDetail'
});
