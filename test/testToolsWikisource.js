// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

import {
    cacheDir, resetCache, tempDir, wikiSite, wikidataRow, wikisourceHtml, withSite, wordsHtml, writeCache
} from './toolsHelpers.js';
import {existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync} from 'node:fs';
import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';


// The tools - imported after toolsHelpers.js sets their cache directory
const {
    chooseWikisource, estimateDownloads, fetchCached, isCatalogWork, logChanges, pruneCovers, saveCovers, surnameKeys,
    wikipediaArticles, wikisourceCandidates, wikisourceText
} = await import('../tools/catalog.js');
const {qualityVersion} = await import('../tools/quality.js');
const {readJSONCache} = await import('../tools/decide.js');


// The options of the functions' tests
const options = {'wikisource': Infinity, 'maxAge': 30, 'pageMaxAge': 365, 'cacheOnly': false};


//
// Standard Ebooks covers
//


test('saveCovers', async () => {
    resetCache();
    const output = join(tempDir, 'saveCovers', 'catalog.json');
    const coversDir = join(tempDir, 'saveCovers', 'covers', 'standardebooks');
    mkdirSync(coversDir, {'recursive': true});
    writeFileSync(join(coversDir, 'old_book.jpg'), 'old');
    writeFileSync(join(coversDir, 'a_same.jpg'), 'same');
    const coverURL = (name) => `https://standardebooks.org/images/covers/${name}/abc/cover@2x.jpg`;
    const site = {
        'https://standardebooks.org/images/covers/a_one/abc/cover.jpg': () => new Response('one'),
        'https://standardebooks.org/images/covers/a_same/abc/cover.jpg': () => new Response('same'),
        'https://standardebooks.org/images/covers/a_error/abc/cover.jpg': () => new Response('Server Error', {'status': 403})
    };
    const books = [
        {'id': '/ebooks/a/one', 'cover': coverURL('a_one')},
        {'id': '/ebooks/a/same', 'cover': coverURL('a_same')},
        {'id': '/ebooks/a/error', 'cover': coverURL('a_error')},
        {'id': '/ebooks/a/none', 'cover': null},
        {'id': '/ebooks/a/relative', 'cover': '/images/relative.jpg'}
    ];
    const {calls, output: lines} = await withSite(site, async () => {
        await saveCovers(books, {...options, output});
    });
    assert.deepEqual(books.map((book) => book.cover), [
        'covers/standardebooks/a_one.jpg', 'covers/standardebooks/a_same.jpg', null, null, null
    ]);
    assert.deepEqual(readdirSync(coversDir).sort(), ['a_one.jpg', 'a_same.jpg', 'old_book.jpg']);
    assert.equal(readFileSync(join(coversDir, 'a_one.jpg'), 'utf-8'), 'one');

    // The covers no book uses removed (once the catalog is written)
    pruneCovers([...books, {'id': 'other', 'cover': 'https://example.com/cover.jpg'}], {output});
    assert.deepEqual(readdirSync(coversDir).sort(), ['a_one.jpg', 'a_same.jpg']);
    assert.deepEqual(calls.map(([url]) => url), [
        'https://standardebooks.org/images/covers/a_one/abc/cover.jpg',
        'https://standardebooks.org/images/covers/a_same/abc/cover.jpg',
        'https://standardebooks.org/images/covers/a_error/abc/cover.jpg'
    ]);
    assert.deepEqual(lines, [
        '  Standard Ebooks: /ebooks/a/error - no cover (https://standardebooks.org/images/covers/a_error/abc/cover.jpg: error 403)',
        'Standard Ebooks: 2 covers (3 without one)'
    ]);

    // Again - the covers cached (fetched once), the changed one written
    writeFileSync(join(coversDir, 'a_one.jpg'), 'changed');
    const again = [{'id': '/ebooks/a/one', 'cover': coverURL('a_one')}];
    const {calls: againCalls} = await withSite({}, async () => {
        await saveCovers(again, {...options, output, 'cacheOnly': true});
    });
    assert.equal(againCalls.length, 0);
    assert.equal(again[0].cover, 'covers/standardebooks/a_one.jpg');
    assert.equal(readFileSync(join(coversDir, 'a_one.jpg'), 'utf-8'), 'one');
    pruneCovers(again, {output});
    assert.deepEqual(readdirSync(coversDir), ['a_one.jpg']);
});


