// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

import test, {mock} from 'node:test';
import {JSDOM} from 'jsdom';
import {strict as assert} from 'node:assert';
import {source} from '../lib/sources/standardebooks.js';


// lib/xhtml.js parses XML with the global DOMParser
globalThis.DOMParser = new JSDOM('').window.DOMParser;


// A book's single-page text, and its catalog entry
const pageText = '<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" ' +
    'xmlns:epub="http://www.idpf.org/2007/ops"><head><title>The Short Story</title></head>' +
    '<body><header><nav><a href="/">Standard Ebooks</a></nav></header><main>' +
    '<section id="chapter-1" epub:type="bodymatter chapter"><h2 epub:type="title">The Beginning</h2>' +
    '<p>Once upon a time there was a café.</p><p>It was short.</p></section></main></body></html>';
const pageBytes = new TextEncoder().encode(pageText);
const pageUrl = 'https://standardebooks.org/ebooks/ann-author/the-short-story/text/single-page';
const book = {
    'id': '/ebooks/ann-author/the-short-story', 'title': 'The Short Story', 'author': 'Ann Author',
    'text': {'url': pageUrl, 'format': 'xhtml'}
};
const expected = {
    'text': 'The Short Story.\n\nBy Ann Author.\n\nThe Beginning.\n\nOnce upon a time there was a café.\n\nIt was short.',
    'chapters': [{'title': 'The Beginning', 'char': 34, 'level': 1}],
    'title': 'The Short Story',
    'author': 'Ann Author'
};


// A fake response - {status, type, headers, body (a stream)}
function fakeResponse({status = 200, type = 'basic', headers = {'Content-Type': 'application/xhtml+xml'}, body = null}) {
    return {status, 'ok': status >= 200 && status < 300, type, 'headers': new Headers(headers), body};
}


// A readable stream of the chunks, optionally failing after them
function chunkStream(chunks, error = null) {
    let ix = 0;
    return new ReadableStream({
        pull(controller) {
            if (ix < chunks.length) {
                controller.enqueue(chunks[ix++]);
            } else if (error !== null) {
                controller.error(error);
            } else {
                controller.close();
            }
        }
    });
}


// Run a test function with a fake fetch, restoring the real one - returns the fetched URLs
async function withFetch(fakeFetch, fn) {
    const fetchMock = mock.method(globalThis, 'fetch', (url, options) => Promise.resolve().then(() => fakeFetch(url, options)));
    try {
        await fn();
    } finally {
        fetchMock.mock.restore();
    }
    return fetchMock.mock.calls.map((call) => call.arguments[0]);
}


// The error messages
const errorOffline = 'Couldn\'t reach Standard Ebooks. Check your connection and try again.';
const errorUnavailable = 'This book isn\'t available from Standard Ebooks.';


// A progress callback that ignores progress
function ignoreProgress() {
    // no progress checks
}


test('standard ebooks source, properties', () => {
    assert.equal(source.id, 'standardebooks');
    assert.equal(typeof source.load, 'function');
});


test('standard ebooks source, load', async () => {
    const calls = [];
    const urls = await withFetch(() => fakeResponse({
        'headers': {'Content-Type': 'application/xhtml+xml', 'Content-Length': String(pageBytes.length)},
        'body': chunkStream([pageBytes.subarray(0, 100), pageBytes.subarray(100)])
    }), async () => {
        assert.deepEqual(await source.load(book, (loaded, total) => calls.push([loaded, total])), expected);
    });
    assert.deepEqual(urls, [pageUrl]);
    assert.deepEqual(calls, [[0, pageBytes.length], [100, pageBytes.length], [pageBytes.length, pageBytes.length]]);
});


test('standard ebooks source, load cross-origin', async () => {
    // A CORS response's Content-Length is the compressed size - the total is unknown
    const calls = [];
    await withFetch(() => fakeResponse({
        'type': 'cors', 'headers': {'Content-Type': 'application/xhtml+xml', 'Content-Length': '10'}, 'body': chunkStream([pageBytes])
    }), async () => {
        assert.deepEqual(await source.load(book, (loaded, total) => calls.push([loaded, total])), expected);
    });
    assert.deepEqual(calls, [[0, null], [pageBytes.length, null], [pageBytes.length, pageBytes.length]]);

    // Unless it's not encoded
    calls.length = 0;
    await withFetch(() => fakeResponse({
        'type': 'cors',
        'headers': {'Content-Type': 'application/xhtml+xml', 'Content-Length': String(pageBytes.length), 'Content-Encoding': 'identity'},
        'body': chunkStream([pageBytes])
    }), async () => {
        assert.deepEqual(await source.load(book, (loaded, total) => calls.push([loaded, total])), expected);
    });
    assert.deepEqual(calls, [[0, pageBytes.length], [pageBytes.length, pageBytes.length]]);
});


test('standard ebooks source, load no URL', async () => {
    const urls = await withFetch(null, async () => {
        await assert.rejects(source.load(undefined, ignoreProgress), {'message': errorUnavailable});
        await assert.rejects(source.load({'id': 'x'}, ignoreProgress), {'message': errorUnavailable});
        await assert.rejects(source.load({'id': 'x', 'text': {'url': ''}}, ignoreProgress), {'message': errorUnavailable});
    });
    assert.deepEqual(urls, []);
});


test('standard ebooks source, load offline', async () => {
    await withFetch(() => Promise.reject(new TypeError('Failed to fetch')), async () => {
        await assert.rejects(source.load(book, ignoreProgress), {'message': errorOffline});
    });
});


test('standard ebooks source, load read error', async () => {
    await withFetch(() => fakeResponse({'body': chunkStream([pageBytes.subarray(0, 10)], new Error('connection reset'))}), async () => {
        await assert.rejects(source.load(book, ignoreProgress), {'message': errorOffline});
    });
});


test('standard ebooks source, load unavailable', async () => {
    // A missing or removed book, or a download that isn't a page - its body canceled
    for (const [status, headers] of [[404, {}], [410, {}], [200, {'Content-Type': 'application/epub+zip'}], [200, {}]]) {
        let canceled = false;
        const body = new ReadableStream({
            cancel() {
                canceled = true;
            }
        });
        await withFetch(() => fakeResponse({status, headers, body}), async () => {
            await assert.rejects(source.load(book, ignoreProgress), {'message': errorUnavailable});
        });
        assert.ok(canceled);
    }

    // A page without the book (e.g. the site's "thank you" page)
    const thanks = new TextEncoder().encode('<html><body><h1>Your Download Has Started!</h1></body></html>');
    await withFetch(() => fakeResponse({'headers': {'Content-Type': 'text/html'}, 'body': chunkStream([thanks])}), async () => {
        await assert.rejects(source.load(book, ignoreProgress), {'message': errorUnavailable});
    });
});


test('standard ebooks source, load server error', async () => {
    // A server error - no body
    await withFetch(() => fakeResponse({'status': 503}), async () => {
        await assert.rejects(source.load(book, ignoreProgress), {
            'message': 'The book couldn\'t be downloaded (error 503) - try again later.'
        });
    });
});
