// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

// Build the book catalog, data/catalog.json - every Standard Ebooks book; Project Gutenberg's books: the most popular
// first, whatever their genres, then balanced by genre - each genre's share of the catalog by the square root of its
// popularity (its candidates' downloads), at least genreFloor books, filled with its most-downloaded books; and
// Wikisource's proofread works that the others don't have. Each Gutenberg book's plain text is in the GITenberg mirror on
// GitHub, and each Gutenberg and Wikisource text passes the quality rules (tools/quality.js). The app fetches texts from
// their sources with CORS at play time, so the catalog holds only metadata and where each book's text is - and the
// Standard Ebooks books' covers, which that site serves only to its own pages (covers/standardebooks/, beside the
// catalog).
//
// The catalog is sticky: a rebuild keeps the catalog's books (the output file's) - unless their source no longer has
// them, or a Gutenberg book is a new Standard Ebooks book's edition - with their genres and narrators (their details -
// titles, descriptions, covers - their sources' current ones), and adds the sources' new books. Gutenberg's books are
// chosen again only to fill the catalog to --books. --fresh builds it anew. A rebuild that would drop more than a few of
// a source's books fails instead (the source has more likely changed than its books), unless --allow-drops.
//
// node tools/catalog.js [--books <count>] [--popular <count>] [--gutenberg <count>] [--standardebooks <count>]
//                       [--wikisource <count>] [--max-age <days>] [--page-max-age <days>] [--cache-only] [--fresh]
//                       [--allow-drops] [--voice-model <model>] [-o <file>]
//
//   --books <count>           the catalog's size - its Standard Ebooks books and the Gutenberg books (default 5000;
//                             Wikisource's books are more)
//   --popular <count>         the top Gutenberg candidates (by downloads) chosen first, whatever their genres (default
//                             1000)
//   --gutenberg <count>       the number of top Gutenberg books (by downloads) whose genres are decided - the candidates
//                             (default 16000 - deep enough for the smaller genres' notable books)
//   --standardebooks <count>  only the most popular Standard Ebooks books (default all)
//   --wikisource <count>      only the first Wikisource candidates (default all - 0 for none)
//   --max-age <days>          refetch Gutenberg's catalog, the Standard Ebooks listing pages, Wikisource's candidates,
//                             and Wikipedia's page views older than this (default 30)
//   --page-max-age <days>     refetch Standard Ebooks book pages and Wikisource pages older than this (default 365 -
//                             they rarely change)
//   --cache-only              no network requests - build from the cache alone (uncached pages and texts are left out)
//   --fresh                   build the catalog anew - not from the output file's books
//   --allow-drops             write the catalog even if it drops many of a source's books
//   --voice-model <model>     the Ollama decision model that casts each book's narrator and chooses its genres (default
//                             tools/decide.js's)
//   -o <file>                 the output file (default data/catalog.json)
//
// Each book's narrator - its voice - and its genres are chosen by a local Ollama decision model (tools/voicecast.js,
// tools/genres.js; Ollama must be running, with the model pulled) - only the new books' (the catalog's books keep theirs).
// Gutenberg's books come from its catalog (rdf-files.tar.bz2 - tools/gutenbergrdf.js), and their GITenberg repositories
// from the gitberg project's published list. Wikisource's candidates come from Wikidata (its English Wikisource pages
// badged proofread or validated, editions of a work with an English Wikipedia article), and are read as the app reads
// them (lib/sources/wikisource.js); their descriptions are their Wikipedia articles' introductions, and their ranks
// their Wikipedia articles' views. Everything fetched is cached under cache/catalog/, so a rerun is fast and an
// interrupted build resumes; requests are throttled per site (Standard Ebooks about 2 a second) and retried with backoff.

import {bookGenres, genreNames} from './genres.js';
import {cacheDir, decisionModel, readJSONCache, root, writeFileAtomic} from './decide.js';
import {
    copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync
} from 'node:fs';
import {decodeText, prepareText} from '../lib/gutenberg.js';
import {dirname, join} from 'node:path';
import {errorMissing, readWork} from '../lib/sources/wikisource.js';
import {gunzipSync, gzipSync} from 'node:zlib';
import {qualityVersion, textQuality} from './quality.js';
import {JSDOM} from 'jsdom';
import {Readable} from 'node:stream';
import {castBooks} from './voicecast.js';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {normalizeText} from '../lib/catalog.js';
import {pipeline} from 'node:stream/promises';
import process from 'node:process';
import {readArchive} from './gutenbergrdf.js';


const userAgent = 'picoshelf-catalog/1.0 (+https://github.com/craigahobbs/picoshelf)';

const seURL = 'https://standardebooks.org';
const gutenbergCatalogURL = 'https://www.gutenberg.org/cache/epub/feeds/rdf-files.tar.bz2';
const gitenbergListURL = 'https://raw.githubusercontent.com/gitenberg-dev/gitberg/master/gitenberg/data/GITenberg_repo_list.tsv';
const gitenbergRawURL = 'https://raw.githubusercontent.com/GITenberg/';
const wikisourceURL = 'https://en.wikisource.org/wiki/';
const wikisourceAPI = 'https://en.wikisource.org/w/api.php';
const wikipediaURL = 'https://en.wikipedia.org/wiki/';
const wikipediaAPI = 'https://en.wikipedia.org/w/api.php';
const wikidataQueryURL = 'https://query.wikidata.org/sparql';
const commonsFileURL = 'https://commons.wikimedia.org/wiki/Special:FilePath/';

// The minimum milliseconds between requests to a host
const hostIntervals = {
    'standardebooks.org': 500,
    'www.gutenberg.org': 1000,
    'raw.githubusercontent.com': 100,
    'en.wikisource.org': 150,
    'en.wikipedia.org': 150,
    'query.wikidata.org': 1000
};

// The smallest genre's books, and the texts checked at once (GITenberg's raw files, throttled as above)
const genreFloor = 40;
const textConcurrency = 8;

// The catalog's sources
const sources = {
    'standardebooks': {
        'name': 'Standard Ebooks',
        'url': seURL,
        'description': 'Carefully edited, beautifully typeset public-domain classics, freely available.'
    },
    'gutenberg': {
        'name': 'Project Gutenberg',
        'url': 'https://www.gutenberg.org',
        'description': 'The oldest digital library - tens of thousands of free public-domain books, read from its GITenberg mirror.'
    },
    'wikisource': {
        'name': 'Wikisource',
        'url': 'https://en.wikisource.org',
        'description': 'The free library - public-domain texts transcribed by volunteers and proofread against their scans.'
    }
};

// Description and subject limits
const descriptionLength = 600;
const subjectCount = 8;


// Parse the command line
export function parseArgs(args) {
    const options = {
        'books': 5000, 'popular': 1000, 'gutenberg': 16000, 'standardebooks': Infinity, 'wikisource': Infinity, 'maxAge': 30,
        'pageMaxAge': 365, 'cacheOnly': false, 'fresh': false, 'allowDrops': false,
        'output': join(root, 'data', 'catalog.json'), 'voiceModel': decisionModel
    };
    for (let ix = 0; ix < args.length; ix++) {
        const arg = args[ix];
        if (arg === '--books') {
            options.books = Number(args[++ix]);
        } else if (arg === '--popular') {
            options.popular = Number(args[++ix]);
        } else if (arg === '--gutenberg') {
            options.gutenberg = Number(args[++ix]);
        } else if (arg === '--standardebooks') {
            options.standardebooks = Number(args[++ix]);
        } else if (arg === '--wikisource') {
            options.wikisource = Number(args[++ix]);
        } else if (arg === '--fresh') {
            options.fresh = true;
        } else if (arg === '--allow-drops') {
            options.allowDrops = true;
        } else if (arg === '--max-age') {
            options.maxAge = Number(args[++ix]);
        } else if (arg === '--page-max-age') {
            options.pageMaxAge = Number(args[++ix]);
        } else if (arg === '--cache-only') {
            options.cacheOnly = true;
        } else if (arg === '--voice-model') {
            options.voiceModel = args[++ix];
        } else if (arg === '-o') {
            options.output = args[++ix];
        } else {
            throw new Error(`Unknown argument "${arg}"`);
        }
    }
    for (const name of ['books', 'popular', 'gutenberg', 'standardebooks', 'wikisource', 'maxAge', 'pageMaxAge']) {
        if (Number.isNaN(options[name]) || options[name] < 0) {
            throw new Error(`Invalid ${name} "${options[name]}"`);
        }
    }
    return options;
}


//
// Logging
//


const startTime = Date.now();

// The builder's output and waits - the tests replace them (mock.method)
export const services = {
    // Write output text
    write(text) {
        process.stdout.write(text);
    },

    // Sleep for milliseconds
    sleep(milliseconds) {
        return new Promise((resolve) => {
            setTimeout(resolve, milliseconds);
        });
    }
};


// Write a progress line with the elapsed time
export function log(message) {
    const seconds = Math.round((Date.now() - startTime) / 1000);
    services.write(`[${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}] ${message}\n`);
}


//
// Fetching - throttled per host, retried with backoff
//


const hostNextTimes = new Map();

// Wait for a host's turn
async function throttle(url) {
    const {host} = new URL(url);
    const now = Date.now();
    const nextTime = Math.max(now, hostNextTimes.get(host) ?? 0);
    hostNextTimes.set(host, nextTime + (hostIntervals[host] ?? 500));
    if (nextTime > now) {
        await services.sleep(nextTime - now);
    }
}


