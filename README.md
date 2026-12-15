# PicoShelf

[![Responsible Maintenance](https://craigahobbs.github.io/responsible-maintenance/badge.svg)](https://craigahobbs.github.io/responsible-maintenance/)

**Classic books, read aloud. Right in your browser.**

PicoShelf is an audiobook player for public-domain books (Standard Ebooks, Project Gutenberg, and Wikisource) and
Wikipedia's articles. Each book is fetched
from its source and read aloud by [PicoVox](https://github.com/craigahobbs/picovox)
([npm](https://www.npmjs.com/package/picovox)) - realistic speech synthesis in pure JavaScript, about a megabyte -
synthesized on your device, in a Web Worker. No server, no recorded speech, no runtime dependencies beyond PicoVox.

It is a static site, published with GitHub Pages: `make app` builds it into `build/app/` (`index.html`, the app, the
catalog and its Standard Ebooks covers, and PicoVox), and `make gh-pages` publishes it.

## Links

A book's address is its link, and it follows the listener's section - share it from the player's share button, or
copy it from the address bar. The link's hash parameters (key=value pairs joined by "&", URL-encoded, as
[MarkdownUp](https://github.com/craigahobbs/markdown-up)'s) name the book and, optionally, the section and the place:

- `book` - the book's id, stable across catalog builds: `pg` and its Project Gutenberg ebook number (`pg1342`),
  `se.` and its Standard Ebooks path with dots for slashes (`se.jane-austen.pride-and-prejudice`), `ws.` and a
  Wikisource work's title as Wikisource's links write it (`ws.Red_Harvest_(1929)`), or `wp.` and a Wikipedia article's
  title (`wp.Moby-Dick`, `wp.Herman_Melville`)
- `section` - the section's number in the book's contents (its sections and subsections in order, from 1)
- `char` - a place in the book - its character offset in the book's text (the share sheet's "This place" - the
  listener's sentence); the link opens there, not at the listener's place

For example, `#book=se.miguel-de-cervantes-saavedra.don-quixote.john-ormsby&section=12` opens Don Quixote at its fifth
chapter - or at the listener's place, if that is in the section.

The library's authors and genres have links too - the address follows the author or genre last opened in the Library
(not My Library), so copy it from the address bar:

- `author` - an author's books (`#author=Jane%20Austen`) - the library's Authors view, focused on the author
- `genre` - a genre's books, by its key in the catalog's `genres` (`#genre=mystery`) - the Genres view, focused on the
  genre

A link to an author or a genre - pasted, or My Library's and a book's details' "More by" links - shows that group alone,
under its name and book count, from the top of the page. Its "All authors" (or "All genres") shows every group, the
linked one open and scrolled to; a search, or another scope or view, also ends the focus.

## Layout

PicoShelf is a [javascript-build](https://github.com/craigahobbs/javascript-build#readme) package.

- `static/index.html` - the page; `static/icon.svg` - the icon (a talking book - the browser tab's), its PNGs for the home
  screen and the web app manifest (`static/manifest.webmanifest`) rendered from it (`make icons`), and the service
  worker (`static/sw.js`)
- `lib/` - the app: `app.js` (the library and the player), `engine.js` (playback), `worker.js` and `renderworker.js`
  (the synthesis worker runs the voice network and its render worker the synthesizer, at once on two cores),
  `store.js` and `bookcache.js` (the listener's places and the downloaded books, in browser storage), the catalog and
  book-format code (`catalog.js` - catalog search; `gutenberg.js` - Gutenberg text cleanup; `xhtml.js` - a book's
  XHTML read as text and chapters), and the book sources (`lib/sources/` - Standard Ebooks (each book's single-page
  text), Project Gutenberg, Wikisource (a work's page and its subpages, from Wikisource's CORS-enabled API), and the
  Wikipedia shelf,
  `wikipedia.js` - live, from Wikipedia's CORS-enabled APIs: today's featured and most-read articles, search, and an
  article's plain text, its sections the chapters, read by default by Michael - of the best-measured voices on
  encyclopedia prose; CC BY-SA, credited on each article)
- `test/` - the unit tests of the app and the tools (`node --test`, with jsdom for the browser; 100% coverage)
- `data/catalog.json` - the book catalog, each book with its narrator's voice and its genres (`make catalog`), and
  `data/covers/` - the Standard Ebooks books' covers (Standard Ebooks refuses other sites' cover requests)
- `tools/` - the catalog builder (`catalog.js` - every Standard Ebooks book, Project Gutenberg's books balanced by
  genre, and Wikisource's proofread books; `gutenbergrdf.js` reads Gutenberg's catalog and `quality.js` judges each
  text; everything it fetches is cached under `cache/catalog/`), its live check (`checkcatalog.js`), and the decisions a local Ollama decision model makes about each book
  (`decide.js`): its narrator (`voicecast.js`; `voicelabels.json`, 132 hand-cast books, scores the decision models) and
  its genres (`genres.js`)
- `package.json` - the PicoVox dependency (`picovox`) and the development dependencies
- `Makefile` - javascript-build's targets (`make commit` - the tests, lint, documentation, and 100% coverage), and
  `make app`, `make run`, `make catalog`, and `make check-catalog`

## The catalog and its narrators

`make catalog` rebuilds `data/catalog.json` (`node tools/catalog.js`; `--cache-only` builds from the cache alone) - a
catalog of 5,000 books (`--books`): every Standard Ebooks book, Project Gutenberg's books chosen by genre, and
Wikisource's books. Each
genre gets a share of the catalog by the square root of its popularity (its Gutenberg candidates' downloads) and at
least 40 books, filled with its most-downloaded books - so popular genres get more books, and small ones aren't
starved. The candidates are the 16,000 most-downloaded English Gutenberg books (`--gutenberg`) in the GITenberg mirror
(the app reads Gutenberg's texts there - gutenberg.org doesn't allow browsers to fetch them), from Gutenberg's own
catalog file (`rdf-files.tar.bz2`), without reference works, Standard Ebooks duplicates, or less popular editions.

A rebuild keeps the catalog it replaces: its Gutenberg and Wikisource books stay, with their genres and narrators, while
their sources still have them (a Gutenberg book that becomes a Standard Ebooks book gives way to it), and Gutenberg's
candidates only fill the catalog's room - so a listener's books don't come and go between builds, and only new books
need decisions. The kept books' details (titles, descriptions, covers) are their sources' current ones. The build logs
the books added and dropped, and fails rather than drop more than a few of a source's books (25, or 5% of them) - a
source that changed its pages is likelier than its books gone - unless `--allow-drops`. `--fresh` builds anew. On
macOS, `make catalog` keeps the computer awake (`caffeinate`) - idle sleep would pause the build.

`make check-catalog` (`node tools/checkcatalog.js`) checks the catalog against its sources, live: a sample of each
source's books (`--count`, 8) read by the app's own source code, each request made with the app's origin (its response
needing the CORS headers that let the app's page read it), and each cover requested as the app's page requests an
image from another site. The builder's tests fake every site, so this is what finds a source's change - as when
Standard Ebooks' downloads began to need a "thank you" page and its covers refused other sites. Run it after a build,
and now and then.

Wikisource's books are its proofread (or validated) works with a Wikipedia article (Wikidata's sitelink badges, 819 or
so), not already in the catalog, of at least 10,000 words (`--wikisource` limits the candidates). They add works
Gutenberg lacks, like those of 1929 and 1930. Each is ranked with the other books by an estimate of its Gutenberg
downloads - those of the Gutenberg books whose Wikipedia articles' page views are nearest its own - and described by its
article's introduction.

The Standard Ebooks books' covers are saved in `data/covers/standardebooks/`, as Standard Ebooks refuses their requests
from other sites.

Each chosen text must read well aloud (`tools/quality.js`, measured on the text as the app prepares it): not under 500
or over 500,000 words, and not dense with bracketed notes, stray markup, numbers inside words, mangled characters, or
tables - which turns away variorum and annotated editions, reference compilations, and garbled texts (about one in ten
of the most popular). A rejected book is replaced by its genre's next candidate. The build logs each genre's books,
candidates tried, and why any were turned away.

Each book's default narrator is cast by a local [Ollama](https://ollama.com) decision model,
`kev:9b-nvfp4` (`ollama pull kev:9b-nvfp4`, with Ollama running): it answers a choice of the ten designed voices, each
with casting notes fitted to how PicoVox 2.0 speaks it, about the book's title, author, subjects, and description - Pride
and Prejudice gets Helen, a low, grounded voice, and Moby Dick gets Robert, a deep, grave one. The casts are cached by model,
casting notes, and book, and a rebuild keeps the catalog's casts, so it casts only new books. `node tools/voicecast.js --eval --model <model>` scores a decision model on the
hand-cast books; `--book <title>` shows a book's cast. A listener's voice and speed for a book override its defaults
(the cast voice, at 1×), and the Narrator sheet resets them.

The same decision model chooses each book's genres (`tools/genres.js`): one choice of 23 genres - Adventure, Mystery &
Crime, Poetry, Children's, ... - about the book's catalog entry, the book's genres its choice and up to two others it
finds nearly as likely (Alice's Adventures in Wonderland is Children's and Fantasy). `node tools/genres.js --book
<title>` shows a book's.

## The library

The library is the whole catalog (Library) or the books you've opened (My Library, most recent first), searched by
title, author, and subject, and shown three ways: all its books, by author (by surname - a book with several authors
under each), or by genre; an author or a genre opens to its books. A book's info button (or, in the player, its cover)
shows its details - its description, genres, and subjects, an estimated listening time (at the narrator's default pace),
and a link to its page at its source - with Listen and More by its author. The book playing is in the player bar at the
bottom - close it there (×) to stop, its place kept in My Library. Scrolled far down a long list, a back-to-top button
appears at the bottom right.

## PicoVox

The app imports PicoVox by its package name (`import ... from 'picovox/lib/synthesis.js'`), from `node_modules`. A
static site can't resolve bare imports, so `make app` copies the package's `lib/` into the site (`picovox/lib/`) and
rewrites the app's imports to relative ones. To update PicoVox, change its version in `package.json` (`~1.6` takes the
latest 1.6 release) and rebuild (`make clean app`).

## Offline

A service worker (`static/sw.js`) caches the site - the app, PicoVox and its models, and the catalog (its covers as
they're shown) - so PicoShelf
opens without a connection after one visit online, and the books you've opened (kept in the browser's IndexedDB) play
offline. It answers from the network when it can, so a new version is used at once; `make app` writes its version (a
hash of the site's files) and its file list.

## Running locally

```sh
make run
```

then open http://localhost:8000/ (`make run` builds the site and serves `build/app/`).

## Development

PicoShelf is developed using [javascript-build](https://github.com/craigahobbs/javascript-build#readme).

```sh
make commit
```

runs the unit tests, lint, the documentation build, and the 100% code coverage check, and builds the site.
