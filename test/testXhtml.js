// Licensed under the MIT License
// https://github.com/craigahobbs/picoshelf/blob/main/LICENSE

import {JSDOM} from 'jsdom';
import {strict as assert} from 'node:assert';
import {convertXhtml} from '../lib/xhtml.js';
import test from 'node:test';


// xhtml.js parses XML with the global DOMParser - jsdom's
globalThis.DOMParser = new JSDOM('').window.DOMParser;


// An XHTML document
function xhtml(body) {
    return '<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" ' +
        `xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Ignored</title></head>${body}</html>`;
}


test('convertXhtml, Standard Ebooks', () => {
    const document = xhtml(
        '<body><header><nav><ul><li><a href="/">Standard Ebooks</a></li></ul></nav></header><main>' +
        '<nav epub:type="landmarks"><ol><li><a href="#part-1">Landmark</a></li></ol></nav>' +
        '<nav epub:type="toc"><ol>' +
        '<li><a href="#preface">Preface.</a></li>' +
        '<li><a href="#preface">Duplicate</a></li>' +
        '<li><a href="#part-1">Part I</a></li>' +
        '<li><a href="#chapter-1-1">Chapter 1</a></li>' +
        '<li><a href="#chapter%2D1%2D2">The Second\u00AD Chapter</a></li>' +
        '<li><a>No Link</a></li>' +
        '<li><a href="other.xhtml#scene">Other File</a></li>' +
        '<li><a href="#scene"> </a></li>' +
        '</ol></nav>' +
        '<section id="titlepage" epub:type="frontmatter titlepage"><h1>The Book</h1></section>' +
        '<section id="preface" epub:type="frontmatter preface"><p>Some   preface\ntext.</p></section>' +
        '<section id="part-1" epub:type="bodymatter part z3998:fiction">' +
        '<h2 epub:type="z3998:ordinal">I</h2>' +
        '<section id="chapter-1-1" epub:type="chapter">' +
        '<hgroup><h3 epub:type="z3998:ordinal">I</h3>' +
        '<p epub:type="title">The Start<a href="#note-1" id="noteref-1" epub:type="noteref">1</a></p>' +
        '<p epub:type="subtitle">In Which Things Begin</p></hgroup>' +
        '<p>It was a dark night.<br/>\n  A second line.</p>' +
        '<p>Note<a role="doc-noteref">2</a> here. <img alt="An image"/><span hidden="hidden">Hidden.</span> ' +
        '<i>italic</i> word space\u2060.<!-- comment --><![CDATA[ More & more.]]></p>' +
        '<aside epub:type="endnote"><p>Skipped note.</p></aside>' +
        '<blockquote><p>A quote.</p></blockquote>' +
        '</section>' +
        '<section id="chapter-1-2" epub:type="chapter">' +
        '<header><p>Epigraph</p><p>Really?</p></header><p>Text two.</p></section>' +
        '</section>' +
        '<section id="chapter-1-3" epub:type="bodymatter chapter"><header><h2>What Is <abbr>Man</abbr>?</h2></header></section>' +
        '<article id="scene" epub:type="bodymatter z3998:scene">' +
        '<h3>Scene <b>1</b></h3>' +
        '<h4><img alt="Ornament"/></h4>' +
        '<h4 role="doc-subtitle">A Castle</h4>' +
        '<table><tbody>' +
        '<tr><td epub:type="z3998:persona">Hamlet</td><td>To be, or not to be.</td></tr>' +
        '<tr><td epub:type="z3998:persona">Horatio</td><td><p>Line one,</p><p>Line two.</p></td></tr>' +
        '<tr><td>Stage,</td><td>direction</td></tr>' +
        '<tr><td>Enter</td><td><i>Ghost</i></td></tr>' +
        '<tr><td epub:type="z3998:persona"> </td><td><p>Nobody</p></td></tr>' +
        '</tbody></table>' +
        '</article>' +
        '<section epub:type="bodymatter chapter"><h2><span epub:type="se:label">Book</span> <span epub:type="z3998:ordinal">II</span>' +
        '<br/><span epub:type="fulltitle">Two<!-- note --><![CDATA[ & Three]]></span></h2>' +
        '<h3><span epub:type="z3998:ordinal">IV</span><a epub:type="noteref">3</a><svg/></h3>' +
        '<h3><span epub:type="title">Just a Title</span><span epub:type="subtitle">With Subtitle</span></h3>' +
        '</section>' +
        '<section epub:type="backmatter appendix"><h3 epub:type="z3998:ordinal">V</h3></section>' +
        '<section id="endnotes" epub:type="backmatter endnotes"><p>Endnote.</p></section>' +
        '<section id="colophon" epub:type="backmatter colophon"><p>Colophon.</p></section>' +
        '</main></body>'
    );
    const result = convertXhtml(document, {'title': 'The Book', 'subtitle': 'A Story', 'author': 'Jane Doe and John Roe'});
    assert.equal(result.title, 'The Book');
    assert.equal(result.author, 'Jane Doe and John Roe');
    assert.deepEqual(result.text.split('\n\n'), [
        'The Book: A Story.',
        'By Jane Doe and John Roe.',
        'Preface.',
        'Some preface text.',
        'Part I.',
        'Chapter I. The Start.',
        'In Which Things Begin.',
        'It was a dark night.\nA second line.',
        'Note here. italic word space. More & more.',
        'A quote.',
        'The Second Chapter.',
        'Epigraph.',
        'Really?',
        'Text two.',
        'What Is Man?',
        'Scene 1.',
        'A Castle.',
        'Hamlet: To be, or not to be.',
        'Horatio: Line one,\nLine two.',
        'Stage, direction',
        'Enter, Ghost',
        'Nobody',
        'Book II. Two & Three.',
        'Chapter IV.',
        'Just a Title.',
        'With Subtitle.',
        'V.'
    ]);
    // A paragraph's character offset
    const paragraphs = result.text.split('\n\n');
    const chars = (paragraph) => paragraphs.slice(0, paragraphs.indexOf(paragraph)).reduce((total, text) => total + text.length + 2, 0);
    assert.deepEqual(result.chapters, [
        {'title': 'Preface', 'char': chars('Preface.'), 'level': 1},
        {'title': 'Part I', 'char': chars('Part I.'), 'level': 1},
        {'title': 'Chapter I. The Start', 'char': chars('Chapter I. The Start.'), 'level': 2},
        {'title': 'The Second Chapter', 'char': chars('The Second Chapter.'), 'level': 2},
        {'title': 'What Is Man?', 'char': chars('What Is Man?'), 'level': 1},
        {'title': 'Scene 1', 'char': chars('Scene 1.'), 'level': 1},
        {'title': 'Book II. Two & Three', 'char': chars('Book II. Two & Three.'), 'level': 1},
        {'title': 'Chapter IV', 'char': chars('Chapter IV.'), 'level': 1},
        {'title': 'Just a Title', 'char': chars('Just a Title.'), 'level': 1},
        {'title': 'V', 'char': chars('V.'), 'level': 1}
    ]);
    assert.equal(result.chapters[0].char, 47);
    assert.equal(result.text.slice(47, 55), 'Preface.');
});


