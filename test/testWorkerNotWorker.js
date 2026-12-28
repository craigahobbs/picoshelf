// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

// worker.js imported where the worker globals are defined, but not in a worker

import {FakeWorkerGlobalScope} from './workerHelpers.js';
import {strict as assert} from 'node:assert';
import test from 'node:test';


test('worker, not a worker', async () => {
    // There's no message loop
    globalThis.WorkerGlobalScope = FakeWorkerGlobalScope;
    globalThis.self = {};
    await import('../lib/worker.js');
    assert.equal(globalThis.self.onmessage, undefined);
});
