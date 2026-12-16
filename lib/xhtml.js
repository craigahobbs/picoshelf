// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

// XHTML and HTML to text for reading aloud - a Standard Ebooks book's single-page text (its sections and table of
// contents in one XHTML document) converted to paragraphs and chapters using the semantic markup (epub:type) that every
// Standard Ebooks production carries (the single page's book is its main element - the site's header and links are
// outside it), and other sources' HTML (Wikisource's pages - lib/sources/wikisource.js) with convertElement
//
// The text is paragraphs separated by blank lines, verse lines separated by single newlines: a title paragraph, a
// "By <author>." paragraph, then the book. Headings are paragraphs ending in a period, and each is a chapter,
// {title, char, level} - the heading without its period, its character offset in the text, and its level (1 or 2).
// Title pages, publishing information, tables of contents, notes, indexes, images, and note references are skipped.
//
// XML is parsed with the global DOMParser - browsers have one; in Node, install one (e.g. jsdom's).


// Namespaces
const nsEpub = 'http://www.idpf.org/2007/ops';


// Convert a book's XHTML document to {text, chapters, title, author} - the title paragraph is the title and subtitle,
// then the author's "By" paragraph
export function convertXhtml(xhtmlText, {title = '', subtitle = '', author = ''} = {}) {
    const doc = parseXml(xhtmlText);

    // The table of contents titles, for sections without a heading (e.g. a preface)
    const tocTitles = readTocTitles(doc);

    // Convert - title and author paragraphs, then the document
    const builder = createTextBuilder();
    const fullTitle = subtitle !== '' ? `${title}: ${subtitle}` : title;
    if (fullTitle !== '') {
        builder.paragraph(sentence(fullTitle));
    }
    if (author !== '') {
        builder.paragraph(sentence(`By ${author}`));
    }
    convertElement(doc.getElementsByTagName('main')[0] ?? doc.getElementsByTagName('body')[0] ?? doc.documentElement, builder, {tocTitles});
    return {'text': builder.text(), 'chapters': builder.chapters, title, author};
}


// Read the table of contents (the document's toc nav) - returns a Map of section id to title
function readTocTitles(doc) {
    const tocTitles = new Map();
    const toc = [...doc.getElementsByTagName('nav')].find((element) => epubTypes(element).includes('toc'));
    for (const link of toc?.getElementsByTagName('a') ?? []) {
        const href = link.getAttribute('href') ?? '';
        const id = href.startsWith('#') ? decodeURIComponent(href.slice(1)) : '';
        const title = collapseSpace(cleanText(link.textContent));
        if (id !== '' && title !== '' && !tocTitles.has(id)) {
            tocTitles.set(id, title);
        }
    }
    return tocTitles;
}


// The text builder - paragraphs joined by blank lines, and the chapter list
export function createTextBuilder() {
    const paragraphs = [];
    const chapters = [];
    let length = 0;

    // The next paragraph's character offset
    const nextChar = () => (length === 0 ? 0 : length + 2);

    // Add a paragraph - returns its character offset
    const paragraph = (text) => {
        const char = nextChar();
        length = char + text.length;
        paragraphs.push(text);
        return char;
    };
    return {
        paragraph,
        chapters,

        // Add a heading paragraph and its chapter
        heading(title, level) {
            chapters.push({title, 'char': paragraph(sentence(title)), level});
        },

        // Add a chapter starting at the next paragraph (its heading is in the text that follows)
        chapter(title, level) {
            chapters.push({title, 'char': nextChar(), level});
        },

        // The text
        text() {
            return paragraphs.join('\n\n');
        }
    };
}


// Sections that aren't read - title pages, publishing information, tables of contents, notes, and indexes
const skipTypes = new Set([
    'titlepage', 'halftitlepage', 'imprint', 'colophon', 'copyright-page', 'uncopyright', 'toc', 'loi', 'lot',
    'landmarks', 'endnotes', 'footnotes', 'rearnotes', 'footnote', 'endnote', 'index', 'glossary', 'bibliography',
    'z3998:frontispiece', 'cover', 'seriespage', 'errata', 'se:transcriber-note'
]);

// Elements whose content isn't read
const skipElements = new Set([
    'head', 'img', 'svg', 'math', 'figure', 'picture', 'audio', 'video', 'object', 'iframe', 'script', 'style',
    'template', 'noscript', 'canvas', 'map', 'button', 'input', 'select', 'textarea'
]);

