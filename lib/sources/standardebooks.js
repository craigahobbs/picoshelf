// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

// The Standard Ebooks source - read a catalog book's text for reading aloud
//
// Standard Ebooks (https://standardebooks.org) serves each book's whole text as one XHTML document - its "read online"
// single page (the catalog's book.text.url) - with Access-Control-Allow-Origin: *, so it's fetched directly from the
// browser and converted to text and chapters (lib/xhtml.js). (Its EPUB and other downloads lead to a "thank you" page
// first, with a short-lived download link, so the app doesn't use them.)

import {fetchResponse, readBody} from './download.js';
import {convertXhtml} from '../xhtml.js';


// Error messages
const errorOffline = 'Couldn\'t reach Standard Ebooks. Check your connection and try again.';
const errorUnavailable = 'This book isn\'t available from Standard Ebooks.';


// The source
export const source = {
    'id': 'standardebooks',
    load
};


// A catalog book's text for reading aloud and display - {text, chapters, title, author}; onProgress(loadedBytes,
// totalBytes or null) while downloading
async function load(book, onProgress) {
    const url = book?.text?.url;
    if (!url) {
        throw new Error(errorUnavailable);
    }
    const response = await fetchResponse(url, {}, errorOffline);
    if (!response.ok || !/xhtml|xml|html/i.test(response.headers.get('Content-Type') ?? '')) {
        // (the error page's body isn't read)
        await response.body?.cancel();
        if (response.ok || response.status === 404 || response.status === 410) {
            throw new Error(errorUnavailable);
        }
        throw new Error(`The book couldn't be downloaded (error ${response.status}) - try again later.`);
    }

    // The total is unknown for a cross-origin response - the site compresses its pages, and hides their encoding
    const isLengthKnown = response.type !== 'cors' || response.headers.get('Content-Encoding') === 'identity';
    const bytes = await readBody(response, onProgress, errorOffline, isLengthKnown);

    // Convert the text - a page without the book's body matter (e.g. an error or "thank you" page) isn't the book
    const text = new TextDecoder('utf-8').decode(bytes);
    if (!/epub:type="[^"]*\bbodymatter\b/.test(text)) {
        throw new Error(errorUnavailable);
    }
    return convertXhtml(text, book);
}
