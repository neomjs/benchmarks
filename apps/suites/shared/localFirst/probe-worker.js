/**
 * @summary Shared untimed negative-control worker script supporting both DedicatedWorker and SharedWorker globals.
 * @param {MessagePort|DedicatedWorkerGlobalScope} target
 * @param {Object} data
 */
async function handleProbeMessage(target, data) {
    if (!data || data.type !== 'probeOffline') {
        return;
    }

    try {
        const response = await fetch(data.url, {cache: 'no-store'});

        target.postMessage({
            global: data.global,
            ok    : true,
            status: response.status
        });
    } catch (error) {
        target.postMessage({
            error : error?.message || String(error),
            global: data.global,
            ok    : false
        });
    }
}

if ('onconnect' in self) {
    self.onconnect = event => {
        const port = event.ports[0];

        port.onmessage = msgEvent => handleProbeMessage(port, msgEvent.data);
        port.start();
    };
} else {
    self.onmessage = msgEvent => handleProbeMessage(self, msgEvent.data);
}
