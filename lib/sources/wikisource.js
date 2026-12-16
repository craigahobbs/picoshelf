// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

// The Wikisource source - English Wikisource's proofread works for reading aloud
//
// Wikisource's API sends CORS headers (origin=*), so a catalog book's pages are fetched from the browser: the work's
// page (the book's id - its title), and its chapters - the subpages it links, in order (and theirs, one level deeper).
// Each page is the action API's parsed HTML, converted to paragraphs (lib/xhtml.js) without Wikisource's header, page
// numbers, notes, and license; each subpage is a chapter. The catalog builder (tools/catalog.js) reads works with
// readWork too, so the catalog's word counts and quality checks are of the text the app reads.

import {convertElement, createTextBuilder, sentence} from '../xhtml.js';
import {fetchResponse} from './download.js';


// The API, and the app's identification (Wikimedia's API etiquette - a browser can't set User-Agent)
const apiUrl = 'https://en.wikisource.org/w/api.php';
const requestHeaders = {'Api-User-Agent': 'PicoShelf (https://craigahobbs.github.io/picoshelf/)'};

// The pages fetched at once, and the subpage levels read (a work's books, then their chapters)
const pageConcurrency = 4;
const subpageDepth = 2;

// Error messages
const errorOffline = 'Couldn\'t reach Wikisource - check your connection and try again.';
export const errorMissing = 'This book isn\'t on Wikisource.';


// The source
export const source = {
    'id': 'wikisource',
    load
};


// A catalog book's text for reading aloud and display - {text, chapters, title, author}; onProgress(loadedPages,
// totalPages or null) while downloading
function load(book, onProgress) {
    return readWork(book, fetchPage, onProgress);
}


// Fetch a page's parsed HTML from the API - {title, html}, or null if there's no such page
async function fetchPage(title) {
    const query = new URLSearchParams({
        'action': 'parse', 'page': title, 'prop': 'text', 'redirects': '1', 'disablelimitreport': '1', 'disableeditsection': '1',
        'format': 'json', 'formatversion': '2', 'origin': '*'
    });
    const response = await fetchResponse(`${apiUrl}?${query}`, {'headers': requestHeaders}, errorOffline);
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Wikisource couldn't be reached (error ${response.status}) - try again later.`);
    }
    const data = await response.json();
    if (data.error?.code === 'missingtitle') {
        return null;
    }
    if (data.parse === undefined) {
        throw new Error(`Wikisource couldn't be reached (${data.error?.code ?? 'no page'}) - try again later.`);
    }
    return {'title': data.parse.title, 'html': data.parse.text};
}


// The elements of a Wikisource page that aren't read - its header, page numbers, and other matter not exported (the site's
// own "ws-noexport"), notes and references, license, hatnotes, and hidden elements
const skipClasses = [
    'ws-noexport', 'noprint', 'licensetpl', 'licenseContainer', 'mw-editsection', 'reference', 'references',
    'mw-references-wrap', 'hatnote', 'dablink', 'authority-control', 'toc', 'wst-dhr'
];
function isSkipped(element) {
    return skipClasses.some((name) => element.classList.contains(name)) || /display\s*:\s*none/i.test(element.getAttribute('style') ?? '');
}


// A page's content - its parsed HTML's root element
function pageContent(html) {
    const doc = new globalThis.DOMParser().parseFromString(html, 'text/html');
    return doc.querySelector('.mw-parser-output') ?? doc.body;
}


// A page's subpages - the work's pages (under its title) that the page's content links (not its header's), in order,
// with their link text - other than those seen (each added)
export function pageSubpages(content, workTitle, seen) {
    const prefix = `${workTitle}/`;
    const subpages = [];
    for (const link of content.querySelectorAll('a[href^="/wiki/"]')) {
        let skipped = false;
        for (let element = link; element !== null && element !== content; element = element.parentElement) {
            skipped ||= isSkipped(element);
        }
        const linked = decodeURIComponent(link.getAttribute('href').slice('/wiki/'.length).split('#')[0]).replaceAll('_', ' ');
        if (!skipped && linked.startsWith(prefix) && linked.length > prefix.length && !seen.has(linked)) {
            seen.add(linked);
            subpages.push({'title': linked, 'label': link.textContent.replace(/\s+/g, ' ').trim()});
        }
    }
    return subpages;
}


