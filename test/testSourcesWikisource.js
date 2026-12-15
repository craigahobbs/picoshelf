// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

import {pageSubpages, readWork, source} from '../lib/sources/wikisource.js';
import test, {mock} from 'node:test';
import {JSDOM} from 'jsdom';
import {strict as assert} from 'node:assert';


// The source parses HTML with the global DOMParser
globalThis.DOMParser = new JSDOM('').window.DOMParser;


// A page's parsed HTML - Wikisource's header (its section's name), then the content
function pageHtml(content, section = null) {
    const header = '<div class="ws-header wst-header ws-noexport noprint"><a href="/wiki/Work">Work</a>' +
        `${section === null ? '' : `<div class="header-section-text">${section}</div>`}` +
        '<a href="/wiki/Work/Header_link">Next</a></div>';
    return `<div class="mw-content-ltr mw-parser-output">${header}${content}` +
        '<div class="licensetpl"><p><span>Public domain</span></p></div></div>';
}


// The test work's pages, by title - the work (its contents: a preface, a book of two chapters, a missing chapter, and an
// empty page), and its subpages
const workPages = {
    'Work': pageHtml(
        '<p><span style="display:none">Layout 2</span></p><p>The title page.</p>' +
        '<ul><li><a href="/wiki/Work/Preface">7</a></li><li><a href="/wiki/Work/Book_I">Book I</a></li>' +
        '<li><a href="/wiki/Work/Book_I#part">Book I again</a></li><li><a href="/wiki/Work/Missing">Missing</a></li>' +
        '<li><a href="/wiki/Work/Empty">The Empty Page</a></li><li><a href="/wiki/Other">Another work</a></li>' +
        '<li><a href="/wiki/Work/">Not a page</a></li><li class="ws-noexport"><a href="/wiki/Work/Hidden">Hidden</a></li></ul>'
    ),
    'Work/Preface': pageHtml('<p>A preface<sup class="reference"><a href="#note">[1]</a></sup>.</p>' +
        '<div class="mw-references-wrap"><ol class="references"><li>A note.</li></ol></div>'),
    'Work/Book I': pageHtml(
        '<p>Contents</p><p><a href="/wiki/Work/Book_I/Chapter_1">The First</a> <a href="/wiki/Work/Book_I/Chapter_2">9</a></p>',
        'Book I'
    ),
    'Work/Book I/Chapter 1': pageHtml('<div class="wst-center"><p>CHAPTER I</p></div><p>It began.</p>', 'Chapter 1'),
    'Work/Book I/Chapter 2': pageHtml('<p>It ended.</p>', '12'),
    'Work/Empty': pageHtml('<p> </p>', null)
};


// A fake API fetch - pages by title (each page's response, or a function of it); returns the fetch's requested titles
function fakeApi(pages = workPages) {
    const titles = [];
    const fakeFetch = (url, options) => {
        const params = new URL(url).searchParams;
        assert.equal(url.startsWith('https://en.wikisource.org/w/api.php?'), true);
        assert.equal(params.get('origin'), '*');
        assert.equal(params.get('action'), 'parse');
        assert.deepEqual(options, {'headers': {'Api-User-Agent': 'PicoShelf (https://craigahobbs.github.io/picoshelf/)'}});
        const title = params.get('page');
        titles.push(title);
        const page = pages[title];
        if (typeof page === 'function') {
            return page();
        }
        if (page === undefined) {
            return new Response(JSON.stringify({'error': {'code': 'missingtitle'}}));
        }
        return new Response(JSON.stringify({'parse': {title, 'text': page}}));
    };
    return {fakeFetch, titles};
}


// Run a test function with a fake fetch, restoring the real one
async function withFetch(fakeFetch, fn) {
    const fetchMock = mock.method(globalThis, 'fetch', (url, options) => Promise.resolve().then(() => fakeFetch(url, options)));
    try {
        await fn();
    } finally {
        fetchMock.mock.restore();
    }
}


// A progress callback that ignores progress
function ignoreProgress() {
    // no progress checks
}


test('wikisource source, properties', () => {
    assert.equal(source.id, 'wikisource');
    assert.equal(typeof source.load, 'function');
});


