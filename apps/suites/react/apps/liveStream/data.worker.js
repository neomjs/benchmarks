import {generateDataset} from '../../../shared/liveStream/streamGenerator.mjs';

self.onmessage = (event) => {
    const {amountRows, amountColumns} = event.data,
          startedAt                   = performance.now(),
          records                     = generateDataset(amountRows, amountColumns);

    self.postMessage({
        records,
        durationMs: Math.round(performance.now() - startedAt)
    });
};