//
// Wikisource
//


test('wikisourceCandidates', async () => {
    resetCache();
    const rows = [
        wikidataRow('Red Harvest (Knopf)', 'Q1', {'validated': false, 'wikipedia': 'Red Harvest'}),
        wikidataRow('Red Harvest (1929)', 'Q1', {
            'wikipedia': 'Red Harvest', 'date': '1929-02-01T00:00:00Z', 'authors': 'Dashiell Hammett', 'genres': 'detective fiction|crime',
            'images': ['Red Harvest cover.jpg', 'Other.jpg']
        }),
        wikidataRow('Red Harvest (Black Mask)', 'Q1', {'validated': false}),
        wikidataRow('Poems/The Raven', 'Q2'),
        wikidataRow('The Odyssey (Butler)', 'Q3', {'date': '-0700-01-01T00:00:00Z', 'authors': 'Homer', 'images': ['', 'Odyssey.jpg']}),
        wikidataRow('Undated', 'Q4', {'date': 'unknown'}),
        wikidataRow('Zero', 'Q5', {'date': '0000-01-01T00:00:00Z', 'wikipedia': 'Zero Two'}),
        // (other works' editions on the same page - the one whose article's title sorts first)
        wikidataRow('Zero', 'Q6', {'wikipedia': 'Zero One'}),
        wikidataRow('Zero', 'Q7', {'wikipedia': 'Zero Three'})
    ];
    let candidates;
    const {calls, output} = await withSite(wikiSite({rows}), async () => {
        candidates = await wikisourceCandidates(options);
    });
    assert.deepEqual(candidates, [
        {
            'title': 'Red Harvest (1929)', 'validated': true, 'wikipedia': 'Red Harvest', 'year': 1929, 'authors': ['Dashiell Hammett'],
            'subjects': ['Detective fiction', 'Crime'], 'image': 'Red Harvest cover.jpg'
        },
        {
            'title': 'The Odyssey (Butler)', 'validated': true, 'wikipedia': 'The Odyssey (Butler)', 'year': -700, 'authors': ['Homer'],
            'subjects': [], 'image': 'Odyssey.jpg'
        },
        {'title': 'Undated', 'validated': true, 'wikipedia': 'Undated', 'year': null, 'authors': [], 'subjects': [], 'image': null},
        {'title': 'Zero', 'validated': true, 'wikipedia': 'Zero One', 'year': null, 'authors': [], 'subjects': [], 'image': null}
    ]);
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /^https:\/\/query\.wikidata\.org\/sparql\?query=SELECT.+&format=json$/);
    assert.deepEqual(output, ['Wikisource: 4 candidates (proofread editions of works with a Wikipedia article)']);

    // At most options.wikisource, from the cache; none
    await withSite({}, async () => {
        const first = await wikisourceCandidates({...options, 'wikisource': 1});
        assert.deepEqual(first.map((candidate) => candidate.title), ['Red Harvest (1929)']);
        assert.deepEqual(await wikisourceCandidates({...options, 'wikisource': 0}), []);
    });

    // Not cached, cache-only
    resetCache();
    await withSite({}, async () => {
        assert.deepEqual(await wikisourceCandidates({...options, 'cacheOnly': true}), []);
    });
});


test('isCatalogWork', () => {
    const books = [
        {'title': 'Treasure Island', 'author': 'Robert Louis Stevenson'},
        {'title': 'The Odyssey', 'subtitle': 'Translated by Samuel Butler', 'author': 'Homer'},
        {'title': 'Beowulf', 'author': ''}
    ];
    const booksBySurname = new Map();
    for (const book of books) {
        for (const surname of surnameKeys(book.author)) {
            booksBySurname.set(surname, [...(booksBySurname.get(surname) ?? []), book]);
        }
    }
    const candidate = (title, authors, wikipedia = title) => ({title, authors, wikipedia});
    const isWork = (title, authors, wikipedia) => isCatalogWork(candidate(title, authors, wikipedia), booksBySurname, books);
    assert.equal(isWork('Treasure Island (1909)', ['Robert Louis Stevenson']), true);
    assert.equal(isWork('The Odyssey of Homer', ['Homer']), true);
    assert.equal(isWork('Odyssey (Butler)', ['Homer'], 'The Odyssey'), true);
    assert.equal(isWork('Beowulf (Hall)', []), true);
    assert.equal(isWork('Kidnapped', ['Robert Louis Stevenson']), false);
    assert.equal(isWork('Treasure Island', ['Someone Else']), false);

    // No author named (as many of Wikidata's editions) - any book's title, or its Wikipedia article's, the same
    assert.equal(isWork('Treasure Island (Century edition)', []), true);
    assert.equal(isWork('An Old English Epic', [], 'Beowulf (poem)'), true);
    assert.equal(isWork('Kidnapped', []), false);
    assert.equal(isWork('Treasure Island and Other Tales', []), false);
});


