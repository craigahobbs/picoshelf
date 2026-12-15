// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

import {
    articleBook, articleVoice, prepareArticle, searchArticles, source, thumbnailUrl, todaysArticles
} from '../lib/sources/wikipedia.js';
import test, {mock} from 'node:test';
import {strict as assert} from 'node:assert';
import process from 'node:process';


// The tests' time zone - one with daylight saving time (the dates are local, so the other tests are the same in any zone)
process.env.TZ = 'America/Los_Angeles';


// Run a test function with a fake fetch (url -> response), restoring the real one - returns the fetch calls,
// [url, options]
async function withFetch(fakeFetch, fn) {
    const fetchMock = mock.method(globalThis, 'fetch', (url, options) => Promise.resolve().then(() => fakeFetch(url, options)));
    try {
        await fn();
    } finally {
        fetchMock.mock.restore();
    }
    return fetchMock.mock.calls.map((call) => call.arguments);
}


// A JSON response
function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {status, 'headers': {'Content-Type': 'application/json'}});
}


// The app's request options
const requestOptions = {'headers': {'Api-User-Agent': 'PicoShelf (https://craigahobbs.github.io/picoshelf/)'}};


// A feed page
function feedPage(title, {description = null, thumbnail = null, namespace = 0, canonical = true} = {}) {
    const page = {
        'titles': {'normalized': title, 'canonical': canonical ? title.replaceAll(' ', '_') : undefined},
        'namespace': {'id': namespace}
    };
    if (description !== null) {
        page.description = description;
    }
    if (thumbnail !== null) {
        page.thumbnail = {'source': thumbnail};
    }
    return page;
}


test('wikipedia source, properties', () => {
    assert.equal(source.id, 'wikipedia');
    assert.equal(typeof source.load, 'function');
    assert.equal(articleVoice, 'michael');
});


test('articleBook', () => {
    assert.deepEqual(articleBook({'title': 'Moon', 'description': 'Natural satellite', 'cover': 'https://example.com/moon.jpg'}), {
        'source': 'wikipedia',
        'id': 'Moon',
        'title': 'Moon',
        'author': 'Wikipedia',
        'description': 'Natural satellite',
        'cover': 'https://example.com/moon.jpg',
        'voice': 'michael'
    });
});


test('articleBook, a thumbnail width Wikimedia does not serve', () => {
    assert.equal(
        articleBook({'title': 'Cat', 'cover': 'https://upload.wikimedia.org/wikipedia/commons/thumb/2/25/Siam.jpg/200px-Siam.jpg'}).cover,
        'https://upload.wikimedia.org/wikipedia/commons/thumb/2/25/Siam.jpg/250px-Siam.jpg'
    );
});


test('thumbnailUrl', () => {
    const commons = 'https://upload.wikimedia.org/wikipedia/commons/thumb/2/25/Siam.jpg';
    const thumb = 'https://thumb.wikimedia.org/wikipedia/commons/thumb/2/25/Siam.jpg';

    // Wikimedia's widths, as is
    assert.equal(thumbnailUrl(`${commons}/250px-Siam.jpg`), `${commons}/250px-Siam.jpg`);
    assert.equal(thumbnailUrl(`${thumb}/330px-Siam.jpg?utm_source=x`), `${thumb}/330px-Siam.jpg?utm_source=x`);

    // Other widths, the next of Wikimedia's (the widest if wider)
    assert.equal(thumbnailUrl(`${commons}/200px-Siam.jpg`), `${commons}/250px-Siam.jpg`);
    assert.equal(thumbnailUrl(`${commons}/10px-Siam.jpg`), `${commons}/20px-Siam.jpg`);
    assert.equal(thumbnailUrl(`${thumb}/640px-Siam.jpg?utm_source=x`), `${thumb}/960px-Siam.jpg?utm_source=x`);
    assert.equal(thumbnailUrl(`${commons}/5000px-Siam.jpg`), `${commons}/3840px-Siam.jpg`);

    // A prefixed thumbnail (a TIFF's or PDF's page)
    const tif = 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/66/Caine.tif';
    assert.equal(thumbnailUrl(`${tif}/lossless-page1-200px-Caine.tif.png`), `${tif}/lossless-page1-250px-Caine.tif.png`);
    assert.equal(thumbnailUrl(`${tif}/page1-330px-Caine.tif.jpg`), `${tif}/page1-330px-Caine.tif.jpg`);

    // Not thumbnails - an original image, another site, and no cover
    const original = 'https://upload.wikimedia.org/wikipedia/en/f/f0/Film_poster.jpg?utm_source=x';
    assert.equal(thumbnailUrl(original), original);
    assert.equal(thumbnailUrl('https://example.com/thumb/a/200px-b.jpg'), 'https://example.com/thumb/a/200px-b.jpg');
    assert.equal(thumbnailUrl(null), null);
});


test('articleBook, defaults', () => {
    assert.deepEqual(articleBook({'title': 'Moon'}), {
        'source': 'wikipedia',
        'id': 'Moon',
        'title': 'Moon',
        'author': 'Wikipedia',
        'description': '',
        'cover': null,
        'voice': 'michael'
    });
});


