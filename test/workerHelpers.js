// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

// The synthesis worker's test helpers (test/testWorker*.js) - the fake worker globals, and starting the worker with them.
// The worker is worker.js's module instance, so each way that it's loaded is a test file, a process, of its own.

import {strict as assert} from 'node:assert';


// The worker globals - WorkerGlobalScope, self (its posted messages and transfer lists), Worker (the render worker -
// its posted messages, and an optional hook on each), and MessageChannel (the worker's yield - delivered on the next
// turn of the event loop). Worker and MessageChannel are used only on the worker module's import.
export class FakeWorkerGlobalScope {
    constructor() {
        this.posted = [];
    }

    postMessage(message, transfer) {
        this.posted.push({message, transfer});
    }
}

const renderWorkers = [];
class FakeWorker {
    constructor(url, options) {
        this.url = url;
        this.options = options;
        this.posted = [];
        this.onPost = null;
        renderWorkers.push(this);
    }

    postMessage(message, transfer) {
        this.posted.push({message, transfer});
        if (this.onPost !== null) {
            this.onPost(message);
        }
    }
}

class FakeMessageChannel {
    constructor() {
        this.port1 = {'onmessage': null};
        this.port2 = {'postMessage': (data) => setTimeout(() => this.port1.onmessage({data}), 0)};
    }
}


// Start the worker - import worker.js with the worker globals; returns {self, renderWorker, send}. A process has one
// worker, the module's one instance, so a test file starts it once.
const {MessageChannel} = globalThis;
function restoreGlobals() {
    globalThis.MessageChannel = MessageChannel;
    delete globalThis.Worker;
}
export async function startWorker() {
    const workerSelf = new FakeWorkerGlobalScope();
    globalThis.WorkerGlobalScope = FakeWorkerGlobalScope;
    globalThis.self = workerSelf;
    globalThis.Worker = FakeWorker;
    globalThis.MessageChannel = FakeMessageChannel;
    try {
        await import('../lib/worker.js');
    } finally {
        restoreGlobals();
    }
    const {onmessage} = workerSelf;
    return {'self': workerSelf, 'renderWorker': renderWorkers.at(-1), 'send': (data) => onmessage({data})};
}


// Wait for a condition (failing after a while, so a failed test doesn't hang)
export async function waitFor(condition) {
    const start = Date.now();
    while (!condition()) {
        assert.ok(Date.now() - start < 10000, 'waitFor timed out');
        await new Promise((resolve) => {
            setTimeout(resolve, 1);
        });
    }
}


// A posted list's messages, and its trace events
export const messages = (posted) => posted.map(({message}) => message);
export const traces = (posted) => messages(posted).filter((message) => message.type === 'trace').map((message) => message.event);
export const untraced = (posted) => messages(posted).filter((message) => message.type !== 'trace');