// A book's pages - its page (its header's title and author), and two chapters of words each
function bookPages(title, words, headerTitle = 'A Book', author = 'An Author') {
    const path = title.replaceAll(' ', '_');
    return {
        [title]: wikisourceHtml(
            `<p><a href="/wiki/${path}/Chapter_1">One</a> <a href="/wiki/${path}/Chapter_2">Two</a></p>`, headerTitle, author
        ),
        [`${title}/Chapter 1`]: wikisourceHtml(wordsHtml(words / 2)),
        [`${title}/Chapter 2`]: wikisourceHtml(wordsHtml(words / 2))
    };
}


test('wikisourceText', async () => {
    resetCache();
    const pages = {
        ...bookPages('Long Book', 12000, 'Long Book', 'An Author'),
        ...bookPages('Short Book', 2000),
        'Noted Book': wikisourceHtml(`<p>${Array.from({'length': 9}, (unused, ix) => `[${ix + 1} Note]`).join(' ')}</p>${wordsHtml(600)}`),
        'Error Book': () => new Response(JSON.stringify({'error': {'code': 'ratelimited'}})),
        // (a dictionary - 300 entries, one more than the work's limit with its own page)
        'Dictionary': wikisourceHtml(Array.from({'length': 300}, (unused, ix) => `<a href="/wiki/Dictionary/E${ix}">${ix}</a>`).join(' '))
    };
    const text = async (title, cached = undefined, textOptions = options) => {
        let result;
        await withSite(wikiSite({pages}), async () => {
            result = await wikisourceText({title}, cached, textOptions);
        });
        return result;
    };
    const measure = (title, author, words, reason) => ({'version': qualityVersion, title, author, words, reason});
    assert.deepEqual(await text('Long Book'), measure('Long Book', 'An Author', 12000, null));
    assert.deepEqual(await text('Short Book'), measure('A Book', 'An Author', 2000, 'not a book'));
    assert.deepEqual(await text('Noted Book'), measure('', '', 618, 'notes'));
    assert.deepEqual(await text('Missing Book'), measure('', '', 0, 'missing'));
    assert.deepEqual(await text('Dictionary'), measure('', '', 0, 'too many pages'));
    // A work that can't be read - not downloaded (logged), to be read again
    const {output: errorOutput} = await withSite(wikiSite({pages}), async () => {
        assert.equal(await wikisourceText({'title': 'Error Book'}, undefined, options), null);
    });
    assert.equal(errorOutput.length, 1);
    assert.match(errorOutput[0], /^ {2}Wikisource: Error Book - https:\/\/en\.wikisource\.org\/w\/api\.php\?.+: error ratelimited$/);

    // Cached - as is, unless measured by older rules (its pages cached)
    const cached = {'version': qualityVersion, 'title': 'Cached', 'author': '', 'words': 1, 'reason': null};
    assert.equal(await text('Long Book', cached), cached);
    const old = await text('Long Book', {...cached, 'version': qualityVersion - 1}, {...options, 'cacheOnly': true});
    assert.equal(old.words, 12000);

    // Cache-only - a page not cached (the work's, or a chapter's)
    assert.equal(await text('Other Book', undefined, {...options, 'cacheOnly': true}), null);
    const partialCache = `wikisource/pages/${createHash('sha256').update('Partial').digest('hex').slice(0, 24)}.json`;
    const partialHtml = wikisourceHtml('<a href="/wiki/Partial/Chapter_1">One</a>');
    writeCache(partialCache, JSON.stringify({'parse': {'title': 'Partial', 'text': partialHtml}}));
    assert.equal(await text('Partial', undefined, {...options, 'cacheOnly': true}), null);
});