test('convertXhtml, title and author', () => {
    const document = xhtml('<body><section epub:type="bodymatter"><p>Text.</p></section></body>');

    // The title and author
    assert.deepEqual(convertXhtml(document, {'title': 'First?', 'author': 'A'}), {
        'text': 'First?\n\nBy A.\n\nText.', 'chapters': [], 'title': 'First?', 'author': 'A'
    });

    // Neither - no title or author paragraphs
    assert.deepEqual(convertXhtml(document), {'text': 'Text.', 'chapters': [], 'title': '', 'author': ''});
});


test('convertXhtml, table of contents', () => {
    const sections = '<section id="one"><p>One.</p></section><section id="two"><p>Two.</p></section>';
    const links = '<ol><li><a href="#one">First</a></li><li><a href="#two">Second</a></li></ol>';

    // The toc nav in the main element (not the site's nav outside it, or the landmarks)
    let result = convertXhtml(xhtml(
        '<body><header><nav><a href="#two">Site</a></nav></header><main><nav epub:type="landmarks"><a href="#one">L</a></nav>' +
        `<nav epub:type="toc">${links}</nav>${sections}</main></body>`
    ), {'title': 'Book'});
    assert.equal(result.text, 'Book.\n\nFirst.\n\nOne.\n\nSecond.\n\nTwo.');
    assert.deepEqual(result.chapters, [{'title': 'First', 'char': 7, 'level': 1}, {'title': 'Second', 'char': 21, 'level': 1}]);

    // No toc nav - an untyped nav is text
    result = convertXhtml(xhtml(`<body><nav>${links}</nav>${sections}</body>`), {'title': 'Book'});
    assert.equal(result.text, 'Book.\n\nFirst\n\nSecond\n\nOne.\n\nTwo.');
});


test('convertXhtml, no body', () => {
    // An XML document without a body or main - its root element's text
    const document = '<?xml version="1.0"?><book xmlns="http://example.com/book"><p>The text.</p></book>';
    assert.deepEqual(convertXhtml(document), {'text': 'The text.', 'chapters': [], 'title': '', 'author': ''});
});


test('convertXhtml, not well-formed', () => {
    // Parsed as HTML
    const result = convertXhtml('<html><body><section epub:type="chapter"><h2>V</h2><p>Broken&nbsp;<br>text</p></section></body></html>');
    assert.equal(result.text, 'V.\n\nBroken\ntext');
    assert.deepEqual(result.chapters, [{'title': 'V', 'char': 0, 'level': 1}]);
});
