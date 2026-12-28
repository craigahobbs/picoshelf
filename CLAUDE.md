# CLAUDE.md

Notes for coding agents working in this repository.

## javascript-build

This is a [javascript-build](https://github.com/craigahobbs/javascript-build#readme) package. Read the javascript-build
skill before running tests, lint, or coverage, changing the Makefile, adding or upgrading a dependency, optimizing or
simplifying code, or preparing a release:
[`../javascript-build/SKILL.md`](../javascript-build/SKILL.md) if that file exists, otherwise
[https://raw.githubusercontent.com/craigahobbs/javascript-build/main/SKILL.md](https://raw.githubusercontent.com/craigahobbs/javascript-build/main/SKILL.md).

Local Makefile overrides:

- `GHPAGES_SRC` - `build/app/`
- `NODE_IMAGE` - `node:current` (not slim - the catalog builder and its tests need tar's `bzip2`)
- `USE_JSDOM` - jsdom is a development dependency (the app's tests, and `tools/catalog.js`)
- `LINT_ARGS` - also `tools/` and `static/sw.js`
- `COVER_ARGS` - also `tools/` and `static/sw.js` (100% coverage of the catalog builder and the service worker, too)
- `commit` also depends on `app`
- `superclean` also removes `cache/` (the catalog builder's cached pages and Ollama decisions - hours to rebuild)

Package-specific targets:

- `make app` - the site, `build/app/`: `static/index.html`, `lib/`, `data/catalog.json` and `data/covers/`, PicoVox
  (`node_modules/picovox/lib/` in `picovox/lib/`), the app's bare `picovox/...` imports rewritten to relative ones, and
  the service worker (`static/sw.js` - a classic script, linted, tested by `test/testServiceWorker.js` - with its
  version and file list written in - not the covers)
- `make run` - `make app`, then serve `build/app/` at http://localhost:8000/
- `make icons` - render `static/icon.svg` into the PNG icons (`static/*.png`) with javascript-build's icons target (`USE_ICONS`) - after changing the icon
- `make catalog` - rebuild `data/catalog.json` and `data/covers/` (`tools/catalog.js`; needs a local Ollama - a first
  build decides every candidate's genre and every book's narrator, hours on the GPU; under `caffeinate` on macOS). A
  rebuild is sticky: it keeps the existing catalog's Gutenberg and Wikisource books and their decisions (so without
  `cache/` it still decides only new books), refreshing their details; it fails rather than drop many of a source's
  books (`--allow-drops`); `--fresh` builds anew
- `make check-catalog` - check the catalog against its sources, live (`tools/checkcatalog.js` - a sample of each
  source's books read by the app's source code with the app's origin, and their covers as cross-site images); the
  builder's tests fake every site, so run this after a build

## Responsible Maintenance

This project follows [Responsible Maintenance](https://craigahobbs.github.io/responsible-maintenance/): 100% unit test
coverage, minimal total dependencies, pedantic static analysis, and no unused code. The javascript-build skill says how
each is carried out here. After a meaningful code change, run its profile-guided optimization loop and then its
simplification loop.

## Code

- `lib/` - the app (browser ES modules): `app.js` (the UI - importing it has no side effects; `main(window, overrides)`
  starts it, as `static/index.html` does, and the tests pass fakes for its services in `overrides`), `engine.js` (playback), `worker.js` and `renderworker.js`
  (the synthesis Web Workers), `store.js` and `bookcache.js` (browser storage), the book code (`catalog.js`, `xhtml.js`,
  `gutenberg.js`), and the book sources (`lib/sources/` - `standardebooks.js`, `gutenberg.js`, `wikisource.js`,
  `wikipedia.js`). The builder imports `lib/sources/wikisource.js` to measure Wikisource's works as the app reads them. PicoVox is imported bare (`picovox/lib/...`), so
  the code runs under Node's tests as is and `make app` makes the imports relative for the static site.
- `tools/` - the catalog builder (Node). Its tests (`test/testTools*.js`) never reach the network or Ollama: they set
  `PICOSHELF_CACHE` (the cache directory) and `PICOSHELF_CATALOG` (the catalog `tools/decide.js` reads) to temporary
  files, fake `fetch` in-process, and run the CLIs as child processes against a local fake Ollama (`OLLAMA_HOST`).
- `test/` - `node --test` unit tests; jsdom stands in for the browser.