// A page's section name - its header's (Wikisource's header names a chapter's section), else its link's text, else its
// title's last part (not a page number - a table of contents often links a chapter's page number)
function sectionName(content, subpage) {
    const header = content.querySelector('.header-section-text')?.textContent.replace(/\s+/g, ' ').trim() ?? '';
    return [header, subpage.label].find((name) => /\p{L}/u.test(name)) ?? subpage.title.slice(subpage.title.lastIndexOf('/') + 1);
}


// Fetch tree nodes' pages, pageConcurrency at once - each node's content (null if it's missing); onFetched() after each.
// A failed fetch stops the others taking more pages, and its error is thrown once those under way are done (so none is
// left running).
async function fetchNodes(nodes, fetchPageFn, onFetched) {
    let next = 0;
    const errors = [];
    const worker = async () => {
        while (errors.length === 0 && next < nodes.length) {
            const node = nodes[next++];
            try {
                const subpage = await fetchPageFn(node.title);
                node.content = subpage === null ? null : pageContent(subpage.html);
                onFetched();
            } catch (error) {
                errors.push(error);
            }
        }
    };
    await Promise.all(Array.from({'length': Math.min(pageConcurrency, nodes.length)}, worker));
    if (errors.length > 0) {
        throw errors[0];
    }
}


// Read a work - {text, chapters, title, author}: the title and author paragraphs, then the work's page, or its
// subpages - fetchPage(title) returns a page ({title, html}) or null if it's missing; onProgress(loadedPages,
// totalPages) as pages are read
export async function readWork(book, fetchPageFn, onProgress = () => null) {
    const page = await fetchPageFn(book.id);
    if (page === null) {
        throw new Error(errorMissing);
    }

    // The work's pages - each a tree node: {title, label, content, children}
    const progress = {'loaded': 1, 'total': 1};
    onProgress(1, null);
    const root = {'title': page.title, 'label': '', 'content': pageContent(page.html), 'children': []};
    const seen = new Set([root.title]);
    let level = [root];
    for (let depth = 1; depth <= subpageDepth && level.length !== 0; depth++) {
        const nodes = level.flatMap((node) => {
            node.children = pageSubpages(node.content, root.title, seen).map((subpage) => ({...subpage, 'content': null, 'children': []}));
            return node.children;
        });
        progress.total += nodes.length;
        onProgress(progress.loaded, progress.total);
        await fetchNodes(nodes, fetchPageFn, () => {
            progress.loaded++;
            onProgress(progress.loaded, progress.total);
        });
        level = nodes.filter((node) => node.content !== null);
    }

    // The text - a page with subpages is read as its subpages (each a chapter, its subpages' level one deeper), else as
    // its content
    const builder = createTextBuilder();
    if (book.title) {
        builder.paragraph(sentence(book.title));
    }
    if (book.author) {
        builder.paragraph(sentence(`By ${book.author}`));
    }
    const readNode = (node, chapterLevel) => {
        const children = node.children.filter((child) => child.content !== null);
        if (node !== root) {
            builder.chapter(sectionName(node.content, node), Math.min(chapterLevel, 2));
        }
        if (children.length !== 0) {
            for (const child of children) {
                readNode(child, chapterLevel + 1);
            }
        } else {
            convertElement(node.content, builder, {'skip': isSkipped});
        }
    };
    readNode(root, 0);

    // A chapter without text before the next at its level or above (an empty page) is left out
    const text = builder.text();
    const chapters = builder.chapters.filter((chapter, index) => {
        const next = builder.chapters[index + 1];
        return chapter.char < text.length && (next === undefined || next.char > chapter.char || next.level > chapter.level);
    });
    return {text, chapters, 'title': book.title ?? page.title, 'author': book.author ?? ''};
}