test('wikipediaArticles', async () => {
    resetCache();
    const articles = {
        'Red Harvest': {'views': 900, 'extract': 'Red Harvest is a novel.'},
        'The Odyssey': {'views': 5000},
        'No Views': {},
        ...Object.fromEntries(Array.from({'length': 499}, (unused, ix) => [`Article ${ix}`, {'views': ix}]))
    };
    const titles = [
        'Red Harvest', 'odyssey', 'No Views', 'Missing', 'Red Harvest', ...Array.from({'length': 499}, (unused, ix) => `Article ${ix}`)
    ];
    let result;
    const site = wikiSite({articles, 'normalized': {'odyssey': 'Odyssey'}, 'redirects': {'Odyssey': 'The Odyssey'}});
    const {calls, output} = await withSite(site, async () => {
        result = await wikipediaArticles(titles, options);
    });
    assert.equal(result.size, 502);
    assert.deepEqual(result.get('No Views'), {'time': result.get('No Views').time, 'views': 0, 'extract': ''});
    assert.deepEqual(result.get('Red Harvest'), {
        'time': result.get('Red Harvest').time, 'views': 900, 'extract': 'Red Harvest is a novel.'
    });
    assert.equal(result.get('odyssey').views, 5000);
    assert.equal(result.get('odyssey').extract, '');
    assert.equal(result.has('Missing'), false);
    assert.equal(calls.length, 26);
    assert.deepEqual(output, ['Wikipedia: 500 of 503 articles']);
    assert.equal(Object.keys(readJSONCache('wikipedia/articles.json')).length, 503);

    // Cached - none fetched; cache-only, a stale article's cached
    const {calls: cachedCalls} = await withSite({}, async () => {
        assert.equal((await wikipediaArticles(['Red Harvest', 'Missing'], options)).size, 1);
        assert.equal((await wikipediaArticles(['Red Harvest', 'Uncached'], {...options, 'maxAge': 0, 'cacheOnly': true})).size, 1);
    });
    assert.equal(cachedCalls.length, 0);

    // Stale - fetched again; an error
    const {calls: staleCalls} = await withSite(wikiSite({articles}), async () => {
        assert.equal((await wikipediaArticles(['Red Harvest'], {...options, 'maxAge': 0})).size, 1);
    });
    assert.equal(staleCalls.length, 1);
    await withSite({}, async () => {
        await assert.rejects(wikipediaArticles(['Unknown'], options), {'message': 'Wikipedia: error 404'});
    });

    // A response without its query - the articles missing
    await withSite(() => new Response('{"batchcomplete": true}'), async () => {
        assert.equal((await wikipediaArticles(['Unknown'], options)).size, 0);
    });
});


test('estimateDownloads', () => {
    assert.equal(estimateDownloads(100, []), 0);
    const calibration = Array.from({'length': 40}, (unused, ix) => ({'views': 10 * (ix + 1), 'downloads': ix + 1}));
    // (the 25 nearest 100 views on a log scale, their middle; the four nearest's middle two's mean, rounded)
    assert.equal(estimateDownloads(100, calibration), 16);
    assert.equal(estimateDownloads(1, calibration.slice(0, 3)), 2);
    assert.equal(estimateDownloads(100, calibration.slice(0, 4)), 3);
    assert.equal(estimateDownloads(100000, calibration), 28);
});


//
// The catalog's changes, and fetchCached's check
//


test('logChanges', async () => {
    const book = (source, id) => ({source, id, 'title': `Book ${id}`, 'author': id === '1' ? '' : 'An Author'});
    const previousBooks = [
        book('gutenberg', '1'), book('wikisource', 'W'), ...Array.from({'length': 21}, (unused, ix) => book('gutenberg', `g${ix}`))
    ];
    const previous = new Map(previousBooks.map((item) => [`${item.source}|${item.id}`, item]));
    const books = [book('standardebooks', '/ebooks/a/b'), book('wikisource', 'W'), book('other', 'x')];
    const {output} = await withSite({}, () => {
        logChanges(new Map(), books);
        logChanges(previous, books);
    });
    assert.deepEqual(output, [
        'Catalog: 2 books added - 1 Standard Ebooks',
        '  Book /ebooks/a/b (An Author) - Standard Ebooks',
        '  Book x (An Author) - other',
        'Catalog: 22 books dropped - 22 Project Gutenberg',
        '  Book 1 (Anonymous) - Project Gutenberg',
        ...Array.from({'length': 19}, (unused, ix) => `  Book g${ix} (An Author) - Project Gutenberg`),
        '  ... and 2 more'
    ]);
});


