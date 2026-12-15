// The audiobook player - a library (continue listening, your books, and finding books in the catalog of public-domain
// books - data/catalog.json, built offline by tools/catalog.js; each book's text is fetched from its source) and a
// player (play/pause, back and forward, with contents, bookmarks, and the narrator's voice and speed). The listener's
// place in every book is kept in browser storage, so reloading or leaving and coming back resumes where they were.

import {articleBook, searchArticles, thumbnailUrl, todaysArticles, source as wikipedia} from './sources/wikipedia.js';
import {bookAuthors, findBook, groupByAuthor, groupByGenre, listBooks, matchBooks} from './catalog.js';
import {deleteCachedBook, getCachedBook, putCachedBook} from './bookcache.js';
import {loadState, newId, saveState} from './store.js';
import {Engine} from './engine.js';
import {source as gutenberg} from './sources/gutenberg.js';
import {source as standardEbooks} from './sources/standardebooks.js';
import {voiceTable} from '../picovox/lib/synthesis.js';
import {source as wikisource} from './sources/wikisource.js';


// The narrator speeds and voices
const speeds = [0.8, 1, 1.1, 1.2, 1.5];
// (the app's keys for PicoVox's male and female voices are neural-male and neural-female - listeners' saved settings -
// and the app names them John and Mary; the designed voices are PicoVox's keys)
const plainVoices = {'male': 'John', 'female': 'Mary'};
const voiceChoices = voiceTable.map(({key, label, sex, description}) => (key in plainVoices ?
    {'value': `neural-${key}`, 'label': plainVoices[key], sex, description} : {'value': key, label, sex, description}));
// A book's narrator by default - the catalog's voice for it (cast by tools/voicecast.js), at normal speed
const fallbackVoice = 'neural-male';
const defaultRate = 1;

// The books shown at once (and per More)
const pageSize = 24;

// The Wikipedia articles' genre (my library's Genres view)
const wikipediaGenre = 'wikipedia';

// A book's listening time - its words at the narrator's default pace: 14 characters a second at 1× (the engine's
// defaultCharsPerSecond, before it measures the voice), a word about 6 characters with its space
const narratorCharsPerSecond = 14;
const charsPerWord = 6;

// The book sources' names and their book pages
const bookSourceNames = {
    'standardebooks': 'Standard Ebooks', 'gutenberg': 'Project Gutenberg', 'wikisource': 'Wikisource', 'wikipedia': 'Wikipedia'
};
const sourcePages = {
    'standardebooks': (id) => `https://standardebooks.org${id}`,
    'gutenberg': (id) => `https://www.gutenberg.org/ebooks/${id}`,
    'wikisource': (id) => `https://en.wikisource.org/wiki/${encodeURIComponent(id.replaceAll(' ', '_'))}`,
    'wikipedia': (id) => `https://en.wikipedia.org/wiki/${encodeURIComponent(id.replaceAll(' ', '_'))}`
};

// A section back goes to the section's start from more than this many characters into it, else to the previous section
const sectionRestartChars = 120;


// A book's key - its source and id
function bookKey(book) {
    return `${book.source}:${book.id}`;
}


// A book's link id - stable across catalog builds: its Project Gutenberg ebook number (pg1342), its Standard Ebooks
// path (se.jane-austen.pride-and-prejudice - the path's segments are lowercase letters, digits, hyphens, and
// underscores, so the id needs no URL encoding), or a Wikisource work's or Wikipedia article's title, as their links
// write it (ws.Red_Harvest_(1929), wp.Moby-Dick, wp.Herman_Melville)
function linkId(book) {
    if (book.source === 'gutenberg') {
        return `pg${book.id}`;
    }
    if (book.source === 'wikisource' || book.source === 'wikipedia') {
        return `${book.source === 'wikisource' ? 'ws' : 'wp'}.${book.id.replaceAll(' ', '_')}`;
    }
    return `se.${book.id.replace(/^\/ebooks\//, '').replaceAll('/', '.')}`;
}


// A link's library group - {view, key}: an author's books (#author=NAME) or a genre's (#genre=KEY) - or null
function linkGroup(params) {
    if (params.author) {
        return {'view': 'authors', 'key': params.author};
    }
    return params.genre ? {'view': 'genres', 'key': params.genre} : null;
}


// A link id's book - {source, id}, or null
function linkBook(id) {
    const gutenbergMatch = /^pg(\d+)$/.exec(id);
    if (gutenbergMatch !== null) {
        return {'source': 'gutenberg', 'id': gutenbergMatch[1]};
    }
    const wikiMatch = /^(wp|ws)\.(.+)$/.exec(id);
    if (wikiMatch !== null) {
        return {'source': wikiMatch[1] === 'ws' ? 'wikisource' : 'wikipedia', 'id': wikiMatch[2].replaceAll('_', ' ')};
    }
    const seMatch = /^se\.([a-z0-9_-]+(?:\.[a-z0-9_-]+)+)$/.exec(id);
    return seMatch === null ? null : {'source': 'standardebooks', 'id': `/ebooks/${seMatch[1].replaceAll('.', '/')}`};
}


