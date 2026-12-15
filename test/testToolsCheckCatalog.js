// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

import {gutenbergFile, runTool, tempDir, wikisourceHtml} from './toolsHelpers.js';
import {mkdirSync, writeFileSync} from 'node:fs';
import test, {mock} from 'node:test';
import {strict as assert} from 'node:assert';
import {join} from 'node:path';


// The checker - imported after toolsHelpers.js sets the tools' environment
const {checkBook, checkCatalog, parseArgs, sampleBooks, services} = await import('../tools/checkcatalog.js');


// The app's origin, and the checker's options
const origin = 'https://app.example.com';
const checkDir = join(tempDir, 'check');
const catalogPath = join(checkDir, 'catalog.json');
const options = {'count': 8, origin, 'catalog': catalogPath};


// The sources' texts - a Standard Ebooks single page, a Gutenberg file (740 words), and a Wikisource page
const sePage = '<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" ' +
    'xmlns:epub="http://www.idpf.org/2007/ops"><head><title>B</title></head><body><main>' +
    '<section id="chapter-1" epub:type="bodymatter chapter"><p>Once upon a time there was a story.</p></section></main></body></html>';
const cors = {'Access-Control-Allow-Origin': '*'};


// The books - each source's, and their failures
const seBook = (id, more = {}) => ({
    'source': 'standardebooks', id, 'title': id, 'author': 'An Author', 'rank': 1, 'words': 8,
    'cover': `covers/standardebooks/${id}.jpg`,
    'text': {'url': `https://standardebooks.org/ebooks/${id}/text/single-page`, 'format': 'xhtml'},
    ...more
});
const gutenbergBook = (id, more = {}) => ({
    'source': 'gutenberg', id, 'title': `Book ${id}`, 'author': 'An Author', 'rank': 2, 'words': 740,
    'cover': `https://www.gutenberg.org/cache/epub/${id}/cover.jpg`,
    'text': {
        'url': `https://raw.githubusercontent.com/GITenberg/Book_${id}/master/${id}.txt`, 'format': 'gutenberg-text', 'encoding': 'utf-8'
    },
    ...more
});
const wikisourceBook = {
    'source': 'wikisource', 'id': 'Work', 'title': 'Work', 'author': 'A Writer', 'rank': 3, 'words': 5, 'cover': null,
    'text': {'url': 'https://en.wikisource.org/wiki/Work', 'format': 'wikisource'}
};


// The fake sites - each response with CORS headers but the failures'
function site(url, init) {
    const {host, pathname} = new URL(url);
    if (url === 'https://standardebooks.org/ebooks/no-cors/text/single-page') {
        return new Response(sePage, {'headers': {'Content-Type': 'application/xhtml+xml'}});
    }
    if (host === 'standardebooks.org') {
        return new Response(sePage, {'headers': {'Content-Type': 'application/xhtml+xml', ...cors}});
    }
    if (host === 'raw.githubusercontent.com') {
        return pathname.includes('Book_404') ? new Response('Not Found', {'status': 404, 'headers': cors})
            : new Response(gutenbergFile(), {'headers': cors});
    }
    if (host === 'en.wikisource.org') {
        const title = new URL(url).searchParams.get('page');
        return new Response(JSON.stringify({'parse': {title, 'text': wikisourceHtml('<p>The work\'s own words here.</p>')}}), {
            'headers': {'Content-Type': 'application/json', ...cors}
        });
    }
    if (url.includes('/cache/epub/403/')) {
        return new Response('Forbidden', {'status': 403, 'headers': {'Content-Type': 'text/html'}});
    }
    if (url.includes('/cache/epub/untyped/')) {
        return new Response(null);
    }
    if (url.includes('/cache/epub/offline/')) {
        throw new TypeError('fetch failed');
    }
    // (a cover - as the app's page requests another site's image)
    assert.equal(init.headers['Sec-Fetch-Dest'], 'image');
    return new Response('JPEG', {'headers': {'Content-Type': 'image/jpeg'}});
}


// Run a function with the fake sites and the output captured - the requests' origins, and the output lines
async function withSites(fn) {
    const fetchMock = mock.method(globalThis, 'fetch', (url, init = {}) => Promise.resolve().then(() => site(url, init)));
    const lines = [];
    const writeMock = mock.method(services, 'write', (text) => {
        lines.push(text.replace(/\n$/, ''));
    });
    try {
        await fn();
    } finally {
        fetchMock.mock.restore();
        writeMock.mock.restore();
    }
    return {'origins': fetchMock.mock.calls.map((call) => call.arguments[1]?.headers?.Origin ?? null), lines};
}


test('checkcatalog parseArgs', () => {
    assert.deepEqual(parseArgs(['--count', '3', '--origin', origin, '-c', 'other.json']), {'count': 3, origin, 'catalog': 'other.json'});
    const defaults = parseArgs([]);
    assert.equal(defaults.count, 8);
    assert.equal(defaults.origin, 'https://craigahobbs.github.io');
    assert.match(defaults.catalog, /data[/\\]catalog\.json$/);
    assert.throws(() => parseArgs(['--bogus']), {'message': 'Unknown argument "--bogus"'});
    assert.throws(() => parseArgs(['--count', '0']), {'message': 'Invalid count "0"'});
    assert.throws(() => parseArgs(['--count', '1.5']), {'message': 'Invalid count "1.5"'});
});


