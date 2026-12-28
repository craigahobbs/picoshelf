// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

// The synthesis worker, given models that can't be loaded

import {startWorker, untraced, waitFor} from './workerHelpers.js';
import {strict as assert} from 'node:assert';
import {loadG2p} from 'picovox/lib/g2p.js';
import test from 'node:test';


test('worker, model errors', async () => {
    const failing = await startWorker();
    const {posted} = failing.self;
    posted.length = 0;

    // The G2P network fails to load - the worker posts PicoVox's error, with its stack
    const badG2pModel = {'design': 'other'};
    const g2pError = await loadG2p(badG2pModel).catch((error) => error);
    failing.send({'type': 'models', 'g2pModel': badG2pModel, 'voiceModel': {'manifest': null, 'encoding': 'other', 'weights': ''}});
    await waitFor(() => untraced(posted).length === 1);
    const [loadError] = untraced(posted);
    assert.ok(loadError.message.startsWith(`${g2pError.message} (${g2pError.name}: `));

    // A run fails
    posted.length = 0;
    failing.send({'type': 'units', 'id': 60, 'units': [{'index': 0, 'text': 'One.'}], 'voice': 'neural-male', 'rate': 1});
    await waitFor(() => untraced(posted).length === 1);
    const [runError] = untraced(posted);
    assert.ok(runError.message.startsWith(g2pError.message));

    // The voice model fails to load
    posted.length = 0;
    failing.send({'type': 'prepare'});
    await waitFor(() => untraced(posted).length === 1);
    const [prepareError] = untraced(posted);
    assert.match(prepareError.message, /^unknown package encoding other \(Error: /);
    assert.deepEqual(failing.renderWorker.posted, []);
});