// Fetch a URL - network errors, timeouts, 429s, and 5xx responses are retried with exponential backoff (or the
// response's Retry-After)
export async function fetchRetry(url, {method = 'GET', headers = {}, timeout = 60000, attempts = 6} = {}) {
    // (Not "for (let attempt = 1; ; attempt++)" - V8's coverage counts that loop's unreachable end as an uncovered branch)
    let attempt = 1;
    for (;; attempt++) {
        await throttle(url);
        let retryAfter = 2 ** attempt;
        try {
            const response = await fetch(url, {
                method,
                'headers': {'User-Agent': userAgent, ...headers},
                'signal': AbortSignal.timeout(timeout)
            });
            if (response.status !== 429 && response.status < 500) {
                return response;
            }
            await response.body?.cancel();
            retryAfter = Math.max(retryAfter, Number(response.headers.get('Retry-After')) || 0);
            if (attempt >= attempts) {
                throw new Error(`${url}: error ${response.status}`);
            }
            log(`  ${url}: error ${response.status} - retrying in ${retryAfter} s`);
        } catch (error) {
            if (attempt >= attempts || error.message.startsWith(url)) {
                throw error;
            }
            log(`  ${url}: ${error.cause?.code ?? error.name} - retrying in ${retryAfter} s`);
        }
        await services.sleep(retryAfter * 1000);
    }
}


// Fetch a URL's text, cached in a file under cache/catalog/ - null for a 404 (cached as well, for at most missingMaxAge
// days - a page missing for a while shouldn't keep its book out for a year). Cached files older than options.maxAge days
// are refetched (Infinity keeps them forever). With options.cacheOnly (--cache-only), any cached
// file is used and an uncached URL is null. A response check(text) rejects (an error message - an API's error) isn't
// cached, and throws. A body that fails to read (a timeout, a dropped connection) is fetched again, up to bodyAttempts
// times.
const bodyAttempts = 3;
const missingMaxAge = 30;
export async function fetchCached(url, cacheName, {maxAge, cacheOnly}, timeout = 60000, check = () => null) {
    const cachePath = join(cacheDir, cacheName);
    const missingPath = `${cachePath}.404`;
    for (const [path, pathMaxAge] of [[cachePath, maxAge], [missingPath, Math.min(maxAge, missingMaxAge)]]) {
        if (existsSync(path) && (cacheOnly || (Date.now() - statSync(path).mtimeMs) < pathMaxAge * 86400000)) {
            return path === cachePath ? readFileSync(path, 'utf-8') : null;
        }
    }
    if (cacheOnly) {
        return null;
    }
    let text;
    for (let attempt = 1; text === undefined; attempt++) {
        const response = await fetchRetry(url, {timeout});
        if (response.status === 404) {
            await response.body?.cancel();
            writeFileAtomic(missingPath, '');
            return null;
        }
        if (!response.ok) {
            throw new Error(`${url}: error ${response.status}`);
        }
        try {
            text = await response.text();
        } catch (error) {
            if (attempt >= bodyAttempts) {
                throw new Error(`${url}: ${error.cause?.code ?? error.name}`, {'cause': error});
            }
            log(`  ${url}: ${error.cause?.code ?? error.name} reading - fetching again`);
        }
    }
    const error = check(text);
    if (error !== null) {
        throw new Error(`${url}: ${error}`);
    }
    writeFileAtomic(cachePath, text);
    return text;
}


// Fetch a URL to a file under the cache directory - its path, refetched as fetchCached's files are (null if it isn't
// cached with options.cacheOnly)
export async function fetchFile(url, cacheName, {maxAge, cacheOnly}, timeout) {
    const cachePath = join(cacheDir, cacheName);
    if (existsSync(cachePath) && (cacheOnly || (Date.now() - statSync(cachePath).mtimeMs) < maxAge * 86400000)) {
        return cachePath;
    }
    if (cacheOnly) {
        return null;
    }
    const response = await fetchRetry(url, {timeout});
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`${url}: error ${response.status}`);
    }
    mkdirSync(dirname(cachePath), {'recursive': true});
    await pipeline(Readable.fromWeb(response.body), createWriteStream(`${cachePath}.tmp`));
    renameSync(`${cachePath}.tmp`, cachePath);
    return cachePath;
}


// Parse HTML into a document - with one window's DOMParser (a JSDOM window per page holds gigabytes over a crawl); the
// app's code (lib/sources/wikisource.js) parses with the global DOMParser - a browser's, here jsdom's
const jsdomWindow = new JSDOM('').window;
const domParser = new jsdomWindow.DOMParser();
globalThis.DOMParser ??= jsdomWindow.DOMParser;
export function parseHTML(html) {
    return domParser.parseFromString(html, 'text/html');
}


//
// Text helpers
//


// Collapse whitespace
export function collapseSpace(text) {
    return text.replace(/\s+/g, ' ').trim();
}