test('sampleBooks', () => {
    const books = [
        ...Array.from({'length': 10}, (unused, ix) => ({'source': 'gutenberg', 'id': String(ix), 'rank': 20 - ix})),
        {'source': 'wikisource', 'id': 'W', 'rank': 5}
    ];
    const ranks = (sample) => sample.map((book) => `${book.source} ${book.rank}`);
    // (spread from each source's first to its last, by rank)
    assert.deepEqual(ranks(sampleBooks(books, 3)), ['gutenberg 11', 'gutenberg 16', 'gutenberg 20', 'wikisource 5']);
    assert.deepEqual(ranks(sampleBooks(books, 1)), ['gutenberg 11', 'wikisource 5']);
    assert.equal(sampleBooks(books, 20).length, 11);
});


test('checkBook', async () => {
    mkdirSync(join(checkDir, 'covers', 'standardebooks'), {'recursive': true});
    writeFileSync(join(checkDir, 'covers', 'standardebooks', 'b.jpg'), 'JPEG');
    const results = [];
    const {origins} = await withSites(async () => {
        for (const book of [
            // (a book's words unknown)
            seBook('b'), gutenbergBook('84', {'words': null}), wikisourceBook,
            // (no CORS header, and its saved cover missing)
            seBook('no-cors'),
            // (cut short, and its cover refused)
            gutenbergBook('403', {'words': 5000}),
            // (not found, and its cover offline)
            gutenbergBook('404', {'cover': 'https://www.gutenberg.org/cache/epub/offline/cover.jpg'}),
            // (its cover not an image)
            gutenbergBook('85', {'cover': 'https://www.gutenberg.org/cache/epub/untyped/cover.jpg'}),
            // (an unknown source, without words or a cover)
            {'source': 'other', 'id': 'x', 'title': 'X', 'rank': 1, 'words': null, 'cover': null}
        ]) {
            results.push(await checkBook(book, options));
        }
    });
    assert.deepEqual(results, [
        {'words': 12, 'problems': []},
        {'words': 740, 'problems': []},
        {'words': 9, 'problems': []},
        {'words': null, 'problems': [
            `https://standardebooks.org/ebooks/no-cors/text/single-page - no CORS header for ${origin}`,
            'no cover file covers/standardebooks/no-cors.jpg'
        ]},
        {'words': 740, 'problems': [
            '740 words, of the catalog\'s 5000',
            'cover https://www.gutenberg.org/cache/epub/403/cover.jpg - error 403 text/html'
        ]},
        {'words': null, 'problems': [
            'This book isn\'t available from GITenberg, the Project Gutenberg mirror this app reads.',
            'cover https://www.gutenberg.org/cache/epub/offline/cover.jpg - fetch failed'
        ]},
        {'words': 740, 'problems': ['cover https://www.gutenberg.org/cache/epub/untyped/cover.jpg - error 200']},
        {'words': null, 'problems': ['no source "other"']}
    ]);

    // The texts requested with the app's origin, the other sites' covers as images (no origin)
    assert.deepEqual(origins, [origin, origin, null, origin, origin, origin, null, origin, null, origin, null]);
    assert.equal(globalThis.fetch.name, 'fetch');
});


test('checkCatalog', async () => {
    writeFileSync(catalogPath, JSON.stringify({'books': [seBook('b'), gutenbergBook('403'), wikisourceBook]}));
    let failed;
    const {lines} = await withSites(async () => {
        failed = await checkCatalog(options);
    });
    assert.equal(failed, 1);
    assert.deepEqual(lines, [
        'ok    standardebooks #1 b - 12 words',
        'FAIL  gutenberg #2 Book 403 - cover https://www.gutenberg.org/cache/epub/403/cover.jpg - error 403 text/html',
        'ok    wikisource #3 Work - 9 words',
        '3 books checked: 2 ok, 1 failed'
    ]);
});


test('checkcatalog.js, command line', async () => {
    // No books - nothing fetched
    writeFileSync(catalogPath, JSON.stringify({'books': []}));
    assert.deepEqual(await runTool('checkcatalog', ['-c', catalogPath]), {
        'code': 0, 'stdout': '0 books checked: 0 ok, 0 failed\n', 'stderr': ''
    });

    // A failure - an unknown source (nothing fetched)
    writeFileSync(catalogPath, JSON.stringify({'books': [{'source': 'other', 'id': 'x', 'title': 'X', 'rank': 1, 'cover': null}]}));
    assert.deepEqual(await runTool('checkcatalog', ['-c', catalogPath, '--count', '1']), {
        'code': 1,
        'stdout': 'FAIL  other #1 X - no source "other"\n1 books checked: 0 ok, 1 failed\n',
        'stderr': 'error: some books failed\n'
    });

    // An error
    assert.deepEqual(await runTool('checkcatalog', ['--bogus']), {
        'code': 1, 'stdout': '', 'stderr': 'error: Unknown argument "--bogus"\n'
    });
});