// Block elements - each starts and ends a paragraph
const blockElements = new Set([
    'p', 'div', 'blockquote', 'header', 'footer', 'aside', 'nav', 'main', 'address', 'pre', 'ol', 'ul', 'li', 'dl',
    'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'caption', 'figcaption', 'hr', 'body', 'html', 'details',
    'summary', 'center'
]);

// Section labels for headings that are only an ordinal, by section epub:type - "I" in a chapter is "Chapter I"
const sectionLabels = [
    ['volume', 'Volume'], ['part', 'Part'], ['division', 'Part'], ['z3998:book', 'Book'], ['book', 'Book'],
    ['chapter', 'Chapter'], ['z3998:act', 'Act'], ['z3998:scene', 'Scene'], ['z3998:canto', 'Canto'],
    ['z3998:letter', 'Letter'], ['z3998:poem', 'Poem'], ['z3998:song', 'Song'], ['z3998:hymn', 'Hymn'],
    ['z3998:subchapter', 'Section']
];


// Convert an element's contents, adding their paragraphs and headings to the builder - tocTitles are the headings of
// sections without one, by id; skip(element) is true for another element whose content isn't read
export function convertElement(root, builder, {tocTitles = new Map(), skip = () => false} = {}) {
    let buffer = '';
    let headerDepth = 0;
    let cellStart = null;

    // End the current paragraph
    const flush = () => {
        const lines = cleanText(buffer).split('\n').map(collapseSpace).filter((line) => line !== '');
        buffer = '';
        if (lines.length !== 0) {
            // A paragraph in a section's header (e.g. "Extracts") ends with a period, like a heading
            const text = lines.join('\n');
            builder.paragraph(headerDepth !== 0 ? sentence(text) : text);
        }
    };

    // Walk an element's children - depth is the section nesting depth, types the nearest section's epub:type
    const walk = (element, depth, types) => {
        for (const node of element.childNodes) {
            // Text
            if (node.nodeType === 3 || node.nodeType === 4) {
                buffer += node.data.replace(/[ \t\r\n]+/g, ' ');
                continue;
            }
            if (node.nodeType !== 1) {
                continue;
            }

            // Skipped elements, sections, and note references
            const name = node.localName.toLowerCase();
            const nodeTypes = epubTypes(node);
            if (skipElements.has(name) || isNoteReference(node, nodeTypes) || node.hasAttribute('hidden') || skip(node)) {
                continue;
            }
            if (nodeTypes.some((type) => skipTypes.has(type))) {
                flush();
                continue;
            }

            // Line breaks (verse lines)
            if (name === 'br') {
                buffer += '\n';
                continue;
            }

            // Headings
            if (isHeading(node)) {
                flush();
                const {heading, subtitle} = readHeading(node, types);
                if (heading !== '') {
                    builder.heading(heading, Math.min(Math.max(depth, 1), 2));
                }
                if (subtitle !== '') {
                    builder.paragraph(sentence(subtitle));
                }
                continue;
            }

            // Sections - nested one deeper than their parent section
            if (name === 'section' || name === 'article') {
                flush();
                const sectionDepth = depth + 1;

                // A section without a heading takes its heading from the table of contents
                const tocTitle = node.id ? tocTitles.get(node.id) : undefined;
                if (tocTitle && !hasHeading(node)) {
                    builder.heading(tocTitle.replace(/\.$/, ''), Math.min(sectionDepth, 2));
                }
                walk(node, sectionDepth, nodeTypes);
                flush();
                continue;
            }

            // Table rows are paragraphs - in plays, "Persona: speech"
            if (name === 'tr') {
                flush();
                for (const cell of node.children) {
                    const isPersona = epubTypes(cell).includes('z3998:persona');
                    const before = buffer.trim();
                    if (before !== '') {
                        buffer = /[.,;:!?—]$/.test(before) ? `${before} ` : `${before}, `;
                    }
                    cellStart = buffer.length;
                    walk(cell, depth, types);
                    cellStart = null;
                    if (isPersona && buffer.trim() !== '') {
                        buffer = `${buffer.trim()}: `;
                    }
                }
                flush();
                continue;
            }

            // Blocks in a table cell (verse speeches in plays) are lines of the row's paragraph
            if (blockElements.has(name) && cellStart !== null) {
                if (buffer.slice(cellStart).trim() !== '') {
                    buffer += '\n';
                }
                walk(node, depth, types);
                continue;
            }

            // Blocks - a header's paragraphs end with a period
            if (blockElements.has(name)) {
                flush();
                headerDepth += name === 'header' ? 1 : 0;
                walk(node, depth, types);
                flush();
                headerDepth -= name === 'header' ? 1 : 0;
                continue;
            }

            // Inline
            walk(node, depth, types);
        }
    };

    walk(root, 0, []);
    flush();
}