test('fetchCached, body read errors', async () => {
    resetCache();
    // (a body's error - undici's, with its cause's code, or another)
    const failingWith = (error) => () => new Response(new ReadableStream({'start': (controller) => controller.error(error)}));
    const failing = failingWith(new Error('dropped'));
    const reset = failingWith(new TypeError('terminated', {'cause': {'code': 'ECONNRESET'}}));
    let count = 0;
    const flaky = () => {
        count++;
        return count === 1 ? reset() : (count === 2 ? failing() : new Response('the text'));
    };

    // Fetched again until read
    const {output} = await withSite(flaky, async () => {
        assert.equal(await fetchCached('https://example.com/flaky', 'flaky.txt', options), 'the text');
    });
    assert.equal(count, 3);
    assert.deepEqual(output, [
        '  https://example.com/flaky: ECONNRESET reading - fetching again',
        '  https://example.com/flaky: Error reading - fetching again'
    ]);

    // Never read - an error
    await withSite(failing, async () => {
        await assert.rejects(
            fetchCached('https://example.com/failing', 'failing.txt', options), {'message': 'https://example.com/failing: Error'}
        );
    });
    await withSite(reset, async () => {
        await assert.rejects(
            fetchCached('https://example.com/failing', 'failing.txt', options), {'message': 'https://example.com/failing: ECONNRESET'}
        );
    });
    assert.equal(existsSync(join(cacheDir, 'failing.txt')), false);
});


test('fetchCached, a missing page expires', async () => {
    resetCache();
    const site = {'https://example.com/page': () => new Response('Not Found', {'status': 404})};
    const pageOptions = {...options, 'maxAge': 365};
    await withSite(site, async () => {
        assert.equal(await fetchCached('https://example.com/page', 'page.html', pageOptions), null);
    });

    // Cached - not fetched again; a month old - fetched again (though the page's cache is kept a year)
    const {calls} = await withSite(site, async () => {
        assert.equal(await fetchCached('https://example.com/page', 'page.html', pageOptions), null);
    });
    assert.equal(calls.length, 0);
    const old = new Date(Date.now() - 31 * 86400000);
    utimesSync(join(cacheDir, 'page.html.404'), old, old);
    const {calls: expiredCalls} = await withSite({'https://example.com/page': () => new Response('Found')}, async () => {
        assert.equal(await fetchCached('https://example.com/page', 'page.html', pageOptions), 'Found');
    });
    assert.equal(expiredCalls.length, 1);
});


test('fetchCached, check', async () => {
    resetCache();
    const site = {'https://example.com/api': () => new Response('{"error": "busy"}')};
    await withSite(site, async () => {
        await assert.rejects(
            fetchCached('https://example.com/api', 'api.json', options, 1000, (body) => JSON.parse(body).error),
            {'message': 'https://example.com/api: busy'}
        );
    });
    assert.equal(existsSync(join(cacheDir, 'api.json')), false);
});