// The hash parameters - key=value pairs joined by "&", their keys and values URL-encoded (as MarkdownUp's); a part
// without "=" is ignored
function decodeHash(hash) {
    const params = {};
    for (const part of hash.replace(/^#/, '').split('&')) {
        const equal = part.indexOf('=');
        if (equal > 0) {
            try {
                params[decodeURIComponent(part.slice(0, equal))] = decodeURIComponent(part.slice(equal + 1));
            } catch {
                // A malformed escape - the part is ignored
            }
        }
    }
    return params;
}


// Encode hash parameters (null values left out)
function encodeHash(params) {
    return Object.entries(params).filter(([, value]) => value !== null).
        map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
}


// Format the time left
function formatRemaining(seconds) {
    if (!(seconds > 0)) {
        return '';
    }
    const minutes = Math.round(seconds / 60);
    if (minutes < 1) {
        return 'Less than a minute left';
    }
    if (minutes < 60) {
        return `${minutes} min left`;
    }
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}


// A book's estimated listening time from its words ("About 9 hours", "About 1½ hours", "About 40 minutes") - to the
// minute under 10 minutes, to 5 minutes under an hour, to the half hour under 3 hours, else to the hour; '' without words
function formatListeningTime(words) {
    if (!(words > 0)) {
        return '';
    }
    const minutes = words * charsPerWord / narratorCharsPerSecond / 60;
    if (minutes < 10) {
        const rounded = Math.max(1, Math.round(minutes));
        return rounded === 1 ? 'About 1 minute' : `About ${rounded} minutes`;
    }
    if (Math.round(minutes / 5) * 5 < 60) {
        return `About ${Math.round(minutes / 5) * 5} minutes`;
    }
    const hours = minutes / 60;
    const rounded = hours < 3 ? Math.round(hours * 2) / 2 : Math.round(hours);
    const whole = Math.floor(rounded);
    const label = rounded === whole ? String(whole) : `${whole}½`;
    return rounded === 1 ? 'About 1 hour' : `About ${label} hours`;
}


// A link's starting place - its place (if in the text), else its section's start (sectionStart)
function linkStart(chapters, section, linkChar, textLength, char) {
    return linkChar !== null && linkChar < textLength ? linkChar : sectionStart(chapters, section, char);
}


// A linked section's starting place - the listener's place if it's in the section (or there's no such section), else
// the section's start
function sectionStart(chapters, section, char) {
    const chapter = section === null ? undefined : chapters[section - 1];
    if (chapter === undefined) {
        return char;
    }
    const next = chapters[section];
    return char >= chapter.char && (next === undefined || char < next.char) ? char : chapter.char;
}


// The offered speed nearest a speed (a speed the app no longer offers - 1.4x, say - becomes its nearest)
function nearestSpeed(rate) {
    return speeds.reduce((best, speed) => (Math.abs(speed - rate) < Math.abs(best - rate) ? speed : best));
}


// The app's services - the playback engine (its class), the book sources, Wikipedia's shelf, the downloaded-book cache,
// and the listener's stored state
const defaultServices = {
    Engine, 'sources': [standardEbooks, gutenberg, wikisource, wikipedia], todaysArticles, searchArticles,
    getCachedBook, putCachedBook, deleteCachedBook, loadState, saveState, newId
};


// Start the app in a window (its page, static/index.html) - overrides replace the app's services (defaultServices)
export function main(window, overrides = {}) {
    const services = {...defaultServices, ...overrides};
    const {document, history, navigator} = window;

    // The book sources' loaders, and the catalog (loaded at startup - its covers in the site, as covers/..., made URLs)
    const loaders = Object.fromEntries(services.sources.map((source) => [source.id, source]));
    let catalog = null;
    let catalogError = null;
    const catalogUrl = new URL('../data/catalog.json', import.meta.url);
    const catalogPromise = window.fetch(catalogUrl).then((response) => {
        if (!response.ok) {
            throw new Error(`The book catalog couldn't be loaded (${response.status}).`);
        }
        return response.json();
    }).then((loaded) => ({
        ...loaded, 'books': loaded.books.map((book) => (book.cover ? {...book, 'cover': new URL(book.cover, catalogUrl).href} : book))
    }));

    // A book's catalog entry, or null (also if the catalog failed to load)
    async function catalogBook(source, id) {
        return findBook(await catalogPromise.catch(() => ({'books': []})), source, id);
    }


    // Elements
    const element = (id) => document.getElementById(id);
    const libraryView = element('libraryView');
    const playerView = element('playerView');
    const miniPlayer = element('miniPlayer');
    const miniPlayerInner = element('miniPlayerInner');
    const scopeTabs = element('scopeTabs');
    const viewTabs = element('viewTabs');
    const searchForm = element('searchForm');
    const searchInput = element('search');
    const sourceNote = element('sourceNote');
    const results = element('results');
    const resultsStatus = element('resultsStatus');
    const moreButton = element('more');
    const toTopButton = element('toTop');
    const playerCover = element('playerCover');
    const bookTitle = element('bookTitle');
    const bookAuthor = element('bookAuthor');
    const chapterTitle = element('chapterTitle');
    const sentence = element('sentence');
    const progressBar = element('progressBar');
    const progressFill = element('progressFill');
    const percentLabel = element('percent');
    const remainingLabel = element('remaining');
    const playPauseButton = element('playPause');
    const sectionBackButton = element('sectionBack');
    const sectionForwardButton = element('sectionForward');
    const playerStatus = element('playerStatus');
    const sheet = element('sheet');
    const sheetTitle = element('sheetTitle');
    const sheetBody = element('sheetBody');


    // State - the persisted state, the open book ({key, book (as opened), chapters, loading, progress, error, playWhenLoaded,
    // section, char, defaultVoice}), and the browse results
    const state = services.loadState();
    // The narrator was one setting for every book - each book listened to keeps it (as the listener's choice for the
    // book), so no book's narrator changes mid-book. Listeners who chose a classic (rule) voice get its neural counterpart.
    if (state.settings !== undefined) {
        const classicVoices = {'male': 'neural-male', 'female': 'neural-female'};
        const {voice, rate} = state.settings;
        const savedVoice = voiceChoices.some(({value}) => value === voice) ? voice : (classicVoices[voice] ?? fallbackVoice);
        for (const book of Object.values(state.books).filter((item) => item.char > 0)) {
            book.voice ??= savedVoice;
            book.rate ??= typeof rate === 'number' ? nearestSpeed(rate) : defaultRate;
        }
        delete state.settings;
    }
    // The library's scope (the whole library or my library) and view (all books, by author, or by genre)
    delete state.sourceTab;
    state.scope = ['library', 'wikipedia', 'mine'].includes(state.scope) ? state.scope : 'library';
    state.libraryView = ['all', 'authors', 'genres'].includes(state.libraryView) ? state.libraryView : 'all';
    // A Wikipedia article's cover saved at a thumbnail width Wikimedia no longer serves (an older search's 200px) - the
    // next width it does
    for (const book of Object.values(state.books).filter((item) => item.cover)) {
        book.cover = thumbnailUrl(book.cover);
    }
    let current = null;
    // (linkedGroup - the library group the address names, the one last opened; focus - the linked group the library shows
    // alone ({view, key}), or null; and revealGroup - a group's id, to scroll to when it's shown)
    const browseState = {
        'query': '', 'page': 1, 'books': [], 'error': null, 'openGroups': new Set(), 'scroll': 0, 'linkedGroup': null,
        'focus': null, 'revealGroup': null
    };
    // (a search waiting for a pause in the typing; and the library's address returned to from the player - its hashchange
    // isn't a link followed)
    let searchTimer = null;
    let returnedHash = null;
    let lastSave = 0;
    // (?slowdown=N stretches synthesis N times - to reproduce a device slower than real time; ?model=<name> speaks with a
    // development voice model, app-models/<name>.js beside index.html - a training checkpoint, say - on a development server)
    const appParameters = new URLSearchParams(window.location.search);
    const slowdown = Number(appParameters.get('slowdown')) || 1;
    const modelName = appParameters.get('model');
    const voiceModelUrl = modelName !== null && /^[a-z0-9-]+$/.test(modelName) ?
        new URL(`../app-models/${modelName}.js`, import.meta.url).href : undefined;
    const engine = new services.Engine({'onChange': onEngineChange, slowdown, voiceModelUrl});


    // The service worker (sw.js) - the site offline, so the books the listener has opened play without a connection
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('sw.js').catch(() => {
            // Unavailable (a private window, or the development server's file URL) - online only
        });
    }


    // The startup timeline overlay (?timing in the URL) - the engine's events since the last play, for diagnosing slow
    // starts on a device. With &log=<url>, the timeline, page errors, and the user agent are also posted to <url>/log every
    // two seconds (picovox's tools/perf/server.js receives them, in its build/perf/devlog.jsonl).
    if (appParameters.has('timing')) {
        const overlay = document.createElement('pre');
        overlay.className = 'timing-overlay';
        document.body.append(overlay);
        window.addEventListener('error', (event) => engine.mark(`page error: ${event.message} ${event.filename}:${event.lineno}`));
        window.addEventListener('unhandledrejection', (event) => engine.mark(`page rejection: ${event.reason?.stack || event.reason}`));
        const logUrl = appParameters.get('log');
        let logged = '';
        window.setInterval(() => {
            const text = engine.timeline.map(({ms, event}) => `${String(ms).padStart(6)} ms  ${event}`).join('\n');
            overlay.textContent = text;
            if (logUrl && text !== logged) {
                logged = text;
                const report = {'userAgent': navigator.userAgent, 'href': window.location.href, text};
                navigator.sendBeacon(`${logUrl}/log`, JSON.stringify(report));
            }
        }, 2000);
    }


    // Create an element with a class and text
    function make(tag, className = '', text = '') {
        const created = document.createElement(tag);
        if (className !== '') {
            created.className = className;
        }
        if (text !== '') {
            created.textContent = text;
        }
        return created;
    }


    // An SVG icon (from the page's symbols)
    function icon(name, className = 'icon') {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', className);
        svg.setAttribute('aria-hidden', 'true');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', `#i-${name}`);
        svg.append(use);
        return svg;
    }


    // The open book's link - #book=ID, and with a section (the contents' sections and subsections in order, from 1),
    // &section=N, and a place in it (a character offset in the book's text), &char=N
    function bookLink(section = null, char = null) {
        const book = state.books[current.key];
        const hash = encodeHash({'book': linkId(book), section, char});
        return `${window.location.origin}${window.location.pathname}${window.location.search}#${hash}`;
    }


    // The section number of a character offset in the open book (null before the first section)
    function sectionNumber(char) {
        const chapter = chapterAt(char);
        return chapter === null ? null : current.chapters.indexOf(chapter) + 1;
    }


    // Keep the address the open book's link at the listener's section, or the library's linked group's (an author's or
    // a genre's - the group last opened), without new history entries
    function updateAddress() {
        const showing = current !== null && !playerView.hidden;
        let hash = '';
        if (showing) {
            const section = isReady() ? sectionNumber(engine.state().sentenceChar) : current.section ?? null;
            hash = `#${encodeHash({'book': linkId(state.books[current.key]), section})}`;
        } else if (browseState.linkedGroup !== null) {
            const {view, key} = browseState.linkedGroup;
            hash = `#${encodeHash({[view === 'authors' ? 'author' : 'genre']: key})}`;
        }
        if (window.location.hash !== hash) {
            history.replaceState(history.state, '', `${window.location.pathname}${window.location.search}${hash}`);
        }
    }


    // Open a link - a library group (#author=NAME or #genre=KEY - linkGroup), or a book (#book=ID&section=N&char=N) in
    // the player, at the place, else at the section (the listener's place, if it's in the section); returns false if the
    // link names neither
    async function openLink(hash) {
        const params = decodeHash(hash);
        const group = linkGroup(params);
        if (group !== null) {
            openLibraryGroup(group);
            return true;
        }
        const linked = linkBook(params.book ?? '');
        if (linked === null) {
            return false;
        }
        const section = /^[1-9]\d*$/.test(params.section ?? '') ? Number(params.section) : null;
        const char = /^\d+$/.test(params.char ?? '') ? Number(params.char) : null;
        const saved = state.books[bookKey(linked)];
        let book = saved;
        if (book === undefined && linked.source === 'wikipedia') {
            book = articleBook({'title': linked.id});
        } else if (book === undefined) {
            book = await catalogBook(linked.source, linked.id);
        }
        if (book === null) {
            return false;
        }
        await openBook(book, {'play': false, 'show': true, section, char});
        return true;
    }


    // A book's cover - its image, or a generated cover (a color from the title) if there is none or it fails to load - in
    // a new cover element, or replacing a cover element's contents (the player's)
    function coverElement(book, cover = make('div', 'cover')) {
        const generated = () => {
            let hash = 0;
            for (const char of book.title || '?') {
                hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
            }
            const label = make('div', 'generated', book.title || '');
            label.style.background = `hsl(${hash % 360} 38% 34%)`;
            cover.replaceChildren(label);
        };
        if (book.cover) {
            const image = make('img');
            image.alt = '';
            image.loading = 'lazy';
            image.decoding = 'async';
            image.referrerPolicy = 'no-referrer';
            image.src = book.cover;
            image.onerror = () => {
                // (unless another book's cover replaced it)
                if (image.parentNode === cover) {
                    generated();
                }
            };
            cover.replaceChildren(image);
        } else {
            generated();
        }
        return cover;
    }


    // Save the persisted state - throttled unless forced
    function persist(force = true) {
        const now = Date.now();
        if (force || now - lastSave > 3000) {
            lastSave = now;
            services.saveState(state);
        }
    }


    // The chapter at a character offset - the last chapter starting at or before it
    function chapterAt(char) {
        let found = null;
        for (const chapter of current.chapters) {
            if (chapter.char > char) {
                break;
            }
            found = chapter;
        }
        return found;
    }


    // Is the open book ready - downloaded and loaded in the engine? (While a book downloads, or after its download failed,
    // the engine may still hold the previous book.)
    function isReady() {
        return current !== null && !current.loading && current.error === null;
    }


    // Remember the place in the open book
    function savePosition(force = false) {
        if (!isReady()) {
            return;
        }
        const engineState = engine.state();
        const entry = state.books[current.key];
        const chapter = chapterAt(engineState.char);
        entry.char = engineState.sentenceChar;
        entry.percent = engineState.status === 'ended' ? 100 : engineState.percent;
        entry.remaining = engineState.status === 'ended' ? 0 : engineState.remainingSeconds;
        entry.chapter = chapter === null ? '' : chapter.title;
        entry.updated = Date.now();
        persist(force);
    }


    // Engine changes - a new sentence, play, pause, buffering, or the end
    function onEngineChange(engineState) {
        savePosition(engineState.status !== 'playing');
        renderPlayer();
        renderMiniPlayer();
        updateMediaSession();
    }


    // Open a book - download it (or use the cached copy) and load it at the listener's place (or a linked place or
    // section). To play, call from a user gesture (it unlocks audio).
    async function openBook(book, {play = false, show = true, section = null, char = null} = {}) {
        const key = bookKey(book);
        const saved = state.books[key] || {};
        state.books[key] = {
            'char': 0, 'percent': 0, ...saved, 'source': book.source, 'id': book.id, 'title': book.title || saved.title || '',
            'author': book.author || saved.author || '', 'cover': book.cover || saved.cover || null, 'updated': Date.now()
        };
        state.current = key;
        persist();
        if (show) {
            showPlayer();
        }

        // Already open? (at a linked place, or a linked section if not in it - links and the library reopen the open
        // book, never to play it)
        if (current !== null && current.key === key && current.error === null) {
            if (section !== null || char !== null) {
                if (current.loading) {
                    current.section = section;
                    current.char = char;
                } else {
                    const start = linkStart(current.chapters, section, char, engine.textLength(), engine.state().sentenceChar);
                    if (start !== engine.state().sentenceChar) {
                        engine.seekChar(start);
                    }
                }
            }
            renderAll();
            return;
        }
        // (the open book paused, then - opened to play, a retry's tap - the audio unlocked on the gesture, kept while the
        // book downloads; pausing after would release it, and play would start it outside the gesture)
        engine.pause();
        if (play) {
            engine.ensureAudio();
        }
        current = {
            key, book, 'chapters': [], 'loading': true, 'progress': null, 'error': null, 'playWhenLoaded': play, section, char
        };
        renderAll();
        const opening = current;
        try {
            // The book's catalog entry - its default voice, and where to download it (a cached book plays without the
            // catalog); a Wikipedia article is its own entry (Wikipedia's articles aren't in the catalog). Where its text
            // is is kept with the listener's book, so a book a later catalog leaves out still opens.
            const entry = state.books[key];
            let catalogEntry = book.source === 'wikipedia' ? articleBook({'title': book.id}) :
                await catalogBook(book.source, book.id);
            if (catalogEntry !== null && catalogEntry.text) {
                entry.text = catalogEntry.text;
            } else if (catalogEntry === null && entry.text && book.source in loaders) {
                catalogEntry = {'source': entry.source, 'id': entry.id, 'title': entry.title, 'author': entry.author, 'text': entry.text};
            }
            opening.defaultVoice = voiceChoices.some(({value}) => value === catalogEntry?.voice) ? catalogEntry.voice : fallbackVoice;
            let prepared = await services.getCachedBook(key);
            if (prepared === null) {
                if (catalogEntry === null) {
                    // (the catalog's error, if it failed to load)
                    await catalogPromise;
                    throw new Error('This book is no longer in the catalog.');
                }
                prepared = await loaders[book.source].load(catalogEntry, (loaded, total) => {
                    opening.progress = total ? loaded / total : null;
                    renderPlayer();
                });
                const {text, chapters, title, author} = prepared;
                await services.putCachedBook({key, text, chapters, title, author});
            }
            if (current !== opening) {
                return;
            }
            opening.chapters = prepared.chapters || [];
            opening.loading = false;
            entry.title ||= prepared.title || '';
            entry.author ||= prepared.author || '';
            const start = linkStart(opening.chapters, opening.section, opening.char, prepared.text.length, entry.char || 0);
            engine.load(prepared.text, narrator(), start);
            persist();
            renderAll();
            if (opening.playWhenLoaded) {
                engine.play();
            }
        } catch (error) {
            if (current === opening) {
                opening.loading = false;
                opening.error = error.message || String(error);
                // (a play while it downloaded started the media element - paused, the lock screen shows the book paused)
                engine.releaseMedia();
                renderAll();
            }
        }
    }


    // Play or pause the open book (from a user gesture)
    function togglePlay() {
        if (current === null) {
            return;
        }
        if (current.error !== null) {
            // Retry a failed download
            const book = state.books[current.key];
            current = null;
            openBook(book, {'play': true, 'show': !playerView.hidden});
            return;
        }
        if (current.loading) {
            current.playWhenLoaded = !current.playWhenLoaded;
            engine.ensureAudio();
            renderAll();
            return;
        }
        engine.toggle();
    }


    // Skip back or forward a sentence
    function skip(direction) {
        if (isReady()) {
            engine.skipSentence(direction);
            savePosition(true);
        }
    }


    // Go to the next or the previous section - back goes to the section's start, or to the previous section's from near
    // its start
    function skipSection(direction) {
        if (!isReady()) {
            return;
        }
        const target = sectionTarget(direction);
        if (target !== null) {
            engine.seekChar(target.char);
            savePosition(true);
            renderPlayer();
        }
    }


    // The section skipSection goes to - null if none
    function sectionTarget(direction) {
        const {sentenceChar} = engine.state();
        const chapter = chapterAt(sentenceChar);
        const index = chapter === null ? -1 : current.chapters.indexOf(chapter);
        if (direction > 0) {
            return current.chapters[index + 1] ?? null;
        }
        if (chapter !== null && sentenceChar > chapter.char + sectionRestartChars) {
            return chapter;
        }
        return current.chapters[index - 1] ?? null;
    }


    // Show a library group (linkGroup's) - the library's authors or genres focused on the group: the group alone, open,
    // from the top of the page (All authors or All genres shows them all - showAllGroups)
    function openLibraryGroup({view, key}) {
        state.scope = 'library';
        state.libraryView = view;
        searchInput.value = '';
        browseState.openGroups.clear();
        browseState.openGroups.add(`${view}:${key}`);
        browseState.linkedGroup = {view, key};
        browseState.focus = {view, key};
        browseState.revealGroup = null;
        window.clearTimeout(searchTimer);
        persist();
        showLibrary();
        window.scrollTo(0, 0);
    }


    // End the library's focus on a group - the authors or genres, the group open and scrolled to (once the catalog loads)
    function showAllGroups() {
        const {view, key} = browseState.focus;
        browseState.focus = null;
        browseState.revealGroup = `${view}:${key}`;
        renderResults();
    }


    // Scroll to the group to reveal, if it's shown (the catalog loaded)
    function revealGroup() {
        const details = [...results.querySelectorAll('details.group')].find((item) => item.dataset.group === browseState.revealGroup);
        if (details !== undefined) {
            browseState.revealGroup = null;
            details.scrollIntoView({'block': 'start'});
        }
    }


    // Show the library
    function showLibrary() {
        closeSheet();
        const returning = libraryView.hidden;
        state.view = 'library';
        persist();
        playerView.hidden = true;
        libraryView.hidden = false;
        updateAddress();
        renderLibrary();
        renderMiniPlayer();
        if (returning) {
            window.scrollTo(0, browseState.scroll);
        }
        renderToTop();
    }


    // Show the back-to-top button in the library scrolled down more than 1.5 screens (renderMiniPlayer puts it above the
    // mini player)
    function renderToTop() {
        toTopButton.hidden = libraryView.hidden || window.scrollY <= 1.5 * window.innerHeight;
    }


    // Show the player (with a history entry, so the back gesture returns to the library)
    function showPlayer() {
        if (!libraryView.hidden) {
            browseState.scroll = window.scrollY;
        }
        // (the library's entry marked - back to it returns to the library as it was)
        returnedHash = null;
        if (playerView.hidden && history.state?.view !== 'player') {
            history.replaceState({'view': 'library'}, '');
            history.pushState({'view': 'player'}, '');
        }
        state.view = 'player';
        persist();
        libraryView.hidden = true;
        miniPlayer.hidden = true;
        playerView.hidden = false;
        window.scrollTo(0, 0);
        renderToTop();
        renderPlayer();
        updateAddress();
    }


    // Render everything
    function renderAll() {
        renderPlayer();
        renderMiniPlayer();
        if (!libraryView.hidden) {
            renderLibrary();
        }
    }


    // Render the player
    function renderPlayer() {
        if (current === null || playerView.hidden) {
            return;
        }
        const book = state.books[current.key];
        if (playerCover.dataset.key !== current.key) {
            playerCover.dataset.key = current.key;
            coverElement(book, playerCover);
            bookTitle.textContent = book.title;
            bookAuthor.textContent = book.source === 'wikipedia' ? 'From Wikipedia, the free encyclopedia (CC BY-SA)' : book.author;
            document.title = `${book.title} - PicoShelf`;
        }
        const engineState = engine.state();
        const ready = isReady();
        const percent = ready ? engineState.percent : (book.percent || 0);
        const chapter = ready ? chapterAt(engineState.char) : null;
        chapterTitle.textContent = chapter === null ? (book.chapter || '') : chapter.title;
        sentence.textContent = ready ? engineState.sentence : '';
        sentence.style.setProperty('--chars', Math.max(1, sentence.textContent.length));
        progressFill.style.width = `${Math.min(100, percent).toFixed(2)}%`;
        progressBar.setAttribute('aria-valuenow', Math.floor(percent));
        percentLabel.textContent = `${Math.floor(percent)}%`;
        remainingLabel.textContent = ready ? formatRemaining(engineState.remainingSeconds) : formatRemaining(book.remaining);

        // The play button and the status
        let status = '';
        let isError = false;
        if (current.error !== null) {
            status = `${current.error} Press play to try again.`;
            isError = true;
        } else if (current.loading) {
            status = current.progress === null ? 'Downloading the book...' :
                `Downloading the book... ${Math.round(100 * current.progress)}%`;
        } else if (engine.error) {
            status = engine.error;
            isError = true;
        } else if (engineState.status === 'loading') {
            status = 'Loading the voice...';
        } else if (engineState.status === 'ended') {
            status = 'The end. Press play to listen again.';
        }
        renderPlayButton(playPauseButton);
        sectionBackButton.disabled = !ready || sectionTarget(-1) === null;
        sectionForwardButton.disabled = !ready || sectionTarget(1) === null;
        playerStatus.textContent = status;
        playerStatus.classList.toggle('error', isError);
    }


    // Render a play button (the player's or the mini player's) - busy while starting to play, pause while playing, else
    // play (also on an engine error)
    function renderPlayButton(button) {
        let name = 'play';
        if (current.loading) {
            name = current.playWhenLoaded ? 'busy' : 'play';
        } else if (isReady() && !engine.error) {
            const {status} = engine.state();
            name = {'buffering': 'busy', 'playing': 'pause'}[status] ?? 'play';
        }
        if (button.dataset.icon !== name) {
            button.dataset.icon = name;
            button.replaceChildren(icon(name, name === 'busy' ? 'icon spinner' : 'icon'));
        }
        button.setAttribute('aria-label', name === 'play' ? 'Play' : 'Pause');
    }


    // The open book's play button state - 'pause' while playing (or about to), else 'play'
    function isPlayingOrStarting() {
        if (current.loading) {
            return current.playWhenLoaded;
        }
        const {status} = engine.state();
        return status === 'playing' || status === 'buffering';
    }


    // Render the mini player (in the library, while a book is open)
    function renderMiniPlayer() {
        const visible = current !== null && !libraryView.hidden;
        miniPlayer.hidden = !visible;
        toTopButton.classList.toggle('above-mini-player', visible);
        if (!visible) {
            return;
        }
        const book = state.books[current.key];
        if (miniPlayerInner.dataset.key !== current.key) {
            miniPlayerInner.dataset.key = current.key;
            const open = make('button', 'book-open');
            open.type = 'button';
            open.setAttribute('aria-label', `Open the player for ${book.title}`);
            const text = make('div', 'book-text');
            text.append(make('div', 'book-title', book.title), make('div', 'book-meta'));
            open.append(coverElement(book), text);
            open.addEventListener('click', showPlayer);
            const play = make('button', 'round-play');
            play.type = 'button';
            play.addEventListener('click', togglePlay);
            const close = make('button', 'icon-button');
            close.type = 'button';
            close.setAttribute('aria-label', `Close ${book.title}`);
            close.title = 'Close';
            close.append(icon('close'));
            close.addEventListener('click', closeBook);
            miniPlayerInner.replaceChildren(open, play, close);
        }
        renderPlayButton(miniPlayerInner.querySelector('.round-play'));
        const engineState = isReady() ? engine.state() : null;
        const chapter = engineState === null ? book.chapter : chapterAt(engineState.char)?.title;
        const percent = engineState === null ? book.percent || 0 : engineState.percent;
        miniPlayerInner.querySelector('.book-meta').textContent = [chapter, `${Math.floor(percent)}%`].filter(Boolean).join(' · ');
    }


    // A book list row - open the book on click; with its progress if the listener has opened it, its details button, and
    // optionally a remove button
    function bookRow(book, removable = false) {
        const row = make('li', 'book-row');
        const open = make('button', 'book-open');
        open.type = 'button';
        const text = make('div', 'book-text');
        text.append(make('div', 'book-title', book.title));
        const meta = [book.source === 'wikipedia' ? book.description || 'Wikipedia' : book.author];
        const saved = state.books[bookKey(book)];
        if (saved !== undefined) {
            meta.push(saved.percent >= 99.5 ? 'Finished' : `${Math.floor(saved.percent || 0)}%`);
        }
        text.append(make('div', 'book-meta', meta.filter(Boolean).join(' · ')));
        if (saved !== undefined) {
            const bar = make('div', 'mini-progress');
            const fill = make('div');
            fill.style.width = `${Math.min(100, saved.percent || 0)}%`;
            bar.append(fill);
            text.append(bar);
        }
        open.append(coverElement(book), text);
        open.addEventListener('click', () => openBook(book, {'play': false}));
        const info = make('button', 'icon-button');
        info.type = 'button';
        info.setAttribute('aria-label', `About ${book.title}`);
        info.title = 'About this book';
        info.append(icon('info'));
        info.addEventListener('click', () => {
            renderDetails(book);
            showSheet();
        });
        row.append(open, info);
        if (removable) {
            const remove = make('button', 'icon-button');
            remove.type = 'button';
            remove.setAttribute('aria-label', `Remove ${book.title} from my library`);
            remove.title = 'Remove';
            remove.append(icon('delete'));
            remove.addEventListener('click', () => removeBook(bookKey(book)));
            row.append(remove);
        }
        return row;
    }


    // Remove a book from your books - its place, bookmarks, and downloaded copy
    function removeBook(key) {
        const book = state.books[key];
        if (book !== undefined) {
            confirmInSheet(`Remove "${book.title}" from my library? Your place and bookmarks in it are removed too.`, 'Remove',
                () => removeBookNow(key), closeSheet, 'Remove book');
            showSheet();
        }
    }


    // Close the open book - nothing playing (the book stays in my library, at its place)
    function closeBook() {
        if (current === null) {
            return;
        }
        savePosition(true);
        closeSheet();
        // (no book before the engine unloads - its change notice must not save or show the unloaded engine's empty state)
        current = null;
        state.current = null;
        engine.unload();
        persist();
        if ('mediaSession' in navigator) {
            navigator.mediaSession.metadata = null;
            navigator.mediaSession.playbackState = 'none';
            mediaPosition = null;
            mediaKey = '';
        }
        if (!playerView.hidden) {
            showLibrary();
        }
        renderMiniPlayer();
        renderLibrary();
    }


    // Remove a book now
    function removeBookNow(key) {
        closeSheet();
        if (current !== null && current.key === key) {
            closeBook();
        }
        delete state.books[key];
        delete state.bookmarks[key];
        services.deleteCachedBook(key);
        persist();
        renderLibrary();
        renderMiniPlayer();
    }


    // Render the library - the scope (the whole library or my library), the view (all, authors, or genres), and the
    // books
    function renderLibrary() {
        renderTabs();
        browse(searchInput.value.trim(), 1);
    }


    // Render the scope and view tabs
    function renderTabs() {
        const tabs = (container, choices, selected, onSelect) => {
            container.replaceChildren(...choices.map(([id, name]) => {
                const tab = make('button', '', name);
                tab.type = 'button';
                tab.setAttribute('role', 'tab');
                tab.setAttribute('aria-selected', String(id === selected));
                tab.addEventListener('click', () => {
                    if (id !== selected) {
                        onSelect(id);
                        browseState.openGroups.clear();
                        browseState.linkedGroup = null;
                        browseState.focus = null;
                        browseState.revealGroup = null;
                        persist();
                        updateAddress();
                        renderLibrary();
                    }
                });
                return tab;
            }));
        };
        tabs(scopeTabs, [['library', 'Library'], ['wikipedia', 'Wikipedia'], ['mine', 'My Library']], state.scope, (scope) => {
            state.scope = scope;
        });
        // Wikipedia's articles have no authors or genres - its shelf is a list
        viewTabs.hidden = state.scope === 'wikipedia';
        const placeholder = state.scope === 'wikipedia' ? 'Search Wikipedia' : 'Search titles and authors';
        searchInput.placeholder = placeholder;
        searchInput.setAttribute('aria-label', placeholder);
        tabs(viewTabs, [['all', 'All'], ['authors', 'Authors'], ['genres', 'Genres']], state.libraryView, (view) => {
            state.libraryView = view;
        });
    }


    // The scope's books - the whole library's (the catalog's, by popularity), or my library's (the books the listener has
    // opened, most recently listened first, with their catalog details - for their authors and genres; a Wikipedia article,
    // in the catalog or not, is in the Wikipedia genre)
    function scopeBooks() {
        if (state.scope === 'mine') {
            return Object.values(state.books).sort((first, second) => (second.updated || 0) - (first.updated || 0)).
                map((book) => (book.source === 'wikipedia' ? {...book, 'genres': [wikipediaGenre]} :
                    {...(catalog === null ? null : findBook(catalog, book.source, book.id)), ...book}));
        }
        return catalog === null ? [] : listBooks(catalog);
    }


    // Browse the scope's books - all, or a search's matches; page 1 replaces the list, later pages (the all view's) extend it
    function browse(query, page) {
        if (state.scope === 'wikipedia') {
            browseWikipedia(query, page);
            return;
        }
        browseState.query = query;
        browseState.page = page;
        browseState.books = matchBooks(scopeBooks(), query);
        renderResults();
    }


    // Browse Wikipedia - today's articles (no query - fetched once a session), or a search's results, More its next page -
    // live; a newer browse supersedes one still loading
    let wikipediaRequest = 0;
    let todaysPromise = null;
    async function browseWikipedia(query, page) {
        const request = ++wikipediaRequest;
        const isCurrent = () => request === wikipediaRequest && state.scope === 'wikipedia';
        browseState.query = query;
        browseState.page = page;
        browseState.error = null;
        browseState.loading = true;
        if (page === 1) {
            browseState.books = [];
            browseState.next = null;
        }
        renderResults();
        // (browseState is updated only while this request is current)
        /* eslint-disable require-atomic-updates */
        try {
            if (query === '') {
                todaysPromise ??= services.todaysArticles().catch((error) => {
                    todaysPromise = null;
                    throw error;
                });
                const books = await todaysPromise;
                if (isCurrent()) {
                    browseState.books = books;
                }
            } else {
                const result = await services.searchArticles(query, page === 1 ? 0 : browseState.next ?? 0, pageSize);
                if (isCurrent()) {
                    browseState.books = page === 1 ? result.books : [...browseState.books, ...result.books];
                    browseState.next = result.next;
                }
            }
        } catch (error) {
            if (isCurrent()) {
                browseState.error = error.message || String(error);
            }
        }
        if (isCurrent()) {
            browseState.loading = false;
            renderResults();
        }
        /* eslint-enable require-atomic-updates */
    }


    // The genres' names by key - the catalog's, and Wikipedia's
    function genreNames() {
        return {...catalog?.genres, [wikipediaGenre]: 'Wikipedia'};
    }


    // Render the books - a list (all), or groups by author or genre (or the focused group alone, under its header);
    // Wikipedia's articles, a list
    function renderResults() {
        if (state.scope === 'wikipedia') {
            renderArticles();
            return;
        }
        const mine = state.scope === 'mine';
        const {books, query, focus} = browseState;
        const row = (book) => bookRow(book, mine);
        let groups = null;
        let focused = null;
        if (state.libraryView === 'all') {
            const list = make('ul', 'book-list');
            list.append(...books.slice(0, pageSize * browseState.page).map(row));
            results.replaceChildren(list);
        } else {
            groups = state.libraryView === 'authors' ? groupByAuthor(books) : groupByGenre(books, genreNames());
            if (focus !== null) {
                focused = groups.find((group) => (group.key ?? group.name) === focus.key) ?? null;
                const nodes = [focusHeader(focus, focused)];
                if (focused !== null) {
                    const details = groupElement(focused, row, true);
                    details.classList.add('focused');
                    nodes.push(details);
                }
                results.replaceChildren(...nodes);
            } else {
                // A search's few groups open at once
                const openAll = query !== '' && groups.length <= 3;
                results.replaceChildren(...groups.map((group) => groupElement(group, row, openAll)));
                if (browseState.revealGroup !== null) {
                    revealGroup();
                }
            }
        }
        moreButton.hidden = state.libraryView !== 'all' || books.length <= pageSize * browseState.page;

        // The note and the status
        if (mine) {
            sourceNote.textContent = Object.keys(state.books).length === 0 ? 'Books you open appear here.' :
                'The books you\'ve opened, most recent first.';
        } else if (catalog !== null) {
            const sourceNames = Object.values(catalog.sources).map((source) => source.name).join(' and ');
            sourceNote.textContent = `${catalog.books.length.toLocaleString()} public-domain books from ${sourceNames}.`;
        } else {
            sourceNote.textContent = '';
        }
        let status = '';
        if (catalogError !== null && !mine) {
            status = catalogError;
        } else if (catalog === null && !mine) {
            status = 'Loading the catalog...';
        } else if (focus !== null && focused === null) {
            status = focus.view === 'authors' ? `No books by ${focus.key}.` : `No ${genreNames()[focus.key] ?? focus.key} books.`;
        } else if (books.length === 0) {
            status = query === '' ? (mine ? '' : 'No books found.') : `No books match "${query}".`;
        } else if (query !== '') {
            const matches = books.length === 1 ? '1 book matches' : `${books.length.toLocaleString()} books match`;
            const grouped = groups === null ? '' : ` (${groups.length.toLocaleString()} ${state.libraryView === 'authors' ?
                (groups.length === 1 ? 'author' : 'authors') : (groups.length === 1 ? 'genre' : 'genres')})`;
            status = `${matches} "${query}"${grouped}.`;
        }
        resultsStatus.textContent = status;
        resultsStatus.classList.toggle('error', catalogError !== null && !mine);
    }


    // The focused group's header - All authors or All genres (showAllGroups), and the group's name and book count (no count
    // without the group - a group with no books, or the catalog not loaded)
    function focusHeader({view, key}, group) {
        const head = make('div', 'focus-head');
        const all = make('button', 'focus-all', view === 'authors' ? '← All authors' : '← All genres');
        all.type = 'button';
        all.addEventListener('click', showAllGroups);
        const name = group?.name ?? (view === 'authors' ? key : genreNames()[key] ?? key);
        head.append(all, make('h2', 'focus-name', name));
        if (group !== null) {
            const count = group.books.length;
            head.append(make('p', 'focus-count muted', count === 1 ? '1 book' : `${count.toLocaleString()} books`));
        }
        return head;
    }


    // Render the Wikipedia shelf - today's articles, or a search's (with More while there are more)
    function renderArticles() {
        const {books, query, loading, error} = browseState;
        const list = make('ul', 'book-list');
        list.append(...books.map((book) => bookRow(book)));
        results.replaceChildren(list);
        moreButton.hidden = loading || query === '' || browseState.next === null || browseState.next === undefined;
        sourceNote.textContent = query === '' ? 'Today on Wikipedia - the featured article and the most read. Search for any ' +
            'article: it\'s read aloud from Wikipedia, the free encyclopedia (CC BY-SA).' :
            'Articles from Wikipedia, the free encyclopedia (CC BY-SA).';
        let status = '';
        if (error !== null) {
            status = error;
        } else if (loading) {
            status = 'Loading from Wikipedia...';
        } else if (books.length === 0) {
            status = query === '' ? 'No articles today.' : `No articles match "${query}".`;
        }
        resultsStatus.textContent = status;
        resultsStatus.classList.toggle('error', error !== null);
    }


    // A group - an author or a genre: its name and book count, and its books when opened (pageSize at a time); groups the
    // listener opened stay open as the library re-renders. In the library, the group last opened is the address's link
    // (#author=NAME or #genre=KEY); in my library, an author's or a genre's group links to its group in the library.
    function groupElement(group, row, open) {
        const key = group.key ?? group.name;
        const id = `${state.libraryView}:${key}`;
        const linked = () => state.scope === 'library' && !libraryView.hidden;
        const details = make('details', 'group');
        details.dataset.group = id;
        const summary = make('summary');
        const count = make('span', 'group-count', group.books.length.toLocaleString());
        summary.append(icon('chevron'), make('span', 'group-name', group.name), count);
        details.append(summary);
        const list = make('ul', 'book-list');
        const more = make('button', 'button group-more', 'More');
        more.type = 'button';
        let shown = 0;
        const showMore = () => {
            list.append(...group.books.slice(shown, shown + pageSize).map(row));
            shown = Math.min(group.books.length, shown + pageSize);
            more.hidden = shown >= group.books.length;
        };
        more.addEventListener('click', showMore);
        // (an author's - not Anonymous, nor Wikipedia's articles - or a genre's - not Wikipedia's - in the library)
        let libraryLink = null;
        if (state.scope === 'mine' && state.libraryView === 'authors' && group.name !== 'Anonymous' &&
            group.books.some((book) => book.source !== 'wikipedia')) {
            libraryLink = make('button', 'group-link', `More by ${group.name} in the Library`);
        } else if (state.scope === 'mine' && state.libraryView === 'genres' && group.key !== wikipediaGenre) {
            libraryLink = make('button', 'group-link', `More ${group.name} in the Library`);
        }
        libraryLink?.addEventListener('click', () => openLibraryGroup({'view': state.libraryView, key}));
        details.addEventListener('toggle', () => {
            const view = state.libraryView;
            if (details.open) {
                browseState.openGroups.add(id);
                if (shown === 0) {
                    details.append(...(libraryLink === null ? [] : [libraryLink]), list, more);
                    showMore();
                }
                if (linked()) {
                    browseState.linkedGroup = {view, key};
                    updateAddress();
                }
            } else {
                browseState.openGroups.delete(id);
                if (linked() && browseState.linkedGroup?.view === view && browseState.linkedGroup.key === key) {
                    browseState.linkedGroup = null;
                    updateAddress();
                }
            }
        });
        details.open = open || browseState.openGroups.has(id);
        return details;
    }


    // Sheets - the open book's share, contents, bookmarks, and settings sheets (render, its title and body)
    function openSheet(render) {
        if (isReady()) {
            render();
            showSheet();
        }
    }

    function showSheet() {
        if (!sheet.open) {
            sheet.showModal();
        }
    }

    function closeSheet() {
        if (sheet.open) {
            sheet.close();
        }
    }


    // The share sheet - links to the book, to the listener's section, and to their place (the system's share sheet, else
    // copied)
    function renderShare() {
        sheetTitle.textContent = 'Share';
        const book = state.books[current.key];
        const engineState = engine.state();
        const section = sectionNumber(engineState.sentenceChar);
        const choices = [{'label': book.title, 'detail': 'This book', 'url': bookLink()}];
        if (section !== null) {
            choices.push({'label': current.chapters[section - 1].title, 'detail': 'This section', 'url': bookLink(section)});
        }
        if (engineState.sentence !== '') {
            const snippet = engineState.sentence.length > 100 ? `${engineState.sentence.slice(0, 97)}...` : engineState.sentence;
            choices.push({'label': snippet, 'detail': 'This place', 'url': bookLink(section, engineState.sentenceChar)});
        }
        const list = make('ul', 'sheet-list');
        const note = make('p', 'muted share-note');
        for (const choice of choices) {
            const item = make('li', 'sheet-item');
            const go = make('button', 'sheet-go');
            go.type = 'button';
            go.append(make('span', 'label', choice.label), make('span', 'detail', choice.detail));
            go.addEventListener('click', async () => {
                if (navigator.share) {
                    try {
                        await navigator.share({'title': book.title, 'url': choice.url});
                        closeSheet();
                    } catch {
                        // Canceled
                    }
                    return;
                }
                try {
                    await navigator.clipboard.writeText(choice.url);
                    note.textContent = 'Link copied.';
                } catch {
                    note.textContent = choice.url;
                }
            });
            item.append(go);
            list.append(item);
        }
        sheetBody.replaceChildren(list, note);
    }


    // The contents sheet - the chapters, the current one marked
    function renderContents() {
        sheetTitle.textContent = 'Contents';
        if (current.chapters.length === 0) {
            sheetBody.replaceChildren(make('p', 'sheet-empty', 'This book has no chapter headings.'));
            return;
        }
        const currentChapter = chapterAt(engine.state().char);
        const list = make('ul', 'sheet-list');
        let currentButton = null;
        for (const chapter of current.chapters) {
            const item = make('li', 'sheet-item');
            const go = make('button', 'sheet-go');
            go.type = 'button';
            go.style.paddingLeft = `${10 + 16 * Math.max(0, (chapter.level || 1) - 1)}px`;
            go.append(make('span', 'label', chapter.title));
            if (chapter === currentChapter) {
                go.setAttribute('aria-current', 'true');
                currentButton = go;
            }
            go.addEventListener('click', () => {
                engine.seekChar(chapter.char);
                savePosition(true);
                closeSheet();
            });
            item.append(go);
            list.append(item);
        }
        sheetBody.replaceChildren(list);
        if (currentButton !== null) {
            window.requestAnimationFrame(() => currentButton.scrollIntoView({'block': 'center'}));
        }
    }


    // The bookmarks sheet - add one here, and go to, rename, or delete bookmarks
    function renderBookmarks(editingId = null) {
        sheetTitle.textContent = 'Bookmarks';
        const {key} = current;
        const bookmarks = (state.bookmarks[key] || []).slice().sort((first, second) => first.char - second.char);
        const add = make('button', 'button primary add-bookmark');
        add.type = 'button';
        add.append(icon('bookmark'), document.createTextNode('Bookmark this spot'));
        add.addEventListener('click', addBookmark);
        const nodes = [add];
        if (bookmarks.length === 0) {
            nodes.push(make('p', 'sheet-empty', 'No bookmarks yet. Bookmarks keep a spot to come back to - name them to remember why.'));
        }
        const list = make('ul', 'sheet-list');
        for (const bookmark of bookmarks) {
            const item = make('li', 'sheet-item');
            if (bookmark.id === editingId) {
                const input = make('input');
                input.type = 'text';
                input.value = bookmark.label;
                input.setAttribute('aria-label', 'Bookmark name');
                input.maxLength = 120;
                let done = false;
                const finish = (save) => {
                    if (done) {
                        return;
                    }
                    done = true;
                    if (save && input.value.trim() !== '') {
                        bookmark.label = input.value.trim();
                        persist();
                    }
                    renderBookmarks();
                };
                input.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        finish(true);
                    } else if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        finish(false);
                    }
                });
                input.addEventListener('blur', () => finish(true));
                item.append(input);
                window.requestAnimationFrame(() => {
                    input.focus();
                    input.select();
                });
            } else {
                const go = make('button', 'sheet-go');
                go.type = 'button';
                const date = new Date(bookmark.created).toLocaleDateString(undefined, {'month': 'short', 'day': 'numeric'});
                const detail = `${Math.floor(bookmark.percent)}% · ${date} · ${bookmark.snippet}`;
                go.append(make('span', 'label', bookmark.label), make('span', 'detail', detail));
                go.addEventListener('click', () => {
                    engine.seekChar(bookmark.char);
                    savePosition(true);
                    closeSheet();
                });
                const rename = make('button', 'icon-button');
                rename.type = 'button';
                rename.setAttribute('aria-label', `Rename the bookmark "${bookmark.label}"`);
                rename.title = 'Rename';
                rename.append(icon('edit'));
                rename.addEventListener('click', () => renderBookmarks(bookmark.id));
                const remove = make('button', 'icon-button');
                remove.type = 'button';
                remove.setAttribute('aria-label', `Delete the bookmark "${bookmark.label}"`);
                remove.title = 'Delete';
                remove.append(icon('delete'));
                remove.addEventListener('click', () => {
                    confirmInSheet(`Delete the bookmark "${bookmark.label}"?`, 'Delete', () => {
                        state.bookmarks[key] = state.bookmarks[key].filter((other) => other.id !== bookmark.id);
                        persist();
                    }, renderBookmarks);
                });
                item.append(go, rename, remove);
            }
            list.append(item);
        }
        nodes.push(list);
        sheetBody.replaceChildren(...nodes);
    }


    // Ask for confirmation in the sheet - onConfirm runs on the action button, then onDone (also on cancel)
    function confirmInSheet(message, actionLabel, onConfirm, onDone, title = sheetTitle.textContent) {
        sheetTitle.textContent = title;
        const cancel = make('button', 'button', 'Cancel');
        cancel.type = 'button';
        cancel.addEventListener('click', onDone);
        const action = make('button', 'button primary', actionLabel);
        action.type = 'button';
        action.addEventListener('click', () => {
            onConfirm();
            onDone();
        });
        const buttons = make('div', 'confirm-buttons');
        buttons.append(cancel, action);
        sheetBody.replaceChildren(make('p', 'confirm-message', message), buttons);
        action.focus();
    }


    // Bookmark the current sentence
    function addBookmark() {
        const engineState = engine.state();
        const chapter = chapterAt(engineState.char);
        const snippet = engineState.sentence.length > 100 ? `${engineState.sentence.slice(0, 97)}...` : engineState.sentence;
        const bookmarks = state.bookmarks[current.key] || [];
        if (bookmarks.some((bookmark) => bookmark.char === engineState.sentenceChar)) {
            return;
        }
        const bookmark = {
            'id': services.newId(), 'char': engineState.sentenceChar, 'percent': engineState.percent, snippet,
            'label': chapter === null ? snippet : chapter.title, 'created': Date.now()
        };
        state.bookmarks[current.key] = [...bookmarks, bookmark];
        persist();
        renderBookmarks(bookmark.id);
    }


    // The open book's narrator - the listener's voice and speed for it (if still offered), or its defaults
    function narrator() {
        const book = state.books[current.key];
        const voice = voiceChoices.some(({value}) => value === book.voice) ? book.voice : current.defaultVoice;
        const rate = typeof book.rate === 'number' ? nearestSpeed(book.rate) : defaultRate;
        return {voice, rate, 'expressive': state.expressive !== false};
    }


    // The settings sheet - the open book's narrator (its voice and speed), the book's defaults unless the listener chose
    // others
    function renderSettings() {
        sheetTitle.textContent = 'Narrator';
        const choice = (title, options, selected, onSelect) => {
            const section = make('section', 'setting');
            section.append(make('h3', '', title));
            const tabs = make('div', 'tabs');
            tabs.setAttribute('role', 'radiogroup');
            tabs.setAttribute('aria-label', title);
            for (const [value, label] of options) {
                const button = make('button', '', label);
                button.type = 'button';
                button.setAttribute('role', 'radio');
                button.setAttribute('aria-selected', String(value === selected));
                button.setAttribute('aria-checked', String(value === selected));
                button.addEventListener('click', () => onSelect(value));
                tabs.append(button);
            }
            section.append(tabs);
            return section;
        };
        const book = state.books[current.key];
        const defaults = {'voice': current.defaultVoice, 'rate': defaultRate};
        const defaultLabel = voiceChoices.find(({value}) => value === defaults.voice).label;

        // A choice for the book - the book's default is no choice
        const apply = (settings) => {
            for (const [name, value] of Object.entries(settings)) {
                if (value === defaults[name]) {
                    delete book[name];
                } else {
                    book[name] = value;
                }
            }
            persist();
            engine.setVoice(narrator());
            renderSettings();
        };
        const {voice, rate} = narrator();

        // The voice - a list by sex, with the voice's description
        const voiceSetting = () => {
            const section = make('section', 'setting');
            section.append(make('h3', '', 'Voice'));
            const select = make('select', 'voice-select');
            select.setAttribute('aria-label', 'Voice');
            for (const [sex, label] of [['female', 'Female voices'], ['male', 'Male voices']]) {
                const group = document.createElement('optgroup');
                group.label = label;
                for (const item of voiceChoices.filter((choiceItem) => choiceItem.sex === sex)) {
                    const option = make('option', '', item.value === defaults.voice ? `${item.label} (default)` : item.label);
                    option.value = item.value;
                    option.selected = item.value === voice;
                    group.append(option);
                }
                select.append(group);
            }
            select.addEventListener('change', () => apply({'voice': select.value}));
            section.append(select);
            const selected = voiceChoices.find((item) => item.value === voice);
            section.append(make('p', 'muted', selected.description));
            return section;
        };

        // Reset - the book's default narrator
        const resetSetting = () => {
            const section = make('section', 'setting reset-setting');
            const changed = book.voice !== undefined || book.rate !== undefined;
            section.append(make('p', 'muted', changed ?
                `This book's default narrator is ${defaultLabel} at ${defaults.rate}×.` :
                `${defaultLabel} at ${defaults.rate}× - the narrator chosen for this book.`));
            if (changed) {
                const button = make('button', 'button', 'Reset to default');
                button.type = 'button';
                button.addEventListener('click', () => apply(defaults));
                section.append(button);
            }
            return section;
        };
        // Expressive dialogue - a listener's preference for every book (on by default)
        const expressive = choice('Expressive dialogue', [[false, 'Off'], [true, 'On']], state.expressive !== false, (value) => {
            state.expressive = value;
            persist();
            engine.setVoice(narrator());
            renderSettings();
        });
        expressive.append(make('p', 'muted', 'Dialogue is read a little livelier than the narration.'));
        sheetBody.replaceChildren(
            voiceSetting(),
            choice('Speed', speeds.map((speed) => [speed, `${speed}×`]), rate, (value) => apply({'rate': value})),
            resetSetting(),
            expressive
        );
    }


    // A book's details - a catalog book (or my library's, with its catalog details, if the catalog has it), or a Wikipedia
    // article (in the Wikipedia genre)
    function bookDetails(book) {
        if (book.source === 'wikipedia') {
            return {...book, 'genres': [wikipediaGenre]};
        }
        return {...(catalog === null ? null : findBook(catalog, book.source, book.id)), ...book};
    }


    // The book details sheet - the book's cover, title, author, and listening time; Listen (open it in the player) and
    // More by its author (the library's author group); its description, genres, and subjects; and its page at its source
    function renderDetails(book) {
        sheetTitle.textContent = 'About this book';
        const details = bookDetails(book);
        const [firstAuthor] = bookAuthors(details);
        const isArticle = details.source === 'wikipedia';

        // The cover, the title, the author, and the listening time
        const head = make('div', 'details-head');
        const text = make('div', 'details-text');
        text.append(make('h3', 'details-title', details.title));
        if (details.subtitle) {
            text.append(make('p', 'details-subtitle', details.subtitle));
        }
        const author = isArticle ? 'From Wikipedia, the free encyclopedia (CC BY-SA)' : details.author || 'Anonymous';
        text.append(make('p', 'details-author', author));
        const listening = formatListeningTime(details.words);
        if (listening !== '') {
            text.append(make('p', 'details-length muted', listening));
        }
        head.append(coverElement(details), text);

        // The actions
        const actions = make('div', 'details-actions');
        const listen = make('button', 'button primary');
        listen.type = 'button';
        listen.append(icon('play'), document.createTextNode('Listen'));
        listen.addEventListener('click', () => {
            closeSheet();
            openBook(book, {'play': false});
        });
        actions.append(listen);
        if (!isArticle && firstAuthor !== 'Anonymous') {
            const moreBy = make('button', 'button', `More by ${firstAuthor}`);
            moreBy.type = 'button';
            moreBy.addEventListener('click', () => {
                closeSheet();
                openLibraryGroup({'view': 'authors', 'key': firstAuthor});
            });
            actions.append(moreBy);
        }
        const nodes = [head, actions];

        // The description, the genres, the subjects, and the source
        if (details.description) {
            nodes.push(make('p', 'details-description', details.description));
        }
        const section = (title, ...content) => {
            const created = make('section', 'details-section');
            created.append(make('h3', '', title), ...content);
            return created;
        };
        const names = genreNames();
        const genres = (details.genres ?? []).map((key) => names[key] ?? key);
        if (genres.length !== 0) {
            const list = make('ul', 'details-genres');
            list.append(...genres.map((name) => make('li', '', name)));
            nodes.push(section(genres.length === 1 ? 'Genre' : 'Genres', list));
        }
        if ((details.subjects ?? []).length !== 0) {
            nodes.push(section('Subjects', make('p', 'muted', details.subjects.join(' · '))));
        }
        const link = make('a', '', bookSourceNames[details.source]);
        link.href = sourcePages[details.source](details.id);
        link.target = '_blank';
        link.rel = 'noopener';
        nodes.push(section('Source', link));
        sheetBody.replaceChildren(...nodes);
    }


    // The about sheet - what PicoShelf is, its books and voices, its privacy, and links
    function renderAbout() {
        sheetTitle.textContent = 'About PicoShelf';
        const link = (label, url) => {
            const item = make('li');
            const anchor = make('a', '', label);
            anchor.href = url;
            anchor.target = '_blank';
            anchor.rel = 'noopener';
            item.append(anchor);
            return item;
        };
        const links = make('ul', 'about-links');
        links.append(
            link('Standard Ebooks', 'https://standardebooks.org'),
            link('Project Gutenberg', 'https://www.gutenberg.org'),
            link('Wikisource', 'https://en.wikisource.org'),
            link('Wikipedia', 'https://en.wikipedia.org'),
            link('PicoVox', 'https://github.com/craigahobbs/picovox#readme'),
            link('PicoShelf on GitHub', 'https://github.com/craigahobbs/picoshelf#readme')
        );
        sheetBody.replaceChildren(
            make('p', '', 'PicoShelf reads public-domain books aloud, right in your browser - classics from Standard Ebooks, ' +
                'Project Gutenberg, and Wikisource, and Wikipedia\'s articles. Each book is fetched from its source when you ' +
                'open it.'),
            make('p', '', 'The narrators are PicoVox voices, synthesized on your device as you listen - no recordings. Two ' +
                'small neural networks do the work: one pronounces each word, and the other, trained on about 48 hours of ' +
                'book sentences read by a larger speech model, drives a model of the human voice.'),
            make('p', '', 'Your books, places, and bookmarks stay in this browser - there\'s no account, and nothing about ' +
                'your listening leaves your device. The books you\'ve opened play offline, too.'),
            links
        );
    }


    // The lock screen and media keys
    let mediaHandlersSet = false;
    let mediaKey = '';
    let mediaPosition = null;
    function updateMediaSession() {
        if (!('mediaSession' in navigator) || current === null) {
            return;
        }
        if (!mediaHandlersSet) {
            mediaHandlersSet = true;
            const handlers = {
                // (not the previous book, still in the engine while a book downloads)
                'play': () => {
                    if (isReady()) {
                        engine.play();
                    }
                },
                'pause': () => engine.pause(),
                'seekbackward': () => skip(-1), 'seekforward': () => skip(1), 'previoustrack': () => skip(-1), 'nexttrack': () => skip(1),
                'seekto': (details) => {
                    if (isReady() && Number.isFinite(details.seekTime)) {
                        engine.seekChar(details.seekTime * engine.charsPerSecond());
                        savePosition(true);
                    }
                }
            };
            for (const [action, handler] of Object.entries(handlers)) {
                try {
                    navigator.mediaSession.setActionHandler(action, handler);
                } catch {
                    // An unsupported action
                }
            }
        }
        const book = state.books[current.key];
        const chapter = isReady() ? chapterAt(engine.state().char) : null;
        const key = `${current.key}|${chapter === null ? '' : chapter.title}`;
        if (key !== mediaKey && window.MediaMetadata !== undefined) {
            mediaKey = key;
            navigator.mediaSession.metadata = new window.MediaMetadata({
                'title': chapter === null ? book.title : chapter.title, 'artist': book.author,
                'album': book.title, 'artwork': book.cover ? [{'src': book.cover, 'sizes': '512x768', 'type': 'image/jpeg'}] : []
            });
        }
        const playing = isPlayingOrStarting();
        navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';

        // The lock screen's position and length - the book's estimated time at the narrator's measured speaking rate - set
        // when playing starts or stops, when the position jumps (a seek), and every 10 seconds (the estimate settles)
        if (isReady() && typeof navigator.mediaSession.setPositionState === 'function') {
            const charsPerSecond = engine.charsPerSecond();
            const duration = engine.textLength() / charsPerSecond;
            const position = Math.min(duration, engine.state().char / charsPerSecond);
            const now = window.performance.now();
            const expected = mediaPosition === null ? null :
                mediaPosition.position + (mediaPosition.playing ? (now - mediaPosition.at) / 1000 : 0);
            if (mediaPosition === null || mediaPosition.playing !== playing || Math.abs(expected - position) > 2 ||
                now - mediaPosition.at > 10000) {
                mediaPosition = {'at': now, position, playing};
                try {
                    navigator.mediaSession.setPositionState({duration, 'playbackRate': 1, position});
                } catch {
                    // An invalid state (a book still measuring its length) - the next update sets it
                }
            }
        }
    }


    // Wire up the controls
    element('toLibrary').addEventListener('click', () => {
        if (history.state?.view === 'player') {
            history.back();
        } else {
            showLibrary();
        }
    });
    window.addEventListener('popstate', () => {
        // (back from the player to the library's entry - the library as it was, its address's group link not followed
        // again; a link followed in the player - a fragment navigation, its popstate before its hashchange - opens its book
        // or group on the hashchange; showing the library would clear its hash first)
        const params = decodeHash(window.location.hash);
        if (!playerView.hidden && history.state?.view === 'library') {
            returnedHash = window.location.hash;
            showLibrary();
        } else if (!playerView.hidden && linkBook(params.book ?? '') === null && linkGroup(params) === null) {
            showLibrary();
        }
    });
    playPauseButton.addEventListener('click', togglePlay);
    element('skipBack').addEventListener('click', () => skip(-1));
    element('skipForward').addEventListener('click', () => skip(1));
    sectionBackButton.addEventListener('click', () => skipSection(-1));
    sectionForwardButton.addEventListener('click', () => skipSection(1));
    element('shareButton').addEventListener('click', () => openSheet(renderShare));
    // (the link navigated to - the address may have been replaced since, a group's toggle updating it)
    window.addEventListener('hashchange', (event) => {
        const {hash} = new URL(event.newURL);
        const returned = returnedHash !== null && hash === returnedHash;
        returnedHash = null;
        if (!returned) {
            openLink(hash);
        }
    });
    element('contentsButton').addEventListener('click', () => openSheet(renderContents));
    element('bookmarksButton').addEventListener('click', () => openSheet(renderBookmarks));
    element('settingsButton').addEventListener('click', () => openSheet(renderSettings));
    element('sheetClose').addEventListener('click', closeSheet);
    playerCover.addEventListener('click', () => {
        if (current !== null) {
            renderDetails({...current.book, ...state.books[current.key]});
            showSheet();
        }
    });
    element('aboutButton').addEventListener('click', () => {
        renderAbout();
        showSheet();
    });
    sheet.addEventListener('click', (event) => {
        // A click on the backdrop closes the sheet
        if (event.target === sheet) {
            closeSheet();
        }
    });
    // (a search ends the library's focus on a group - it searches all the books)
    searchForm.addEventListener('submit', (event) => {
        event.preventDefault();
        searchInput.blur();
        browseState.focus = null;
        browse(searchInput.value.trim(), 1);
    });
    searchInput.addEventListener('input', () => {
        window.clearTimeout(searchTimer);
        // (Wikipedia's search is a request a query - it waits for a pause in the typing)
        searchTimer = window.setTimeout(() => {
            browseState.focus = null;
            browse(searchInput.value.trim(), 1);
        }, state.scope === 'wikipedia' ? 500 : 150);
    });
    moreButton.addEventListener('click', () => browse(browseState.query, browseState.page + 1));

    // The back-to-top button - shown as the library scrolls (once a frame)
    let toTopFrame = false;
    window.addEventListener('scroll', () => {
        if (!toTopFrame) {
            toTopFrame = true;
            window.requestAnimationFrame(() => {
                toTopFrame = false;
                renderToTop();
            });
        }
    }, {'passive': true});
    toTopButton.addEventListener('click', () => window.scrollTo({'top': 0, 'behavior': 'smooth'}));
    document.addEventListener('keydown', (event) => {
        if (sheet.open || event.target.closest('input, textarea, button[role="tab"]') || event.metaKey || event.ctrlKey || event.altKey) {
            return;
        }
        if (event.key === ' ' && current !== null && event.target === document.body) {
            event.preventDefault();
            togglePlay();
        } else if (event.key === 'ArrowLeft' && !playerView.hidden) {
            skip(-1);
        } else if (event.key === 'ArrowRight' && !playerView.hidden) {
            skip(1);
        }
    });

    // Keep the place when the page is hidden or closed
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            savePosition(true);
        }
    });
    window.addEventListener('pagehide', () => savePosition(true));

    // Refresh the player and mini player, and remember the place, as playback moves
    window.setInterval(() => {
        renderPlayer();
        updateAddress();
        if (!miniPlayer.hidden) {
            renderMiniPlayer();
        }
        if (current !== null && isPlayingOrStarting()) {
            savePosition(false);
        }
    }, 250);


    // Start - the library, or the player where the listener left off (paused - audio needs a tap to start)
    browse('', 1);
    catalogPromise.then((loaded) => {
        catalog = loaded;
        // The listener's books' covers - the catalog's (a source's cover may have moved - Standard Ebooks' to the site)
        let coverChanged = false;
        for (const book of Object.values(state.books)) {
            const catalogEntry = book.source === 'wikipedia' ? null : findBook(catalog, book.source, book.id);
            if (catalogEntry !== null && (catalogEntry.cover ?? null) !== (book.cover ?? null)) {
                book.cover = catalogEntry.cover ?? null;
                coverChanged = true;
            }
        }
        if (coverChanged) {
            persist();
        }
        renderLibrary();
    }, (error) => {
        catalogError = error.message;
        renderResults();
    });
    const resumeBook = state.current === null ? undefined : state.books[state.current];
    const startHash = window.location.hash;
    const startGroup = linkGroup(decodeHash(startHash));
    if (startGroup !== null) {
        // A library group's link - the group (the listener's book open, not shown)
        history.replaceState({'view': 'library'}, '');
        openLibraryGroup(startGroup);
        if (resumeBook !== undefined) {
            openBook(resumeBook, {'play': false, 'show': false});
        }
    } else if (linkBook(decodeHash(startHash).book ?? '') !== null) {
        // A link - its book, at its section
        history.replaceState({'view': 'library'}, '', `${window.location.pathname}${window.location.search}`);
        openLink(startHash).then((opened) => {
            if (!opened) {
                showLibrary();
            }
        });
    } else if (resumeBook !== undefined && state.view === 'player') {
        history.replaceState({'view': 'library'}, '');
        openBook(resumeBook, {'play': false, 'show': true});
    } else {
        showLibrary();
        if (resumeBook !== undefined) {
            openBook(resumeBook, {'play': false, 'show': false});
        }
    }
}