// A description trimmed to at most descriptionLength characters, at a sentence end if there is one past a third of
// the limit, else at a word break with an ellipsis
export function trimDescription(text) {
    const description = collapseSpace(text);
    if (description.length <= descriptionLength) {
        return description;
    }
    const head = description.slice(0, descriptionLength + 1);
    const sentenceEnd = Math.max(...[...head.matchAll(/[.!?][”"’)]?(?=\s)/g)].map((match) => match.index + match[0].length));
    if (sentenceEnd > descriptionLength / 3) {
        return head.slice(0, sentenceEnd);
    }
    return `${head.slice(0, head.lastIndexOf(' ')).replace(/[\s,;:—–-]+$/, '')}…`;
}


// A subject list - cleaned, deduplicated (normalized), at most subjectCount
export function uniqueSubjects(subjects) {
    const seen = new Set();
    const result = [];
    for (const subject of subjects.map(collapseSpace)) {
        const key = normalizeText(subject);
        if (key !== '' && !seen.has(key) && result.length < subjectCount) {
            seen.add(key);
            result.push(subject);
        }
    }
    return result;
}


// A key for matching the same work across sources - the normalized title without a leading article or word breaks
// ("The Case-Book of Sherlock Holmes" matches "The Casebook of Sherlock Holmes")
export function titleKey(title) {
    return normalizeText(title).replace(/^(?:the|a|an) /, '').replace(/ /g, '');
}


// Is a Gutenberg book's title (with its subtitle) a Standard Ebooks title's work - the same title key, or its words beginning
// with the Standard Ebooks title's ("The Adventures of Tom Sawyer, Complete", "The Odyssey of Homer", "Walden, and On
// the Duty of Civil Disobedience"; not "Dracula's Guest" - a word, not a prefix)
export function isSameWork(workTitle, seTitle) {
    const words = (title) => normalizeText(title).replace(/^(?:the|a|an) /, '');
    const workWords = words(workTitle);
    const seWords = words(seTitle);
    return titleKey(workTitle) === titleKey(seTitle) || workWords.startsWith(`${seWords} `);
}


// The surname keys of a display author list ('Mary Shelley, Percy Bysshe Shelley') - each name's last word, first
// four letters, so spelling variants of transliterated names match (Dostoevsky, Dostoyevsky); anonymous is ''
export function surnameKeys(author) {
    const keys = author.split(/\s*,\s*/).map((name) => normalizeText(name).split(' ').pop().slice(0, 4)).filter((key) => key !== '');
    return keys.length > 0 ? keys : [''];
}


//
// Standard Ebooks
//


// A Standard Ebooks book id - the book's path on the site
const seIdPattern = /^\/ebooks(\/[a-z0-9][a-z0-9_-]*){2,4}$/;


// Every Standard Ebooks book, by popularity - from the catalog listing pages and each book's page
export async function standardEbooks(options) {
    // The listing pages, in popularity order
    const listed = [];
    const listedIds = new Set();
    for (let page = 1; listed.length < options.standardebooks; page++) {
        const url = `${seURL}/ebooks?sort=popularity&per-page=48&page=${page}`;
        const html = await fetchCached(url, `standardebooks/list-${page}.html`, options);
        if (html === null) {
            break;
        }
        const doc = parseHTML(html);

        // A page past the end shows the last page
        const nav = doc.querySelector('nav.pagination');
        const currentPage = nav?.querySelector('a[aria-current="page"]')?.textContent.trim() ?? '1';
        if (currentPage !== String(page)) {
            break;
        }
        for (const item of doc.querySelectorAll('li[typeof="schema:Book"]')) {
            const id = item.getAttribute('about') ?? '';
            if (!seIdPattern.test(id) || listedIds.has(id) || listed.length >= options.standardebooks) {
                continue;
            }
            listedIds.add(id);
            const coverSrc = item.querySelector('img')?.getAttribute('src');
            listed.push({
                id,
                'title': collapseSpace(item.querySelector('p:not(.author) [property="schema:name"]')?.textContent ?? ''),
                'authors': [...item.querySelectorAll('p.author [property="schema:name"]')].map((span) => collapseSpace(span.textContent)),
                'cover': coverSrc ? new URL(coverSrc, seURL).href : null
            });
        }
        log(`Standard Ebooks: listing page ${page} - ${listed.length} books`);
        if (!nav?.querySelector('a[rel="next"][href]')) {
            break;
        }
    }

    // Each book's page
    const books = [];
    let missing = 0;
    for (const [index, item] of listed.entries()) {
        const cacheName = `standardebooks/book${item.id.slice('/ebooks'.length).replace(/\//g, '_')}.html`;
        const html = await fetchCached(`${seURL}${item.id}`, cacheName, {...options, 'maxAge': options.pageMaxAge});
        const book = html === null ? null : standardEbook(item, parseHTML(html));
        if (book === null) {
            log(`  Standard Ebooks: ${item.id} - no book page or single-page text`);
            missing++;
        } else {
            book.rank = books.length + 1;
            books.push(book);
        }
        if ((index + 1) % 100 === 0) {
            log(`Standard Ebooks: ${index + 1} of ${listed.length} book pages`);
        }
    }
    log(`Standard Ebooks: ${books.length} books (${missing} without a book page or single-page text)`);
    return books;
}


// A Standard Ebooks catalog book from its listing item and book page, or null if it can't be read online - the app
// reads the book's single-page text (its downloads lead to a "thank you" page first, with a short-lived link)
export function standardEbook(item, doc) {
    const article = doc.querySelector('article[typeof="schema:Book"]') ?? doc;
    const meta = (property) => article.querySelector(`meta[property="schema:${property}"]`)?.getAttribute('content') ?? null;

    // The single-page text
    const textHref = [...doc.querySelectorAll('a[href]')].map((link) => link.getAttribute('href')).
        find((href) => href.endsWith('/text/single-page'));
    if (!textHref) {
        return null;
    }

    // Title, subtitle, and authors - the book page's, falling back to the listing's
    const hgroup = article.querySelector('hgroup');
    const title = collapseSpace(hgroup?.querySelector('h1')?.textContent ?? '') || item.title;
    const subtitle = collapseSpace(hgroup?.querySelector('[property="schema:alternativeHeadline"]')?.textContent ?? '');
    const pageAuthors = [...(hgroup?.querySelectorAll('[property="schema:author"] [property="schema:name"]') ?? [])]
        .map((span) => collapseSpace(span.textContent));
    const authors = (pageAuthors.length > 0 ? pageAuthors : item.authors).filter((name) => name !== '');

    // The short blurb, else the long description's first paragraph
    const description = meta('abstract') ?? article.querySelector('[property="schema:description"] p')?.textContent ?? '';
    const words = Number(meta('wordCount'));
    return {
        'source': 'standardebooks',
        'id': item.id,
        title,
        ...(subtitle === '' ? {} : {subtitle}),
        'author': authors.join(', '),
        'description': trimDescription(description),
        'subjects': uniqueSubjects([...article.querySelectorAll('ul.tags a')].map((link) => link.textContent)),
        'language': (meta('inLanguage') ?? 'en').split('-')[0],
        'cover': item.cover,
        'rank': 0,
        'words': words > 0 ? words : null,
        'text': {'url': new URL(textHref, seURL).href, 'format': 'xhtml'}
    };
}


// Save the Standard Ebooks books' covers beside the catalog (covers/standardebooks/<book>.jpg - the site serves its
// covers only to its own pages, so the app can't show them from there): each book's cover the saved file's path,
// relative to the catalog (null if it couldn't be fetched). Each cover is fetched once (its URL names its version) - the
// 1x JPEG, 242 x 363, the size of Gutenberg's covers. The covers no book uses are removed once the catalog is written
// (pruneCovers).
const coversPath = 'covers/standardebooks/';
export async function saveCovers(books, options) {
    const coversDir = join(dirname(options.output), coversPath);
    mkdirSync(coversDir, {'recursive': true});
    let saved = 0;
    let missing = 0;
    for (const book of books) {
        const url = book.cover?.replace(/\/cover@2x\.jpg$/, '/cover.jpg') ?? null;
        let path = null;
        if (url !== null && /^https:\/\//.test(url)) {
            const cacheName = `standardebooks/covers/${createHash('sha256').update(url).digest('hex').slice(0, 24)}.jpg`;
            try {
                path = await fetchFile(url, cacheName, {...options, 'maxAge': Infinity});
            } catch (error) {
                log(`  Standard Ebooks: ${book.id} - no cover (${error.message})`);
            }
        }
        if (path === null) {
            missing++;
            book.cover = null;
            continue;
        }
        const name = `${book.id.slice('/ebooks/'.length).replaceAll('/', '_')}.jpg`;
        const coverPath = join(coversDir, name);
        if (!existsSync(coverPath) || !readFileSync(coverPath).equals(readFileSync(path))) {
            copyFileSync(path, coverPath);
        }
        saved++;
        book.cover = `${coversPath}${name}`;
    }
    log(`Standard Ebooks: ${saved} covers (${missing} without one)`);
}


// Remove the saved covers (saveCovers) that no catalog book uses
export function pruneCovers(books, options) {
    const coversDir = join(dirname(options.output), coversPath);
    const used = new Set(books.map((book) => book.cover).filter((cover) => cover?.startsWith(coversPath)).
        map((cover) => cover.slice(coversPath.length)));
    for (const name of readdirSync(coversDir).filter((file) => !used.has(file))) {
        unlinkSync(join(coversDir, name));
    }
}


//
// Project Gutenberg
//


// Project Gutenberg's English texts that aren't under copyright, most downloaded first - from its catalog
// (rdf-files.tar.bz2, read by tools/gutenbergrdf.js as Gutendex-style results), refetched after options.maxAge days
export async function gutenbergRecords(options) {
    const archivePath = await fetchFile(gutenbergCatalogURL, 'gutenberg/rdf-files.tar.bz2', options, 600000);
    if (archivePath === null) {
        log('Gutenberg: no cached catalog');
        return [];
    }
    const records = (await readArchive(archivePath)).filter((record) => record.media_type === 'Text' && record.languages.includes('en') &&
        record.copyright !== true && Object.keys(record.formats).some((type) => type.startsWith('text/plain')));
    records.sort((first, second) => (second.download_count - first.download_count) || (first.id - second.id));
    log(`Gutenberg: ${records.length} English texts in its catalog`);
    return records;
}


// A Gutendex title as a title and subtitle - one line, split at the first colon, semicolon, or dash outside
// parentheses, without a generic subtitle ("A Novel", "Complete"), and a long subtitle shortened. Some of Gutenberg's
// titles keep their library record's subfield codes ("Saved at sea : $b a lighthouse story", "... $c By Wm. C. Taylor.",
// "... $v Volume 3") - a subtitle's code is dropped, a credit's with its text, and a volume's made a comma.
const subtitleLength = 100;
export function gutenbergTitle(recordTitle) {
    const rawTitle = recordTitle.replace(/\s*\$c\s[^]*$/, '').replace(/\s*\$v\s+/g, ', ').replace(/\$[a-z]\s+/g, '');
    const oneLine = rawTitle.replace(/\s*[\r\n]+\s*/g, (match, offset) => (/[;:,]$/.test(rawTitle.slice(0, offset)) ? ' ' : ': ')).trim();
    const separator = [...oneLine.matchAll(/\s*(?:[:;]|\s[—–]\s|\s-{1,2}\s|—|--)\s*/g)].find((match) => {
        const prefix = oneLine.slice(0, match.index);
        return match.index >= 3 && prefix.split('(').length === prefix.split(')').length;
    });
    if (!separator) {
        return {'title': titleCase(oneLine), 'subtitle': ''};
    }
    const title = oneLine.slice(0, separator.index).replace(/[,.]$/, '');
    let subtitle = oneLine.slice(separator.index + separator[0].length).trim();
    if (/^(?:(?:a|an)\s+(?:novel|romance|tale|story|play|poem)|complete)\.?$/i.test(subtitle)) {
        subtitle = '';
    } else if (subtitle.length > subtitleLength) {
        subtitle = `${subtitle.slice(0, subtitle.lastIndexOf(' ', subtitleLength)).replace(/[\s,;:—–-]+$/, '')}…`;
    }
    return {'title': titleCase(title), 'subtitle': titleCase(subtitle)};
}


// Title-case a title in sentence case or lowercase ("The three musketeers" is "The Three Musketeers", "or, the modern
// prometheus" is "Or, the Modern Prometheus") - a title with mostly capitalized words is left as it is
const smallWords = new Set([
    'a', 'an', 'and', 'as', 'at', 'but', 'by', 'de', 'du', 'for', 'from', 'in', 'into', 'la', 'le', 'nor', 'of', 'on', 'or',
    'the', 'to', 'van', 'von', 'with'
]);
export function titleCase(text) {
    const capitalize = (word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
    const words = text.split(' ');
    const isSmall = (word) => smallWords.has(word.replace(/\W/g, '')) || /^d['’]/.test(word);
    const majorWords = words.slice(1).filter((word) => /^[a-zA-Z]/.test(word) && !isSmall(word));
    const lowerCount = majorWords.filter((word) => /^[a-z]/.test(word)).length;
    if (lowerCount === 0 || lowerCount < majorWords.length - lowerCount) {
        return capitalize(text);
    }
    return words.map((word, index) => (index > 0 && isSmall(word) ? word : capitalize(word))).join(' ');
}


// A Gutendex author name ('Last, First (Full Names), suffix') in display order ('First Last')
const epithetRegex = /^(?:Emperor|Empress|King|Queen|Saint|St\.|Pope|Prince|Princess|Duke|Earl|Lord|Lady|Baron|Count|Countess)\b/;
export function gutenbergAuthor(name) {
    const parts = name.replace(/\s*\([^)]*\)/g, '').split(/\s*,\s*/).filter((part) => part !== '');
    if (parts.length < 2) {
        return parts.join('');
    }
    // An epithet ('Marcus Aurelius, Emperor of Rome') isn't a first name
    if (epithetRegex.test(parts[1])) {
        return parts[0];
    }
    // A lowercase particle ('Augustine, of Hippo, Saint') follows the name
    if (/^[a-z]/.test(parts[1])) {
        return `${parts[0]} ${parts[1]}`;
    }
    const suffix = parts.slice(2).find((part) => /^(?:Jr\.?|Sr\.?|[IVX]+)$/.test(part));
    return `${parts[1]} ${parts[0]}${suffix ? ` ${suffix}` : ''}`;
}


// A Gutendex summary as a description - without the "(This is an automatically generated summary.)" note, and
// without the leading '"Title" by Author is' phrase (the title and author are shown with it)
export function gutenbergDescription(summary) {
    let description = collapseSpace(summary).replace(/\s*\(This is an automatically generated summary\.?\)\s*$/i, '');
    const match = description.match(/^["“][^"”]{1,300}["”],?\s+(?:\([^)]{0,100}\)\s+)?(?:by\s+.{1,200}?\s+)?(?:is|are)\s+(an?|the)\s+(\S)/);
    if (match) {
        description = `${match[1].charAt(0).toUpperCase()}${match[1].slice(1)} ${match[2]}${description.slice(match[0].length)}`;
    }
    return trimDescription(description);
}


// Gutenberg subjects - the bookshelf categories, then the Library of Congress subjects (their topic, without
// subdivisions; characters as "First Last"), with "Fiction" for fiction
export function gutenbergSubjects(result) {
    const shelves = result.bookshelves
        .filter((shelf) => /^(?:Category|Browsing):\s/.test(shelf))
        .map((shelf) => shelf.replace(/^[^:]+:\s*/, ''));
    const topics = result.subjects.map((subject) => {
        const [topic] = subject.split(' -- ');
        const plain = topic.replace(/\s*\([^)]*\)/g, '');
        const name = plain.replace(/,\s*(?:[a-z.]+\s*)?\d[^,]*$/, '');
        if ((name !== plain || topic !== plain) && name.includes(',')) {
            return gutenbergAuthor(name);
        }
        return plain;
    });
    const fiction = result.subjects.some((subject) => /\bfiction\b/i.test(subject)) ? ['Fiction'] : [];
    return uniqueSubjects([...fiction, ...shelves, ...topics]);
}


// The GITenberg repository names by Gutenberg id - from the gitberg project's published list
export async function gitenbergRepositories(options) {
    const tsv = await fetchCached(gitenbergListURL, 'gitenberg/GITenberg_repo_list.tsv', options, 300000);
    const repositories = new Map();
    for (const line of (tsv ?? '').split('\n')) {
        const [id, name] = line.trim().split('\t');
        if (/^\d+$/.test(id) && name && name.endsWith(`_${id}`) && !repositories.has(id)) {
            repositories.set(id, name);
        }
    }
    return repositories;
}


// Is a Gutenberg record a reference work (a dictionary, encyclopedia, index, or the like) - not for reading aloud?
const referenceTitleWords = [
    'dictionary', 'dictionaries', 'encyclop(?:a)?edia', 'cyclop(?:a)?edia', 'thesaurus', 'glossary', 'concordance', 'gazetteer', 'index of'
];
const referenceSubjects = [
    'dictionaries', 'encyclopedias and dictionaries', 'indexes', 'catalogs', 'glossaries, vocabularies', 'concordances', 'gazetteers'
];
const referenceTitleRegex = new RegExp(`\\b(?:${referenceTitleWords.join('|')})\\b`, 'i');
const referenceSubjectRegex = new RegExp(`^(?:${referenceSubjects.join('|')})\\b`, 'i');
export function isReferenceWork(result) {
    return referenceTitleRegex.test(result.title) ||
        result.subjects.some((subject) => subject.split(' -- ').some((part) => referenceSubjectRegex.test(part.trim())));
}


// A Gutenberg record's display authors ("Mary Wollstonecraft Shelley, Percy Bysshe Shelley")
function gutenbergAuthors(record) {
    return record.authors.map((person) => gutenbergAuthor(person.name)).filter((name) => name !== '').join(', ');
}


// A Gutenberg record as a catalog book - without its rank, words, and text - with its downloads
export function gutenbergBook(record) {
    const {title, subtitle} = gutenbergTitle(record.title);
    return {
        'source': 'gutenberg',
        'id': String(record.id),
        title,
        ...(subtitle === '' ? {} : {subtitle}),
        'author': gutenbergAuthors(record),
        'description': gutenbergDescription(record.summaries[0] ?? ''),
        'subjects': gutenbergSubjects(record),
        'language': 'en',
        'cover': record.formats['image/jpeg'] ?? null,
        'downloads': record.download_count
    };
}


// The Gutenberg candidates - the most-downloaded options.gutenberg books in GITenberg (repositories - the newest
// Gutenberg books aren't, and their first month's downloads are high), without reference works, Standard Ebooks
// duplicates, or less popular editions of a book - each a catalog book (without its rank, words, and text) with its
// downloads; and the Standard Ebooks books' downloads (seDownloads, by id) and Gutenberg editions (seEditions, ids)
export function gutenbergCandidates(records, seBooks, repositories, options) {
    // Standard Ebooks' books, by author surname
    const seByAuthor = new Map();
    for (const book of seBooks) {
        for (const surname of surnameKeys(book.author)) {
            seByAuthor.set(surname, [...(seByAuthor.get(surname) ?? []), book]);
        }
    }
    const seDownloads = new Map();
    const seEditions = new Set();
    const candidates = [];
    const fullTitles = new Set();
    let notInGitenberg = 0;
    let seDuplicates = 0;
    let gutenbergDuplicates = 0;
    let referenceWorks = 0;
    for (const record of records) {
        // A Standard Ebooks book's edition - its downloads are the Standard Ebooks book's popularity (every record's,
        // past the candidates too)
        const {title, subtitle} = gutenbergTitle(record.title);
        const author = gutenbergAuthors(record);
        const workTitle = subtitle === '' ? title : `${title} ${subtitle}`;
        const seBook = surnameKeys(author).flatMap((surname) => seByAuthor.get(surname) ?? []).
            find((book) => isSameWork(workTitle, book.title));
        if (seBook !== undefined) {
            seDownloads.set(seBook.id, (seDownloads.get(seBook.id) ?? 0) + record.download_count);
            seEditions.add(String(record.id));
            seDuplicates += candidates.length < options.gutenberg ? 1 : 0;
            continue;
        }
        if (candidates.length >= options.gutenberg) {
            continue;
        }
        if (!repositories.has(String(record.id))) {
            notInGitenberg++;
            continue;
        }
        if (isReferenceWork(record)) {
            referenceWorks++;
            continue;
        }
        const fullTitle = `${normalizeText(`${title} ${subtitle}`)}|${normalizeText(author)}`;
        if (fullTitles.has(fullTitle)) {
            gutenbergDuplicates++;
            continue;
        }
        fullTitles.add(fullTitle);
        candidates.push({...gutenbergBook(record), 'notable': isNotable(record), 'serial': isSerial(record)});
    }
    log(`Gutenberg: ${candidates.length} candidates (${notInGitenberg} not in GITenberg, ${seDuplicates} Standard Ebooks ` +
        `duplicates, ${gutenbergDuplicates} duplicate editions, ${referenceWorks} reference works)`);
    return {candidates, seDownloads, seEditions};
}


// Is a Gutenberg record a notable book - one with a Wikipedia page (Project Gutenberg links a notable book's), or on
// one of its curated bookshelves?
const curatedShelfRegex = /^(?:Category: Classics of Literature|Best Books Ever Listings|Harvard Classics|Banned Books)/;
export function isNotable(record) {
    return record.wikipedia !== null || record.bookshelves.some((shelf) => curatedShelfRegex.test(shelf));
}


// Is a Gutenberg record a part of a serial - a periodical's issue, or a work's volume or book after its first ("Vol. 2
// (of 3)", "Volume II", "Volume 02", "v. 3/4", "Book V")?
const laterVolumeRegex = /\b(?:vol(?:ume)?\.?\s*|book\s+)(?:0*[2-9]|0*[1-9]\d+|I[IVX]+|V|VI{1,3}|IX|X[IVX]*)\b/i;
const laterVRegex = /\bv\.\s*0*(?:[2-9]|[1-9]\d+)\b/i;
export function isSerial(record) {
    return record.subjects.some((subject) => /\bPeriodicals$/.test(subject)) ||
        laterVolumeRegex.test(record.title) || laterVRegex.test(record.title);
}


// Is a decoded text UTF-8?
function isUTF8(bytes) {
    try {
        new TextDecoder('utf-8', {'fatal': true}).decode(bytes);
        return true;
    } catch {
        return false;
    }
}


// A Gutenberg book's GITenberg text - {version, file, encoding, words, reason (why it isn't used - a quality rule,
// tools/quality.js - or null)}, or null if it isn't cached with options.cacheOnly. The file is the UTF-8 file
// (<id>-0.txt), the plain file (<id>.txt - UTF-8 if it decodes as such, else Windows-1252), or the Latin-1 file
// (<id>-8.txt). GITenberg's texts don't change, so each is cached - its measure in textCache (by id), and the text itself,
// so changed quality rules measure it again without downloading it.
export async function gutenbergText(book, repository, textCache, options) {
    const cached = textCache[book.id];
    if (cached?.version === qualityVersion) {
        return cached;
    }
    const textPath = join(cacheDir, 'gitenberg', 'texts', `${book.id}.txt.gz`);
    let file = cached?.file ?? null;
    let bytes = file !== null && existsSync(textPath) ? gunzipSync(readFileSync(textPath)) : null;
    if (bytes === null) {
        if (options.cacheOnly) {
            return null;
        }
        file = null;
        for (const name of [`${book.id}-0.txt`, `${book.id}.txt`, `${book.id}-8.txt`]) {
            const url = `${gitenbergRawURL}${repository}/master/${name}`;
            const response = await fetchRetry(url);
            if (response.status === 404) {
                await response.body?.cancel();
                continue;
            }
            if (!response.ok) {
                throw new Error(`${url}: error ${response.status}`);
            }
            bytes = new Uint8Array(await response.arrayBuffer());
            file = name;
            break;
        }
        if (file === null) {
            textCache[book.id] = {'version': qualityVersion, file, 'encoding': null, 'words': 0, 'reason': 'no text file'};
            return textCache[book.id];
        }
        writeFileAtomic(textPath, gzipSync(bytes));
    }
    const encoding = file.endsWith('-8.txt') || (file === `${book.id}.txt` && !isUTF8(bytes)) ? 'windows-1252' : 'utf-8';
    const quality = textQuality(prepareText(decodeText(bytes, encoding), book).text);
    textCache[book.id] = {'version': qualityVersion, file, encoding, 'words': quality.words, 'reason': quality.reasons.join(', ') || null};
    return textCache[book.id];
}


// Each open genre's share of the remaining books - by the square root of its weight, at least floor
function genreShares(weights, open, remaining, floor) {
    const sum = open.reduce((current, key) => current + Math.sqrt(weights[key]), 0);
    return Object.fromEntries(open.map((key) => [key, Math.max(floor, sum > 0 ? remaining * Math.sqrt(weights[key]) / sum : 0)]));
}


// The genres' sizes in a catalog of total books - each genre's share by the square root of its popularity (its
// weight - its Gutenberg candidates' downloads), at least floor books and at least its fixed books (its Standard Ebooks
// books, all kept). A genre whose fixed books exceed its share keeps them, and the others share the rest.
export function genreQuotas(weights, fixed, total, floor) {
    const quotas = {};
    let open = Object.keys(weights);
    let remaining = total;
    for (;;) {
        const shares = genreShares(weights, open, remaining, floor);
        const over = open.filter((key) => (fixed[key] ?? 0) >= shares[key]);
        if (over.length === 0) {
            for (const key of open) {
                quotas[key] = Math.round(shares[key]);
            }
            return quotas;
        }
        for (const key of over) {
            quotas[key] = fixed[key] ?? 0;
            remaining -= quotas[key];
        }
        open = open.filter((key) => !over.includes(key));
    }
}


// Run tasks (async functions) at most limit at once - a function that queues a task, returning its promise
function taskLimiter(limit) {
    let active = 0;
    const queue = [];
    const next = () => {
        if (active < limit && queue.length > 0) {
            active++;
            const {task, resolve, reject} = queue.shift();
            task().then(resolve, reject).finally(() => {
                active--;
                next();
            });
        }
    };
    return (task) => new Promise((resolve, reject) => {
        queue.push({task, resolve, reject});
        next();
    });
}


// Choose the Gutenberg books for a catalog of options.books books - each genre's quota (genreQuotas, less its Standard
// Ebooks books and the catalog's kept Gutenberg books) from its candidates in download order, then any room left from the
// other candidates in download order - each with a GITenberg text that passes the quality rules. Each genre's coverage
// is logged.
export async function chooseGutenberg(seBooks, candidates, genres, repositories, options, kept = []) {
    const primary = (book) => genres[`${book.source}|${book.id}`][0];
    const seCounts = {};
    for (const book of seBooks) {
        seCounts[primary(book)] = (seCounts[primary(book)] ?? 0) + 1;
    }
    const keptCounts = {};
    for (const book of kept) {
        keptCounts[primary(book)] = (keptCounts[primary(book)] ?? 0) + 1;
    }
    const weights = Object.fromEntries(Object.keys(genreNames()).map((key) => [key, 0]));
    for (const book of [...kept, ...candidates]) {
        weights[primary(book)] += book.downloads;
    }

    // The texts' checks - at most textConcurrency at once (each book's once - the popular candidates, its genre's other
    // candidates, then those not yet checked)
    const textCacheName = 'gitenberg/quality.json';
    const textCache = readJSONCache(textCacheName);
    const limit = taskLimiter(textConcurrency);
    const checks = new Set();
    let checked = 0;
    const check = (book) => {
        checks.add(book.id);
        return limit(async () => {
            const repository = repositories.get(book.id);
            const text = await gutenbergText(book, repository, textCache, options);
            checked++;
            if (checked % 200 === 0) {
                writeFileAtomic(join(cacheDir, textCacheName), JSON.stringify(textCache));
                log(`Gutenberg: ${checked} texts checked`);
            }
            return text === null ? {'reason': 'not downloaded'} : {...text, repository};
        });
    };

    // Accept the passing books of a list in order, up to count - checked count at a time
    const chosen = new Map();
    const stats = Object.fromEntries(Object.keys(weights).map((genre) => [genre, {'chosen': 0, 'tried': 0, 'reasons': {}}]));
    const accept = async (books, count) => {
        let accepted = 0;
        for (let next = 0; accepted < count && next < books.length;) {
            const batch = books.slice(next, next + count - accepted);
            next += batch.length;
            for (const [ix, text] of (await Promise.all(batch.map(check))).entries()) {
                const genreStats = stats[primary(batch[ix])];
                genreStats.tried++;
                if (text.reason === null) {
                    chosen.set(batch[ix], text);
                    genreStats.chosen++;
                    accepted++;
                } else {
                    genreStats.reasons[text.reason] = (genreStats.reasons[text.reason] ?? 0) + 1;
                }
            }
        }
    };
    // The most popular first - the top options.popular candidates whose texts pass (no more than the catalog has room
    // for), whatever their genres - then the genres' quotas, each genre's Standard Ebooks and popular books fixed (a genre
    // they fill keeps them, and the others share the rest), each filled from its other candidates
    const room = Math.max(0, options.books - seBooks.length - kept.length);
    const popular = Math.min(options.popular, candidates.length, room);
    await accept(candidates.slice(0, popular), popular);
    log(`Gutenberg: ${chosen.size} popular books (of the top ${popular} candidates)`);
    const fixed = Object.fromEntries(Object.entries(stats).map(([genre, {chosen: popularCount}]) => [
        genre, (seCounts[genre] ?? 0) + (keptCounts[genre] ?? 0) + popularCount
    ]));
    const quotas = genreQuotas(weights, fixed, options.books, genreFloor);
    // (only notable books, and no serials - the long tail's downloads are noisy, and its unknown books often dry
    // reading; the room left goes to the notable books of every genre, then the others, by downloads)
    const balanced = candidates.filter((book) => !book.serial).sort((first, second) => Number(second.notable) - Number(first.notable));
    await Promise.all(Object.keys(quotas).map((genre) => accept(
        balanced.filter((book) => book.notable && primary(book) === genre && !checks.has(book.id)), quotas[genre] - fixed[genre]
    )));
    await accept(balanced.filter((book) => !checks.has(book.id)), room - chosen.size);
    writeFileAtomic(join(cacheDir, textCacheName), JSON.stringify(textCache));

    // Each genre's coverage
    for (const [genre, genreStats] of Object.entries(stats)) {
        const reasons = Object.entries(genreStats.reasons).sort((first, second) => second[1] - first[1]).
            map(([reason, count]) => `${count} ${reason}`).join(', ');
        const seCount = seCounts[genre] ?? 0;
        const keptCount = keptCounts[genre] ?? 0;
        log(`  ${genre}: ${seCount + keptCount + genreStats.chosen} books of ${quotas[genre]} - ${seCount} Standard Ebooks,` +
            `${kept.length === 0 ? '' : ` ${keptCount} kept,`} ${genreStats.chosen} Gutenberg of ${genreStats.tried} tried` +
            `${reasons === '' ? '' : ` (${reasons})`}`);
    }

    // The books, most downloaded first (rankBooks ranks them with the Standard Ebooks books - by their downloads)
    return candidates.filter((book) => chosen.has(book)).map((candidate) => {
        const book = {...candidate};
        delete book.notable;
        delete book.serial;
        const text = chosen.get(candidate);
        return {
            ...book,
            'words': text.words,
            'text': {
                'url': `${gitenbergRawURL}${text.repository}/master/${text.file}`, 'format': 'gutenberg-text', 'encoding': text.encoding
            }
        };
    });
}


// Rank the catalog's books on one scale - their Gutenberg downloads: a Gutenberg book's own, a Standard Ebooks book's
// its Gutenberg editions' (seDownloads, by id), else the lower of its nearest known neighbors' in Standard Ebooks'
// popularity order (a book with no Gutenberg edition is seldom a famous one) - most first; the books ranked (rank),
// without their downloads
export function rankBooks(seBooks, gutenbergBooks, seDownloads) {
    const known = seBooks.map((book) => seDownloads.get(book.id) ?? null);
    const before = [];
    let last = null;
    for (const downloads of known) {
        last = downloads ?? last;
        before.push(last);
    }
    const after = [];
    last = null;
    for (const downloads of [...known].reverse()) {
        last = downloads ?? last;
        after.unshift(last);
    }
    const seScored = seBooks.map((book, ix) => {
        const neighbors = [before[ix], after[ix]].filter((downloads) => downloads !== null);
        return {book, 'downloads': known[ix] ?? (neighbors.length > 0 ? Math.min(...neighbors) : 0)};
    });
    const scored = [...seScored, ...gutenbergBooks.map((book) => ({book, 'downloads': book.downloads}))];
    return scored.sort((first, second) => second.downloads - first.downloads).map(({book}, index) => {
        const ranked = {...book, 'rank': index + 1};
        delete ranked.downloads;
        return ranked;
    });
}


//
// Wikisource
//


// The fewest words of a Wikisource book - its proofread works include poems, speeches, and documents
const wikisourceMinWords = 10000;

// Wikidata's badges of a Wikisource page - proofread, and validated (proofread twice)
const badgeValidated = 'http://www.wikidata.org/entity/Q20748093';

// The Wikidata query - English Wikisource's proofread and validated pages that are editions of a work with an English
// Wikipedia article: the work's date, authors, genres, and an image (the edition's, else the work's)
const wikisourceQuery = `SELECT ?page ?badge ?work ?enwiki ?date
       (GROUP_CONCAT(DISTINCT ?authorLabel; separator="|") AS ?authors)
       (GROUP_CONCAT(DISTINCT ?genreLabel; separator="|") AS ?genres)
       (SAMPLE(?editionImage) AS ?image1) (SAMPLE(?workImage) AS ?image2) WHERE {
  ?page schema:about ?edition; schema:isPartOf <https://en.wikisource.org/>; wikibase:badge ?badge.
  VALUES ?badge { wd:Q20748093 wd:Q20748092 }
  ?edition wdt:P629 ?work.
  ?enwiki schema:about ?work; schema:isPartOf <https://en.wikipedia.org/>.
  OPTIONAL { ?work wdt:P577 ?date. }
  OPTIONAL { ?work wdt:P50 ?author. ?author rdfs:label ?authorLabel. FILTER(LANG(?authorLabel) = "en") }
  OPTIONAL { ?work wdt:P136 ?genre. ?genre rdfs:label ?genreLabel. FILTER(LANG(?genreLabel) = "en") }
  OPTIONAL { ?edition wdt:P18 ?editionImage. }
  OPTIONAL { ?work wdt:P18 ?workImage. }
} GROUP BY ?page ?badge ?work ?enwiki ?date`;


// A wiki page's title from its URL ("https://en.wikisource.org/wiki/Red_Harvest_(1929)" is "Red Harvest (1929)")
function wikiTitle(url, prefix) {
    return decodeURIComponent(url.slice(prefix.length)).replaceAll('_', ' ');
}


// Wikisource's candidates - its proofread works that are editions of a notable work (one with an English Wikipedia
// article), from Wikidata: one edition a work (a validated one first), not a page's subpages (a work's chapters, a
// collection's pieces), in the query's order, at most options.wikisource - each {title (its page's), validated,
// wikipedia (its work's article's title), year, authors, subjects, image (a Commons file's name, or null)}
export async function wikisourceCandidates(options) {
    if (options.wikisource === 0) {
        return [];
    }
    const url = `${wikidataQueryURL}?${new URLSearchParams({'query': wikisourceQuery, 'format': 'json'})}`;
    const json = await fetchCached(url, 'wikisource/candidates.json', options, 300000);
    const byWork = new Map();
    for (const row of JSON.parse(json ?? '{"results": {"bindings": []}}').results.bindings) {
        const title = wikiTitle(row.page.value, wikisourceURL);
        if (title.includes('/')) {
            continue;
        }
        const image = row.image1?.value ?? row.image2?.value ?? null;
        const candidate = {
            title,
            'validated': row.badge.value === badgeValidated,
            'wikipedia': wikiTitle(row.enwiki.value, wikipediaURL),
            'year': row.date === undefined ? null : Number(/^-?\d+/.exec(row.date.value)?.[0] ?? Number.NaN) || null,
            'authors': row.authors.value.split('|').filter((name) => name !== ''),
            'subjects': uniqueSubjects(row.genres.value.split('|').filter((name) => name !== '').
                map((name) => `${name.charAt(0).toUpperCase()}${name.slice(1)}`)),
            'image': image === null ? null : decodeURIComponent(image.slice(image.lastIndexOf('/') + 1))
        };
        const other = byWork.get(row.work.value);
        if (other === undefined || (candidate.validated && !other.validated)) {
            byWork.set(row.work.value, candidate);
        }
    }
    // (one candidate a page - a page can be several works' edition, as a volume of two novels: the one whose article's
    // title sorts first, the same in every build - Wikidata's results come in no particular order)
    const byPage = new Map();
    for (const candidate of byWork.values()) {
        const other = byPage.get(candidate.title);
        if (other === undefined || candidate.wikipedia < other.wikipedia) {
            byPage.set(candidate.title, candidate);
        }
    }
    const candidates = [...byPage.values()].slice(0, options.wikisource);
    log(`Wikisource: ${candidates.length} candidates (proofread editions of works with a Wikipedia article)`);
    return candidates;
}


// Is a Wikisource candidate one of the catalog's books - by an author with its author's surname, its title the
// candidate's (isSameWork, either way - "Treasure Island (1909)" and "Treasure Island")? If Wikidata names no author (as
// many of its editions), any book's title the same as the candidate's or its Wikipedia article's (titleKey - not merely
// its start: "Pan" isn't "Pan Tadeusz"). booksBySurname are the books by each author surname key (surnameKeys), books
// all of them.
export function isCatalogWork(candidate, booksBySurname, books) {
    const title = candidate.title.replace(/\s*\([^)]*\)$/, '');
    if (candidate.authors.length === 0) {
        const keys = new Set([title, candidate.wikipedia.replace(/\s*\([^)]*\)$/, '')].map(titleKey));
        return books.some((book) => keys.has(titleKey(book.title)));
    }
    return surnameKeys(candidate.authors.join(', ')).flatMap((surname) => booksBySurname.get(surname) ?? []).some((book) => {
        const bookTitle = book.subtitle ? `${book.title} ${book.subtitle}` : book.title;
        return isSameWork(title, book.title) || isSameWork(bookTitle, title) || isSameWork(candidate.wikipedia, book.title);
    });
}


// A Wikisource page from the API, cached (refetched after options.pageMaxAge days) - {title, html}, or null if the
// page is missing (or uncached with options.cacheOnly - uncached is set)
// (Wikisource's pages one request at a time - Wikimedia asks API clients for requests in series, and answers parallel
// ones with 429s)
const wikisourceLimit = taskLimiter(1);
async function wikisourcePage(title, options, uncached) {
    const params = {
        'action': 'parse', 'page': title, 'prop': 'text', 'redirects': '1', 'disablelimitreport': '1', 'disableeditsection': '1',
        'format': 'json', 'formatversion': '2'
    };
    const cacheName = `wikisource/pages/${createHash('sha256').update(title).digest('hex').slice(0, 24)}.json`;
    const check = (text) => {
        const code = JSON.parse(text).error?.code;
        return code === undefined || code === 'missingtitle' ? null : `error ${code}`;
    };
    const json = await wikisourceLimit(() => fetchCached(`${wikisourceAPI}?${new URLSearchParams(params)}`, cacheName, {
        ...options, 'maxAge': options.pageMaxAge
    }, 60000, check));
    if (json === null) {
        uncached.value = true;
        return null;
    }
    const {parse} = JSON.parse(json);
    return parse === undefined ? null : {'title': parse.title, 'html': parse.text};
}


// A Wikisource work's text - {version, title, author, words, reason (why it isn't used - a quality rule, or too short for
// a book - or null)}, or null if it isn't cached with options.cacheOnly - read as the app reads it (readWork), its title
// and author its page header's. The caller caches each (cached - its cached text, if any).
// A work of more than wikisourceMaxPages pages - a dictionary or an encyclopedia, an entry a page - isn't a book to read
// aloud (and isn't read)
const wikisourceMaxPages = 300;
const errorTooManyPages = 'too many pages';
export async function wikisourceText(candidate, cached, options) {
    if (cached?.version === qualityVersion) {
        return cached;
    }
    const uncached = {'value': false};
    let pageCount = 0;
    const fetchPage = (pageTitle) => {
        pageCount++;
        if (pageCount > wikisourceMaxPages) {
            throw new Error(errorTooManyPages);
        }
        return wikisourcePage(pageTitle, options, uncached);
    };
    let work;
    try {
        work = await readWork({'id': candidate.title}, fetchPage);
    } catch (error) {
        if (error.message === errorTooManyPages) {
            return {'version': qualityVersion, 'title': '', 'author': '', 'words': 0, 'reason': errorTooManyPages};
        }
        // (a work that can't be read - after fetchRetry's retries - isn't downloaded, and is read again next build)
        if (error.message !== errorMissing) {
            log(`  Wikisource: ${candidate.title} - ${error.message}`);
            return null;
        }
        return uncached.value ? null : {'version': qualityVersion, 'title': '', 'author': '', 'words': 0, 'reason': 'missing'};
    }
    if (uncached.value) {
        return null;
    }

    // The header's title and author (Wikisource's "ws-data")
    const header = parseHTML((await wikisourcePage(candidate.title, options, uncached)).html);
    const headerText = (id) => collapseSpace(header.getElementById(id)?.textContent ?? '');
    const quality = textQuality(work.text);
    const reasons = quality.words < wikisourceMinWords && quality.reasons.length === 0 ? ['not a book'] : quality.reasons;
    return {
        'version': qualityVersion, 'title': headerText('ws-title'), 'author': headerText('ws-author'), 'words': quality.words,
        'reason': reasons.join(', ') || null
    };
}


// Wikipedia articles' views (the last 60 days') and introductions, by title - cached (refetched after options.maxAge
// days), each {views, extract} (null for a missing article)
export async function wikipediaArticles(titles, options) {
    const cacheName = 'wikipedia/articles.json';
    const cache = readJSONCache(cacheName);
    const now = Date.now();
    const stale = [...new Set(titles)].filter((title) => !(title in cache) ||
        (!options.cacheOnly && now - cache[title].time >= options.maxAge * 86400000));
    if (!options.cacheOnly) {
        for (let ix = 0; ix < stale.length; ix += 20) {
            const batch = stale.slice(ix, ix + 20);
            const params = {
                'action': 'query', 'prop': 'pageviews|extracts', 'pvipdays': '60', 'exintro': '1', 'explaintext': '1', 'exlimit': '20',
                'exchars': String(descriptionLength + 100), 'redirects': '1', 'titles': batch.join('|'), 'format': 'json',
                'formatversion': '2'
            };
            const response = await fetchRetry(`${wikipediaAPI}?${new URLSearchParams(params)}`);
            if (!response.ok) {
                await response.body?.cancel();
                throw new Error(`Wikipedia: error ${response.status}`);
            }
            const {query = {}} = await response.json();
            // (each title as asked - normalized, then redirected)
            const asked = new Map(batch.map((title) => [title, title]));
            for (const {from, to} of [...query.normalized ?? [], ...query.redirects ?? []]) {
                for (const [title, current] of asked) {
                    if (current === from) {
                        asked.set(title, to);
                    }
                }
            }
            const pages = new Map((query.pages ?? []).map((page) => [page.title, page]));
            for (const [title, current] of asked) {
                const page = pages.get(current);
                if (page === undefined || page.missing) {
                    cache[title] = {'time': now, 'views': null, 'extract': ''};
                } else {
                    const views = Object.values(page.pageviews ?? {}).reduce((total, count) => total + (count ?? 0), 0);
                    cache[title] = {'time': now, views, 'extract': page.extract ?? ''};
                }
            }
            if ((ix / 20) % 25 === 24) {
                writeFileAtomic(join(cacheDir, cacheName), JSON.stringify(cache));
                log(`Wikipedia: ${ix + batch.length} of ${stale.length} articles`);
            }
        }
        writeFileAtomic(join(cacheDir, cacheName), JSON.stringify(cache));
    }
    return new Map([...new Set(titles)].filter((title) => title in cache && cache[title].views !== null).
        map((title) => [title, cache[title]]));
}


// A book's downloads on Gutenberg's scale from its Wikipedia article's views - the median downloads of the calibration
// books ({views, downloads} - Gutenberg's books with an article) with the nearest views (on a log scale)
const calibrationNeighbors = 25;
export function estimateDownloads(views, calibration) {
    const distance = (item) => Math.abs(Math.log1p(item.views) - Math.log1p(views));
    const nearest = [...calibration].sort((first, second) => distance(first) - distance(second)).slice(0, calibrationNeighbors).
        map((item) => item.downloads).sort((first, second) => first - second);
    if (nearest.length === 0) {
        return 0;
    }
    const middle = Math.floor(nearest.length / 2);
    return nearest.length % 2 === 1 ? nearest[middle] : Math.round((nearest[middle - 1] + nearest[middle]) / 2);
}


// A Commons image's thumbnail URL, 330 pixels wide (Commons serves a smaller image whole)
function commonsThumbnail(name) {
    return `${commonsFileURL}${encodeURIComponent(name.replaceAll(' ', '_'))}?width=330`;
}


// A Wikisource candidate as a catalog book - without its rank and downloads - from its text (wikisourceText - its
// header's title and author, its words) and its Wikipedia article's introduction (articles - wikipediaArticles's)
function wikisourceBook(candidate, text, articles) {
    // (without a header title's edition or imprint note - "(1st Edition)", "(London: W. Collins Sons & Co., 1917)" - or
    // an author's years - "Robert Burns (1759-1796)")
    const headerTitle = text.title.replace(/\s*\([^()]*(?:\b\d{4}\b|edition)[^()]*\)$/i, '');
    const {title, subtitle} = gutenbergTitle(headerTitle || candidate.title.replace(/\s*\([^)]*\)$/, ''));
    return {
        'source': 'wikisource',
        'id': candidate.title,
        title,
        ...(subtitle === '' ? {} : {subtitle}),
        'author': text.author.replace(/\s*\(\d{3,4}\s*[-–]\s*\d{3,4}\)/g, '') || candidate.authors.join(', '),
        'description': trimDescription(articles.get(candidate.wikipedia)?.extract ?? ''),
        'subjects': candidate.subjects,
        'language': 'en',
        'cover': candidate.image === null ? null : commonsThumbnail(candidate.image),
        'wikipedia': candidate.wikipedia,
        'words': text.words,
        'text': {'url': `${wikisourceURL}${encodeURIComponent(candidate.title.replaceAll(' ', '_'))}`, 'format': 'wikisource'}
    };
}


// Choose the Wikisource books - the candidates that aren't the catalog's books (otherBooks) and whose texts pass, each a
// catalog book (without its rank) with its downloads estimate (estimateDownloads - calibration); kept are the previous
// catalog's Wikisource books, kept (their details their candidates' and texts' current ones, if they're read - else as
// they are) unless they're now the catalog's books
export async function chooseWikisource(candidates, otherBooks, kept, calibration, options) {
    const booksBySurname = new Map();
    for (const book of otherBooks) {
        for (const surname of surnameKeys(book.author)) {
            booksBySurname.set(surname, [...(booksBySurname.get(surname) ?? []), book]);
        }
    }
    const keptIds = new Set(kept.map((book) => book.id));
    const fresh = candidates.filter((candidate) => !keptIds.has(candidate.title) && !isCatalogWork(candidate, booksBySurname, otherBooks));
    const candidatesByTitle = new Map(candidates.map((candidate) => [candidate.title, candidate]));
    const keptBooks = kept.filter((book) => !candidatesByTitle.has(book.id) ||
        !isCatalogWork(candidatesByTitle.get(book.id), booksBySurname, otherBooks));
    log(`Wikisource: ${fresh.length} new candidates (${candidates.length - fresh.length} kept or in the catalog)`);

    // Each new candidate's text - at most textConcurrency at once (an interrupted build reads them again from its cached
    // pages)
    const textCacheName = 'wikisource/quality.json';
    const textCache = readJSONCache(textCacheName);
    const limit = taskLimiter(textConcurrency);
    let checked = 0;
    const texts = await Promise.all(fresh.map((candidate) => limit(async () => {
        const text = await wikisourceText(candidate, textCache[candidate.title], options);
        checked++;
        if (checked % 50 === 0) {
            log(`Wikisource: ${checked} of ${fresh.length} works read`);
        }
        return text;
    })));
    for (const [ix, text] of texts.entries()) {
        if (text !== null) {
            textCache[fresh[ix].title] = text;
        }
    }
    writeFileAtomic(join(cacheDir, textCacheName), JSON.stringify(textCache));
    const reasons = {};
    for (const text of texts) {
        const reason = text === null ? 'not downloaded' : text.reason;
        if (reason !== null) {
            reasons[reason] = (reasons[reason] ?? 0) + 1;
        }
    }

    // The books - their descriptions their Wikipedia articles' introductions (a kept book's its candidate's article's)
    const passed = fresh.filter((candidate, ix) => texts[ix]?.reason === null);
    const articles = await wikipediaArticles([
        ...passed.map((candidate) => candidate.wikipedia),
        ...keptBooks.map((book) => candidatesByTitle.get(book.id)?.wikipedia ?? book.wikipedia)
    ], options);
    const books = passed.map((candidate) => wikisourceBook(candidate, texts[fresh.indexOf(candidate)], articles));
    const refreshed = keptBooks.map((book) => {
        const candidate = candidatesByTitle.get(book.id);
        const text = textCache[book.id];
        return candidate === undefined || text === undefined ? book : wikisourceBook(candidate, text, articles);
    });
    const sortedReasons = Object.entries(reasons).sort((first, second) => second[1] - first[1]).
        map(([reason, count]) => `${count} ${reason}`).join(', ');
    const dropped = kept.length === keptBooks.length ? '' : `, ${kept.length - keptBooks.length} now the catalog's books`;
    log(`Wikisource: ${books.length} new books, ${keptBooks.length} kept${dropped}${sortedReasons === '' ? '' : ` (${sortedReasons})`}`);
    // (a book whose article's views are unknown ranks last - the calibration's books are all popular ones)
    return [...refreshed, ...books].map((book) => {
        const views = articles.get(book.wikipedia)?.views;
        return {...book, 'downloads': views === undefined ? 0 : estimateDownloads(views, calibration)};
    });
}


//
// The catalog
//


// The catalog JSON - one book per line, so changes diff well
export function catalogJSON(catalog) {
    const {books, ...header} = catalog;
    const headerJSON = JSON.stringify(header, null, 4).replace(/\n\}$/, '');
    return `${headerJSON},\n    "books": [\n${books.map((book) => `        ${JSON.stringify(book)}`).join(',\n')}\n    ]\n}\n`;
}


// A book's key - its source and id
function bookKey(book) {
    return `${book.source}|${book.id}`;
}


// The previous catalog's books, by bookKey - the output file's (none with options.fresh, or if there isn't one)
export function previousBooks(options) {
    if (options.fresh || !existsSync(options.output)) {
        return new Map();
    }
    return new Map(JSON.parse(readFileSync(options.output, 'utf-8')).books.map((book) => [bookKey(book), book]));
}


// A previous catalog book as a new build's book - without its rank and decisions, with its downloads
function keptBook(book, downloads) {
    const kept = {...book, downloads};
    delete kept.rank;
    delete kept.voice;
    delete kept.genres;
    return kept;
}


// Decide books' genres or voices (decide(books) - each book's, by bookKey) - those decided already (by bookKey), else the
// previous catalog's (field) for its books, decided only for the others
async function decideNew(books, previous, field, decide, decided = {}) {
    const known = (book) => decided[bookKey(book)] ?? previous.get(bookKey(book))?.[field];
    const undecided = books.filter((book) => known(book) === undefined);
    const decisions = undecided.length === 0 ? {} : await decide(undecided);
    return Object.fromEntries(books.map((book) => [bookKey(book), known(book) ?? decisions[bookKey(book)]]));
}


// Log the catalog's changes from the previous catalog - each source's books added and dropped, with their titles (up to
// changeTitles)
const changeTitles = 20;
export function logChanges(previous, books) {
    if (previous.size === 0) {
        return;
    }
    const current = new Map(books.map((book) => [bookKey(book), book]));
    const added = books.filter((book) => !previous.has(bookKey(book)));
    const dropped = [...previous.values()].filter((book) => !current.has(bookKey(book)));
    for (const [change, changed] of [['added', added], ['dropped', dropped]]) {
        const bySource = Object.keys(sources).map((source) => [source, changed.filter((book) => book.source === source)]).
            filter(([, sourceBooks]) => sourceBooks.length > 0);
        const counts = bySource.map(([source, sourceBooks]) => `${sourceBooks.length} ${sources[source].name}`).join(', ');
        log(`Catalog: ${changed.length} books ${change}${counts === '' ? '' : ` - ${counts}`}`);
        for (const book of changed.slice(0, changeTitles)) {
            log(`  ${book.title} (${book.author || 'Anonymous'}) - ${sources[book.source]?.name ?? book.source}`);
        }
        if (changed.length > changeTitles) {
            log(`  ... and ${changed.length - changeTitles} more`);
        }
    }
}


// Check that the catalog doesn't drop many of a source's books (more than dropLimit, and dropShare of them) - a source
// that changed its pages or its API (as when Standard Ebooks' downloads began to need a "thank you" page) more likely
// than its books - unless options.allowDrops
const dropLimit = 25;
const dropShare = 0.05;
export function checkDrops(previous, books, options) {
    if (options.allowDrops) {
        return;
    }
    const current = new Set(books.map(bookKey));
    for (const [source, {name}] of Object.entries(sources)) {
        const sourceBooks = [...previous.values()].filter((book) => book.source === source);
        const dropped = sourceBooks.filter((book) => !current.has(bookKey(book))).length;
        if (dropped > Math.max(dropLimit, dropShare * sourceBooks.length)) {
            throw new Error(`The catalog would drop ${dropped} of its ${sourceBooks.length} ${name} books - has the source changed? ` +
                '(--allow-drops writes it anyway)');
        }
    }
}


// Build the catalog with options (parseArgs's)
export async function buildCatalog(options) {
    const previous = previousBooks(options);

    // Standard Ebooks' books, Gutenberg's catalog, the GITenberg repositories, and Wikisource's candidates at once
    // (different sites), then Gutenberg's candidates and the Standard Ebooks books' covers
    const [seBooks, records, repositories, wikisourceCandidateList] = await Promise.all([
        standardEbooks(options), options.gutenberg > 0 ? gutenbergRecords(options) : [], gitenbergRepositories(options),
        wikisourceCandidates(options)
    ]);
    const {candidates, seDownloads, seEditions} = gutenbergCandidates(records, seBooks, repositories, options);
    await saveCovers(seBooks, options);

    // The previous catalog's Gutenberg books - kept while Gutenberg's catalog and GITenberg have them (all, if either
    // couldn't be read), unless one is now a Standard Ebooks book's edition - their details their records' current ones
    // (their texts as they are - GITenberg's texts don't change)
    const recordsById = new Map(records.map((record) => [String(record.id), record]));
    const keptGutenberg = [...previous.values()].filter((book) => book.source === 'gutenberg' && options.gutenberg > 0 &&
        (records.length === 0 || recordsById.has(book.id)) && (repositories.size === 0 || repositories.has(book.id)) &&
        !seEditions.has(book.id)).map((book) => {
        const record = recordsById.get(book.id);
        return record === undefined ? keptBook(book, 0) : {...gutenbergBook(record), 'words': book.words, 'text': book.text};
    });

    // Gutenberg's new books - those that fill the catalog to options.books (every candidate's genres decided - the genres
    // choose them)
    const keptIds = new Set(keptGutenberg.map((book) => book.id));
    const newCandidates = candidates.filter((candidate) => !keptIds.has(candidate.id));
    let chosen = [];
    let candidateGenres = {};
    if (options.books > seBooks.length + keptGutenberg.length && newCandidates.length > 0) {
        candidateGenres = await decideNew([...seBooks, ...keptGutenberg, ...newCandidates], previous, 'genres',
            (books) => bookGenres(books, {'model': options.voiceModel, log}));
        chosen = await chooseGutenberg(seBooks, newCandidates, candidateGenres, repositories, options, keptGutenberg);
    }
    const gutenberg = [...keptGutenberg, ...chosen];

    // Wikisource's books - the previous catalog's kept while they're candidates (all, if the candidates couldn't be read),
    // and the candidates the catalog doesn't have, ranked by their Wikipedia articles' views against the Gutenberg books'
    const candidateTitles = new Set(wikisourceCandidateList.map((candidate) => candidate.title));
    const keptWikisource = [...previous.values()].filter((book) => book.source === 'wikisource' && options.wikisource > 0 &&
        (candidateTitles.size === 0 || candidateTitles.has(book.id))).map((book) => keptBook(book, 0));
    let wikisource = [];
    if (wikisourceCandidateList.length > 0 || keptWikisource.length > 0) {
        const wikipediaTitles = new Map(gutenberg.map((book) => [book.id, recordsById.get(book.id)?.wikipedia ?? ''])
            .filter(([, url]) => url.startsWith(wikipediaURL)).map(([id, url]) => [id, wikiTitle(url, wikipediaURL)]));
        const articles = await wikipediaArticles([...wikipediaTitles.values()], options);
        const calibration = gutenberg.filter((book) => articles.has(wikipediaTitles.get(book.id))).
            map((book) => ({'views': articles.get(wikipediaTitles.get(book.id)).views, 'downloads': book.downloads}));
        wikisource = await chooseWikisource(wikisourceCandidateList, [...seBooks, ...gutenberg], keptWikisource, calibration, options);
    }

    // The books ranked, and their genres and narrators (the new books')
    const books = rankBooks(seBooks, [...gutenberg, ...wikisource], seDownloads);
    const genres = await decideNew(
        books, previous, 'genres', (undecided) => bookGenres(undecided, {'model': options.voiceModel, log}), candidateGenres
    );
    const voices = await decideNew(books, previous, 'voice', (undecided) => castBooks(undecided, {'model': options.voiceModel, log}));
    const catalog = {
        'version': 1,
        'generated': new Date().toISOString(),
        sources,
        'genres': genreNames(),
        'books': books.map((book) => ({...book, 'voice': voices[bookKey(book)], 'genres': genres[bookKey(book)]}))
    };
    logChanges(previous, catalog.books);
    checkDrops(previous, catalog.books, options);
    const json = catalogJSON(catalog);
    JSON.parse(json);
    writeFileAtomic(options.output, json);
    pruneCovers(catalog.books, options);
    log(`${options.output}: ${seBooks.length} Standard Ebooks, ${gutenberg.length} Gutenberg, and ${wikisource.length} Wikisource ` +
        `books, ${json.length} bytes`);
}


// The command line
async function main() {
    await buildCatalog(parseArgs(process.argv.slice(2)));
}


if (process.argv[1] === fileURLToPath(import.meta.url)) {
    // (an error exits at once - the build's other requests would run on)
    main().catch((error) => {
        process.exitCode = 1;
        process.stderr.write(`error: ${error.message}\n`, () => process.exit());
    });
}