test('wikisource source, load', async () => {
    const {fakeFetch, titles} = fakeApi();
    const calls = [];
    let result;
    await withFetch(fakeFetch, async () => {
        const book = {'id': 'Work', 'title': 'The Work', 'author': 'A. Writer'};
        result = await source.load(book, (loaded, total) => calls.push([loaded, total]));
    });
    assert.deepEqual(result.text.split('\n\n'), [
        'The Work.',
        'By A. Writer.',
        'A preface.',
        'CHAPTER I',
        'It began.',
        'It ended.'
    ]);
    const chars = (paragraph) => result.text.indexOf(paragraph);
    assert.deepEqual(result.chapters, [
        {'title': 'Preface', 'char': chars('A preface.'), 'level': 1},
        {'title': 'Book I', 'char': chars('CHAPTER I'), 'level': 1},
        {'title': 'Chapter 1', 'char': chars('CHAPTER I'), 'level': 2},
        {'title': 'Chapter 2', 'char': chars('It ended.'), 'level': 2}
    ]);
    assert.equal(result.title, 'The Work');
    assert.equal(result.author, 'A. Writer');
    assert.deepEqual(titles, [
        'Work', 'Work/Preface', 'Work/Book I', 'Work/Missing', 'Work/Empty', 'Work/Book I/Chapter 1', 'Work/Book I/Chapter 2'
    ]);
    assert.deepEqual(calls, [[1, null], [1, 5], [2, 5], [3, 5], [4, 5], [5, 5], [5, 7], [6, 7], [7, 7]]);
});


test('wikisource source, load one page', async () => {
    // A work on one page - its headings the chapters; no title or author - the page's title
    const {fakeFetch} = fakeApi({'Poem': pageHtml('<h2>Canto I</h2><p>Sing.</p><h2>Canto II</h2><p>Again.</p>')});
    let result;
    await withFetch(fakeFetch, async () => {
        result = await source.load({'id': 'Poem'}, ignoreProgress);
    });
    assert.deepEqual(result, {
        'text': 'Canto I.\n\nSing.\n\nCanto II.\n\nAgain.',
        'chapters': [{'title': 'Canto I', 'char': 0, 'level': 1}, {'title': 'Canto II', 'char': 17, 'level': 1}],
        'title': 'Poem',
        'author': ''
    });

    // A page without the parser's wrapper
    const {fakeFetch: bareFetch} = fakeApi({'Bare': '<p>Bare text.</p>'});
    await withFetch(bareFetch, async () => {
        assert.equal((await source.load({'id': 'Bare'}, ignoreProgress)).text, 'Bare text.');
    });
});


test('wikisource source, load errors', async () => {
    const book = {'id': 'Work', 'title': 'Work'};

    // Missing
    await withFetch(fakeApi({}).fakeFetch, async () => {
        await assert.rejects(source.load(book, ignoreProgress), {'message': 'This book isn\'t on Wikisource.'});
    });

    // Offline
    await withFetch(() => Promise.reject(new TypeError('Failed to fetch')), async () => {
        await assert.rejects(source.load(book, ignoreProgress), {
            'message': 'Couldn\'t reach Wikisource - check your connection and try again.'
        });
    });

    // A server error - its body canceled
    let canceled = false;
    const body = new ReadableStream({
        cancel() {
            canceled = true;
        }
    });
    await withFetch(fakeApi({'Work': () => new Response(body, {'status': 503})}).fakeFetch, async () => {
        await assert.rejects(source.load(book, ignoreProgress), {
            'message': 'Wikisource couldn\'t be reached (error 503) - try again later.'
        });
    });
    assert.ok(canceled);

    // An API error, and no page
    const errorResponse = () => new Response(JSON.stringify({'error': {'code': 'ratelimited'}}));
    await withFetch(fakeApi({'Work': errorResponse}).fakeFetch, async () => {
        await assert.rejects(source.load(book, ignoreProgress), {
            'message': 'Wikisource couldn\'t be reached (ratelimited) - try again later.'
        });
    });
    await withFetch(fakeApi({'Work': () => new Response('{}')}).fakeFetch, async () => {
        await assert.rejects(source.load(book, ignoreProgress), {
            'message': 'Wikisource couldn\'t be reached (no page) - try again later.'
        });
    });
});


test('pageSubpages', () => {
    const content = new JSDOM(workPages.Work).window.document.querySelector('.mw-parser-output');
    const seen = new Set(['Work', 'Work/Empty']);
    assert.deepEqual(pageSubpages(content, 'Work', seen), [
        {'title': 'Work/Preface', 'label': '7'},
        {'title': 'Work/Book I', 'label': 'Book I'},
        {'title': 'Work/Missing', 'label': 'Missing'}
    ]);
    assert.deepEqual([...seen], ['Work', 'Work/Empty', 'Work/Preface', 'Work/Book I', 'Work/Missing']);
});


test('readWork', async () => {
    // A fetch function's pages
    const pages = {'Work': {'title': 'Work', 'html': pageHtml('<p>Text.</p>')}};
    const result = await readWork({'id': 'Work', 'title': 'Work', 'author': 'A'}, (title) => Promise.resolve(pages[title]));
    assert.equal(result.text, 'Work.\n\nBy A.\n\nText.');
});
