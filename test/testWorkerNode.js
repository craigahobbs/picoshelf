// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

// The synthesis worker's functions - worker.js imported under Node, with no worker globals

import {loadNeuralModel, picovoxVoice} from '../lib/worker.js';
import {strict as assert} from 'node:assert';
import test from 'node:test';


test('picovoxVoice', () => {
    assert.equal(picovoxVoice('neural-male'), 'male');
    assert.equal(picovoxVoice('neural-female'), 'female');
    assert.equal(picovoxVoice('sarah'), 'sarah');
});


test('loadNeuralModel', async () => {
    // A failed import or unpack is tried again on the next load
    const events = [];
    const trace = (event) => events.push(event);
    await assert.rejects(loadNeuralModel(() => Promise.reject(new Error('dropped')), trace), /dropped/);
    assert.deepEqual(events, []);
    const badModule = {'manifest': null, 'encoding': 'other', 'weights': ''};
    await assert.rejects(loadNeuralModel(() => Promise.resolve(badModule), trace), /unknown package encoding other/);
    assert.deepEqual(events, ['voice model imported']);

    // The default import
    const loading = loadNeuralModel();
    const neuralModel = await loading;
    const {manifest} = await import('picovox/lib/models/voiceModel.js');
    assert.deepEqual(neuralModel.manifest, manifest);

    // Loaded once
    assert.equal(loadNeuralModel(null, trace), loading);
    assert.deepEqual(events, ['voice model imported']);
});
