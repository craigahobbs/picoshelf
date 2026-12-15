// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

// Check the catalog against its sources, live, as the app reads them - each source's sample of books (--count, spread
// over its ranks) read by the app's own source code (lib/sources/), each request made with the app's origin (--origin)
// and its response needing the CORS headers that let the app's page read it, and each book's cover requested as the
// app's page requests an image from another site (Standard Ebooks refuses those) - or, a cover saved beside the catalog,
// found there. The catalog builder's tests fake every site, so this is what finds a source's change - a book that no
// longer loads, reads much shorter than the catalog's words, or lost its cover. Each failure is listed, and the exit code
// is 1 if there are any.
//
// node tools/checkcatalog.js [--count <count>] [--origin <url>] [-c <catalog>]
//
//   --count <count>  the books checked from each source (default 8)
//   --origin <url>   the app's origin (default https://craigahobbs.github.io)
//   -c <catalog>     the catalog file (default data/catalog.json)

import {dirname, join} from 'node:path';
import {existsSync, readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import {fileURLToPath} from 'node:url';
import {source as gutenberg} from '../lib/sources/gutenberg.js';
import process from 'node:process';
import {root} from './decide.js';
import {source as standardEbooks} from '../lib/sources/standardebooks.js';
import {source as wikisource} from '../lib/sources/wikisource.js';


// The app's sources (by id) - and the DOMParser they parse with (a browser's - here jsdom's)
const loaders = Object.fromEntries([standardEbooks, gutenberg, wikisource].map((source) => [source.id, source]));
globalThis.DOMParser ??= new JSDOM('').window.DOMParser;

// A book's loaded text must have at least this share of the catalog's words (less is a book cut short)
const wordsShare = 0.5;


// The checker's output - the tests replace it (mock.method)
export const services = {
    write(text) {
        process.stdout.write(text);
    }
};


// Parse the command line
export function parseArgs(args) {
    const options = {'count': 8, 'origin': 'https://craigahobbs.github.io', 'catalog': join(root, 'data', 'catalog.json')};
    for (let ix = 0; ix < args.length; ix++) {
        const arg = args[ix];
        if (arg === '--count') {
            options.count = Number(args[++ix]);
        } else if (arg === '--origin') {
            options.origin = args[++ix];
        } else if (arg === '-c') {
            options.catalog = args[++ix];
        } else {
            throw new Error(`Unknown argument "${arg}"`);
        }
    }
    if (!Number.isInteger(options.count) || options.count < 1) {
        throw new Error(`Invalid count "${options.count}"`);
    }
    return options;
}


// Each source's sample of books - count of its books by rank, spread evenly from its first to its last
export function sampleBooks(books, count) {
    const sample = [];
    for (const source of new Set(books.map((book) => book.source))) {
        const sourceBooks = books.filter((book) => book.source === source).sort((first, second) => first.rank - second.rank);
        const step = sourceBooks.length > count && count > 1 ? (sourceBooks.length - 1) / (count - 1) : 1;
        for (let ix = 0; ix < Math.min(count, sourceBooks.length); ix++) {
            sample.push(sourceBooks[Math.round(ix * step)]);
        }
    }
    return sample;
}


// A fetch as the app's page fetches - with its origin; a response without CORS headers allowing it fails (its problem
// added to problems - the source's own error message hides it)
function corsFetch(fetchFn, origin, problems) {
    return async (url, init = {}) => {
        const response = await fetchFn(url, {...init, 'headers': {...init.headers, 'Origin': origin}});
        const allowed = response.headers.get('Access-Control-Allow-Origin');
        if (allowed !== '*' && allowed !== origin) {
            await response.body?.cancel();
            problems.push(`${url} - no CORS header for ${origin}`);
            throw new Error('no CORS header');
        }
        return response;
    };
}


// A book's problems - its text loaded by the app's source, and its cover
export async function checkBook(book, options) {
    const problems = [];
    let words = null;

    // The text - read with the app's origin
    const loader = loaders[book.source];
    if (loader === undefined) {
        problems.push(`no source "${book.source}"`);
    } else {
        const corsProblems = [];
        const appFetch = globalThis.fetch;
        globalThis.fetch = corsFetch(appFetch, options.origin, corsProblems);
        try {
            const result = await loader.load(book, () => null);
            words = result.text.split(/\s+/).filter((word) => word !== '').length;
            if (words < wordsShare * (book.words ?? 0)) {
                problems.push(`${words} words, of the catalog's ${book.words}`);
            }
        } catch (error) {
            problems.push(corsProblems[0] ?? error.message);
        } finally {
            // (the global fetch restored - nothing else replaces it meanwhile)
            globalThis.fetch = appFetch;
        }
    }

    // The cover - a saved cover beside the catalog, else requested as the app's page requests another site's image
    if (book.cover && !/^https?:\/\//.test(book.cover)) {
        if (!existsSync(join(dirname(options.catalog), book.cover))) {
            problems.push(`no cover file ${book.cover}`);
        }
    } else if (book.cover) {
        try {
            const response = await fetch(book.cover, {'headers': {
                'Referer': `${options.origin}/`, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image'
            }});
            await response.body?.cancel();
            const type = response.headers.get('Content-Type') ?? '';
            if (!response.ok || !type.startsWith('image/')) {
                problems.push(`cover ${book.cover} - error ${response.status} ${type}`.trim());
            }
        } catch (error) {
            problems.push(`cover ${book.cover} - ${error.message}`);
        }
    }
    return {words, problems};
}


// Check the catalog's sample of books - the number of books with problems
export async function checkCatalog(options) {
    const {books} = JSON.parse(readFileSync(options.catalog, 'utf-8'));
    const sample = sampleBooks(books, options.count);
    let failed = 0;
    for (const book of sample) {
        const {words, problems} = await checkBook(book, options);
        const name = `${book.source} #${book.rank} ${book.title}`;
        if (problems.length === 0) {
            services.write(`ok    ${name} - ${words.toLocaleString('en-US')} words\n`);
        } else {
            failed++;
            services.write(`FAIL  ${name} - ${problems.join('; ')}\n`);
        }
    }
    services.write(`${sample.length} books checked: ${sample.length - failed} ok, ${failed} failed\n`);
    return failed;
}


// The command line
async function main() {
    if (await checkCatalog(parseArgs(process.argv.slice(2))) > 0) {
        throw new Error('some books failed');
    }
}


if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main().catch((error) => {
        process.stderr.write(`error: ${error.message}\n`);
        process.exitCode = 1;
    });
}