test('todaysArticles', async () => {
    const feed = {
        'tfa': feedPage('Featured One', {'description': 'The featured article', 'thumbnail': 'https://example.com/f.jpg'}),
        'mostread': {
            'articles': [
                feedPage('Popular Two'),
                feedPage('Featured One'),
                feedPage('Special:Search', {'namespace': -1}),
                feedPage('No Canonical', {'canonical': false}),
                null,
                feedPage('Popular Three', {'description': 'A third', 'thumbnail': 'https://example.com/3.jpg'})
            ]
        }
    };
    let articles;
    const calls = await withFetch(
        () => jsonResponse(feed),
        async () => {
            articles = await todaysArticles(new Date(2026, 0, 5, 12));
        }
    );
    assert.deepEqual(calls, [['https://en.wikipedia.org/api/rest_v1/feed/featured/2026/01/05', requestOptions]]);
    assert.deepEqual(articles, [
        articleBook({'title': 'Featured One', 'description': 'The featured article', 'cover': 'https://example.com/f.jpg'}),
        articleBook({'title': 'Popular Two'}),
        articleBook({'title': 'Popular Three', 'description': 'A third', 'cover': 'https://example.com/3.jpg'})
    ]);
});


test('todaysArticles, default date', async () => {
    const calls = await withFetch(
        () => jsonResponse({}),
        async () => {
            assert.deepEqual(await todaysArticles(), []);
        }
    );
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /^https:\/\/en\.wikipedia\.org\/api\/rest_v1\/feed\/featured\/\d{4}\/\d{2}\/\d{2}$/);
});


test('todaysArticles, yesterday', async () => {
    // Today's feed isn't published yet - yesterday's is used
    let articles;
    const calls = await withFetch(
        (url) => (url.endsWith('/2026/11/01') ? jsonResponse({}, 404) : jsonResponse({'tfa': feedPage('Yesterday')})),
        async () => {
            articles = await todaysArticles(new Date(2026, 10, 1, 12));
        }
    );
    assert.deepEqual(calls.map(([url]) => url), [
        'https://en.wikipedia.org/api/rest_v1/feed/featured/2026/11/01',
        'https://en.wikipedia.org/api/rest_v1/feed/featured/2026/10/31'
    ]);
    assert.deepEqual(articles, [articleBook({'title': 'Yesterday'})]);
});


test('todaysArticles, yesterday after a daylight saving change', async () => {
    // Just after midnight following the 23-hour day that starts daylight saving time, 24 hours ago is two days ago (the
    // file's time zone is America/Los_Angeles - set above)
    const calls = await withFetch(
        (url) => jsonResponse({}, url.endsWith('/2026/03/09') ? 404 : 200),
        async () => {
            assert.deepEqual(await todaysArticles(new Date(2026, 2, 9, 0, 30)), []);
        }
    );
    assert.deepEqual(calls.map(([url]) => url), [
        'https://en.wikipedia.org/api/rest_v1/feed/featured/2026/03/09',
        'https://en.wikipedia.org/api/rest_v1/feed/featured/2026/03/08'
    ]);
});


test('todaysArticles, error', async () => {
    const calls = await withFetch(
        (url) => jsonResponse({}, url.endsWith('/2026/03/10') ? 404 : 500),
        async () => {
            await assert.rejects(todaysArticles(new Date(2026, 2, 10, 12)), {
                'message': 'Wikipedia couldn\'t be reached (error 500) - try again later.'
            });
        }
    );
    assert.equal(calls.length, 2);
});


test('todaysArticles, offline', async () => {
    await withFetch(
        () => {
            throw new TypeError('Failed to fetch');
        },
        async () => {
            await assert.rejects(todaysArticles(new Date(2026, 2, 10, 12)), {
                'message': 'Couldn\'t reach Wikipedia - check your connection and try again.'
            });
        }
    );
});


test('searchArticles', async () => {
    const data = {
        'continue': {'gsroffset': 24, 'continue': 'gsroffset||'},
        'query': {
            'pages': [
                {'pageid': 2, 'title': 'Moon landing', 'index': 2, 'description': 'Arrival on the Moon'},
                {'pageid': 1, 'title': 'Moon', 'index': 1, 'thumbnail': {'source': 'https://example.com/moon.jpg'}}
            ]
        }
    };
    let result;
    const calls = await withFetch(
        () => jsonResponse(data),
        async () => {
            result = await searchArticles('moon');
        }
    );
    assert.equal(calls.length, 1);
    const [[url, options]] = calls;
    assert.deepEqual(options, requestOptions);
    const parsed = new URL(url);
    assert.equal(`${parsed.origin}${parsed.pathname}`, 'https://en.wikipedia.org/w/api.php');
    assert.deepEqual(Object.fromEntries(parsed.searchParams), {
        'action': 'query',
        'generator': 'search',
        'gsrsearch': 'moon',
        'gsrnamespace': '0',
        'gsrlimit': '24',
        'gsroffset': '0',
        'prop': 'description|pageimages',
        'piprop': 'thumbnail',
        'pithumbsize': '330',
        'format': 'json',
        'formatversion': '2',
        'origin': '*'
    });
    assert.deepEqual(result, {
        'books': [
            articleBook({'title': 'Moon', 'cover': 'https://example.com/moon.jpg'}),
            articleBook({'title': 'Moon landing', 'description': 'Arrival on the Moon'})
        ],
        'next': 24
    });
});