test('chooseWikisource', async () => {
    resetCache();
    const candidate = (title, more = {}) => ({title, 'validated': true, 'wikipedia': title, 'year': null, 'authors': [], 'subjects': [],
        'image': null, ...more});
    const candidates = [
        // A book with a subtitle; a book without a header (its title and authors the candidate's); a book in the catalog
        candidate('The Voyage (1920)', {'authors': ['A Sailor']}),
        candidate('Untitled Work (1925)', {'authors': ['First Author', 'Second Author'], 'subjects': ['Sea stories']}),
        candidate('Treasure Island (1883)', {'authors': ['Robert Louis Stevenson']}),
        // Missing works
        ...Array.from({'length': 49}, (unused, ix) => candidate(`Missing ${ix}`))
    ];
    const chapters = (title) => wikisourceHtml(`<a href="/wiki/${title.replaceAll(' ', '_')}/I">I</a>`);
    const pages = {
        // (its header's title with an imprint note, its author with years)
        'The Voyage (1920)': wikisourceHtml(
            wordsHtml(11000), 'The Voyage: A Tale of the Sea(London: Sea Press, 1920)', 'A Sailor (1850-1921)'
        ),
        'Untitled Work (1925)': chapters('Untitled Work (1925)'),
        'Untitled Work (1925)/I': wikisourceHtml(wordsHtml(10000))
    };
    const articles = {
        'The Voyage (1920)': {'views': 100, 'extract': 'A novel of the sea.'}, 'Kept': {'views': 1000},
        'Read Work': {'views': 10, 'extract': 'An essay.'}
    };
    // (kept - a book no longer a candidate, a candidate not read, a candidate read - its details refreshed, its article
    // now another - and a candidate now one of the catalog's books)
    const keptBook = (id, wikipedia = id) => ({'source': 'wikisource', id, 'title': id, wikipedia, 'downloads': 0});
    const kept = [
        keptBook('Kept'), keptBook('Kept Work'), keptBook('Read Work', 'Old Article'), keptBook('Treasure Island (Century edition)')
    ];
    candidates.push(
        candidate('Kept Work'), candidate('Read Work', {'subjects': ['Essays'], 'image': 'Read Work.jpg'}),
        candidate('Treasure Island (Century edition)')
    );
    writeCache('wikisource/quality.json', JSON.stringify({
        'Read Work': {
            'version': qualityVersion, 'title': 'Read Work (2nd edition)', 'author': 'A Reader (1800-1870)', 'words': 20000, 'reason': null
        }
    }));
    const otherBooks = [{'title': 'Treasure Island', 'author': 'Robert Louis Stevenson'}];
    // (two calibration books - each estimate their middle, 50)
    const calibration = [{'views': 100, 'downloads': 10}, {'views': 1000, 'downloads': 90}];
    let books;
    const {output} = await withSite(wikiSite({pages, articles}), async () => {
        books = await chooseWikisource(candidates, otherBooks, kept, calibration, options);
    });
    assert.deepEqual(books, [
        {...kept[0], 'downloads': 50},
        {...kept[1], 'downloads': 0},
        {
            'source': 'wikisource', 'id': 'Read Work', 'title': 'Read Work', 'author': 'A Reader', 'description': 'An essay.',
            'subjects': ['Essays'], 'language': 'en',
            'cover': 'https://commons.wikimedia.org/wiki/Special:FilePath/Read_Work.jpg?width=330',
            'wikipedia': 'Read Work', 'words': 20000, 'text': {'url': 'https://en.wikisource.org/wiki/Read_Work', 'format': 'wikisource'},
            'downloads': 50
        },
        {
            'source': 'wikisource', 'id': 'The Voyage (1920)', 'title': 'The Voyage', 'subtitle': 'A Tale of the Sea', 'author': 'A Sailor',
            'description': 'A novel of the sea.', 'subjects': [], 'language': 'en', 'cover': null, 'wikipedia': 'The Voyage (1920)',
            'words': 11000, 'text': {'url': 'https://en.wikisource.org/wiki/The_Voyage_(1920)', 'format': 'wikisource'}, 'downloads': 50
        },
        {
            'source': 'wikisource', 'id': 'Untitled Work (1925)', 'title': 'Untitled Work', 'author': 'First Author, Second Author',
            'description': '', 'subjects': ['Sea stories'], 'language': 'en', 'cover': null, 'wikipedia': 'Untitled Work (1925)',
            'words': 10000, 'text': {'url': 'https://en.wikisource.org/wiki/Untitled_Work_(1925)', 'format': 'wikisource'}, 'downloads': 0
        }
    ]);
    assert.deepEqual(output, [
        'Wikisource: 51 new candidates (4 kept or in the catalog)',
        'Wikisource: 50 of 51 works read',
        'Wikisource: 2 new books, 3 kept, 1 now the catalog\'s books (49 missing)'
    ]);

    // Cache-only - a work not read, and works missing (the most frequent reason is first); then every work passed
    const cacheOnly = {...options, 'cacheOnly': true};
    const {output: cachedOutput} = await withSite({}, async () => {
        const unread = ['The Voyage (1920)', 'Unread', 'Missing 0', 'Missing 1'].map((title) => candidate(title));
        books = await chooseWikisource(unread, [], [], calibration, cacheOnly);
        books = await chooseWikisource([candidate('The Voyage (1920)')], [], [], calibration, cacheOnly);
    });
    assert.deepEqual(books.map((book) => book.id), ['The Voyage (1920)']);
    assert.deepEqual(cachedOutput, [
        'Wikisource: 4 new candidates (0 kept or in the catalog)',
        'Wikisource: 1 new books, 0 kept (2 missing, 1 not downloaded)',
        'Wikisource: 1 new candidates (0 kept or in the catalog)',
        'Wikisource: 1 new books, 0 kept'
    ]);
});