// Is the element a heading - h1-h6 or hgroup?
function isHeading(element) {
    return /^(?:h[1-6]|hgroup)$/i.test(element.localName);
}


// Does a section have a heading - a heading child, or one in its header?
function hasHeading(section) {
    return [...section.children].some((child) =>
        isHeading(child) || (/^header$/i.test(child.localName) && [...child.children].some(isHeading)));
}


// Read a heading (h1-h6 or hgroup) - returns {heading, subtitle}
//
// Standard Ebooks headings mark their parts - "<span epub:type="se:label">Book</span> <span
// epub:type="z3998:ordinal">I</span>", or an hgroup of an ordinal heading and a title paragraph.
function readHeading(element, sectionTypes) {
    const parts = {'label': '', 'ordinal': '', 'title': '', 'subtitle': '', 'other': ''};

    // Collect the heading's text by part
    const collect = (node, part) => {
        for (const child of node.childNodes) {
            if (child.nodeType === 3 || child.nodeType === 4) {
                parts[part] += child.data;
            } else if (child.nodeType === 1) {
                const childTypes = epubTypes(child);
                const name = child.localName.toLowerCase();
                if (skipElements.has(name) || isNoteReference(child, childTypes)) {
                    continue;
                }
                if (name === 'br') {
                    parts[part] += ' ';
                    continue;
                }
                collect(child, headingPart(child, childTypes) ?? part);
                if (/^(h[1-6]|p|div)$/.test(name)) {
                    parts[part] += ' ';
                }
            }
        }
    };
    collect(element, headingPart(element, epubTypes(element)) ?? 'other');
    for (const part of Object.keys(parts)) {
        parts[part] = collapseSpace(cleanText(parts[part]));
    }

    // An ordinal alone takes its label from the section - "I" in a chapter is "Chapter I"
    let {label} = parts;
    if (parts.ordinal !== '' && label === '') {
        label = sectionLabels.find(([type]) => sectionTypes.includes(type))?.[1] ?? '';
    }
    const lead = [label, parts.ordinal].filter((text) => text !== '').join(' ');
    const name = [parts.title, parts.other].filter((text) => text !== '').join(' ');
    const heading = lead !== '' && name !== '' ? `${sentence(lead)} ${name}` : lead || name;
    return {'heading': heading.replace(/\.$/, ''), 'subtitle': parts.subtitle};
}


// The part of a heading an element marks - label, ordinal, title, subtitle, or null
function headingPart(element, types) {
    if (types.includes('se:label')) {
        return 'label';
    }
    if (types.includes('z3998:ordinal')) {
        return 'ordinal';
    }
    if (types.includes('subtitle') || element.getAttribute('role') === 'doc-subtitle') {
        return 'subtitle';
    }
    if (types.includes('title') || types.includes('fulltitle')) {
        return 'title';
    }
    return null;
}


// An element's epub:type tokens
function epubTypes(element) {
    const value = element.getAttributeNS(nsEpub, 'type') ?? element.getAttribute('epub:type') ?? '';
    return value.split(/\s+/).filter((type) => type !== '');
}


// Is the element a note reference (an endnote or footnote marker)?
function isNoteReference(element, types) {
    return types.includes('noteref') || element.getAttribute('role') === 'doc-noteref';
}


//
// Text utilities
//


// Parse XHTML - a document that isn't well-formed is parsed as HTML
function parseXml(text) {
    const parser = new globalThis.DOMParser();
    const doc = parser.parseFromString(text, 'application/xhtml+xml');
    return doc.getElementsByTagName('parsererror').length !== 0 ? parser.parseFromString(text, 'text/html') : doc;
}


// Remove invisible characters (word joiners, soft hyphens) and make unusual spaces plain spaces
function cleanText(text) {
    return text.replace(/[\u00AD\u200B\u2060\uFEFF]/g, '').replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ');
}


// Collapse runs of spaces and trim
function collapseSpace(text) {
    return text.replace(/\s+/g, ' ').trim();
}


// End text with a period, unless it already ends a sentence ("What Is Man?")
export function sentence(text) {
    return /[.!?…]['"’”)\]]*$/.test(text) ? text : `${text}.`;
}