test('searchArticles, last page', async () => {
    let result;
    const calls = await withFetch(
        () => jsonResponse({'query': {'pages': [{'title': 'Moon', 'index': 49}]}}),
        async () => {
            result = await searchArticles('moon', 48, 12);
        }
    );
    const params = new URL(calls[0][0]).searchParams;
    assert.equal(params.get('gsroffset'), '48');
    assert.equal(params.get('gsrlimit'), '12');
    assert.deepEqual(result, {'books': [articleBook({'title': 'Moon'})], 'next': null});
});


test('searchArticles, no results', async () => {
    await withFetch(
        () => jsonResponse({'batchcomplete': true}),
        async () => {
            assert.deepEqual(await searchArticles('xyzzy'), {'books': [], 'next': null});
        }
    );
});


test('prepareArticle', () => {
    const extract = [
        'The Moon is   Earth\'s only natural satellite.',
        '',
        'It orbits at about 384,400 km.',
        '',
        '== Name and etymology ==',
        'The usual English proper name is "Moon".',
        '',
        '== Natural history ==',
        '',
        '=== Formation ===',
        'The Moon formed 4.51 billion years ago.',
        '=== Empty subsection ===',
        '',
        '== Why the Moon? ==',
        'Because it is there.',
        '== See also ==',
        'Lunar phase',
        '=== Lists ===',
        'List of moons',
        '== References ==',
        '== Further reading ==',
        'A book.'
    ].join('\n');
    const result = prepareArticle('Moon', extract);
    assert.deepEqual(result, {
        'text': [
            'Moon.',
            'The Moon is Earth\'s only natural satellite.',
            'It orbits at about 384,400 km.',
            'Name and etymology.',
            'The usual English proper name is "Moon".',
            'Natural history.',
            'Formation.',
            'The Moon formed 4.51 billion years ago.',
            'Why the Moon?',
            'Because it is there.'
        ].join('\n\n'),
        'chapters': [
            {'title': 'Moon', 'char': 0, 'level': 1},
            {'title': 'Name and etymology', 'char': 84, 'level': 1},
            {'title': 'Natural history', 'char': 147, 'level': 1},
            {'title': 'Formation', 'char': 165, 'level': 2},
            {'title': 'Why the Moon?', 'char': 218, 'level': 1}
        ],
        'title': 'Moon',
        'author': 'Wikipedia'
    });
    for (const chapter of result.chapters) {
        assert.ok(result.text.startsWith(chapter.title, chapter.char));
    }
});


test('prepareArticle, title with punctuation', () => {
    assert.deepEqual(prepareArticle('Who Framed Roger Rabbit?', 'A film.\n== Plot ==\n'), {
        'text': 'Who Framed Roger Rabbit?\n\nA film.',
        'chapters': [{'title': 'Who Framed Roger Rabbit?', 'char': 0, 'level': 1}],
        'title': 'Who Framed Roger Rabbit?',
        'author': 'Wikipedia'
    });
});


test('wikipedia source, load', async () => {
    const extract = 'Paris is the capital of France.\n\n== History ==\nParis was founded long ago.';
    let result;
    const calls = await withFetch(
        () => jsonResponse({'query': {'pages': [{'pageid': 1, 'title': 'Paris', extract}]}}),
        async () => {
            result = await source.load(articleBook({'title': 'Paris, France'}));
        }
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1], requestOptions);
    assert.deepEqual(Object.fromEntries(new URL(calls[0][0]).searchParams), {
        'action': 'query',
        'prop': 'extracts',
        'explaintext': '1',
        'exsectionformat': 'wiki',
        'redirects': '1',
        'titles': 'Paris, France',
        'format': 'json',
        'formatversion': '2',
        'origin': '*'
    });
    assert.deepEqual(result, prepareArticle('Paris', extract));
});


test('wikipedia source, load missing', async () => {
    const message = 'This article isn\'t on Wikipedia.';
    for (const data of [
        {},
        {'query': {}},
        {'query': {'pages': []}},
        {'query': {'pages': [{'title': 'Nowhere', 'missing': true}]}},
        {'query': {'pages': [{'title': 'Nowhere', 'extract': ''}]}}
    ]) {
        await withFetch(
            () => jsonResponse(data),
            async () => {
                await assert.rejects(source.load(articleBook({'title': 'Nowhere'})), {message});
            }
        );
    }
});


test('wikipedia source, load error', async () => {
    await withFetch(
        () => jsonResponse({}, 429),
        async () => {
            await assert.rejects(source.load(articleBook({'title': 'Paris'})), {
                'message': 'Wikipedia couldn\'t be reached (error 429) - try again later.'
            });
        }
    );
});
