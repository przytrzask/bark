# The command palette and history

## The command palette

⌘T (new tab) and ⌘L (this tab), or a click on the address or New Tab, open the palette: a URL or
search, the open tabs, pages you visited before, and every browser action, fuzzy-matched. It is a
transparent view of its own over the window, loaded from the UI's build with `?view=palette`. The actions
are defined once in `packages/protocol/src/actions.ts`, which the app menu and the palette both use.

As in Chrome and Arc, an address being typed completes inline to the site visited most that starts with
it (or, once a `/` is typed, the page), counting each page's visits in the history and the open tabs:
Enter goes there, Tab or → at the end takes the completion to keep typing, and deleting turns it off until
the next character. The completion is the first result, with what was typed alone below it.

Paste several links at once, one a line or with anything between them, and the palette offers **Open N
Links in New Folder**: Enter pins them, in their order and each once, in a new folder at the end of Pinned,
shows the first and selects the folder's name to type over. The rest stay asleep until they are clicked.
Only whole `http:` and `https:` addresses count (`linksIn` in `packages/protocol/src/address.ts`), the
punctuation prose wraps them in taken off, and at most 50 of them. A single link goes to its address as
before, and beside the page (Split View) the links are not gathered.

### Narrowing the palette

As in Arc's command bar, Tab narrows the palette to one kind of result and puts a pill before the field
saying what it searches (`apps/ui/src/palette-scope.ts`):

- **`%` then Tab** lists this profile's open tabs: with nothing typed, the one seen last first and tabs
  not seen since launch after them, in the sidebar's order; typed, the tabs that match, best first, the
  one seen more lately of two equal matches first. `%` alone says "Search Tabs ⇥" at the field's end.
- **Tab on the empty field** lists the browser's actions and installed extensions, with their
  shortcuts, minus New Tab and Open Location, which would only open the palette again.
- **A site's keyword then Tab** searches that site, with a pill in its colour: the text names a site
  from Arc's list (`you` offers YouTube, `twit` X, `gm` nothing) and the field's end says "Search
  YouTube ⇥". Arc's list and colours are in `packages/protocol/src/site-search.ts`. The words are
  escaped whole wherever they land in the site's address, a slash too, so `AC/DC` on Spotify is one
  search; words of dots alone in a site's path (Spotify, Maps) open its search without words, and in a
  query are searched as typed.

Tab on a site's keyword narrows before it takes an inline completion, as in Arc: `yo` narrows
to YouTube even while the history completes it to yogaworks.example; → at the end still takes the
completion. Shift-Tab never narrows or completes. Of the user's own keywords, one typed out in full wins
over Arc's sites. With no scope to narrow to and nothing to complete, Tab moves focus as in any field:
in Split View (⌃⇧=), where the palette only adds pages, so on the empty field too. The Archive's search
field keeps Tab and ⌃K for itself. Backspace on the empty field leaves the scope and gives back what was
typed to enter it (`%`, or `you` for YouTube). Escape leaves the scope; the next Escape closes the
palette.

The user's own keywords are in Settings ▸ General ▸ Site search keywords: a word, a name and an address,
kept in `layout.json` for every profile. An address with `%s` is a site search, which the keyword and Tab
narrow to; one without is a shortcut, whose keyword typed out alone opens it on Return. Only an http or
https address is kept, with any `%s` after its host, that opens the same site whatever is typed:
`https://example.com%s`, `https://%s/x` or `https://\/%s` (a backslash reads as a slash) would let the typed
words choose another site (`keptSiteSearch`). A keyword is one word without a slash or a `%`, which Tab could
never narrow on. A keyword in `layout.json` that doesn't decode goes alone, not the rest of the layout. Importing a Chrome-family profile's history, Arc's
too, brings its keyword engines along (after artile's import in #57): those the user turned on, most used
first, each keyword the user has none for yet.

### Search suggestions

The search engine's suggestions for the typed text are listed last, under "Search suggestions", up to
five, each a search with the engine (`packages/protocol/src/search-suggestions.ts`). They send what is
typed to the engine as it is typed, so until the user answers, two rows in their place ask: "Show
suggestions from Google" turns them on and "Don’t show search suggestions" off; Settings ▸ General
changes the answer, kept in `layout.json`. The shell fetches them (`apps/shell/src/search-suggest.ts`)
from the engine's OpenSearch suggestion address, with no cookies, waiting at most 1.5 seconds, and sends
the palette's view alone the answer (`Channel.searchSuggestions`), never `BrowserState`; a newer text
stops the fetch for an older one, and an answer for another text is not shown. Google, DuckDuckGo, Bing,
Brave Search and Ecosia suggest; Kagi's needs its sign-in, Perplexity has none, and a custom engine's is
unknown, so those ask nothing and show none. The shell asks once the text has stayed the same for 200 ms,
so a word typed is one request, not one a key. The palette tells the shell of every change: a text that
may not be sent goes as an empty one, which stops an ask still waiting, as closing the palette does, and
the shell checks the text again after the wait, before it asks. Nothing is asked for an address or what
passes for one (`localhost:3000`, `example.com/doc`, `x.com?token=…`, `intranet/page`, `//host`,
`[::1]:3000`, `2001:db8::1`, `javascript:…`), escaped or not (`localhost%3A3000`), a path (`/etc/passwd`,
`~/notes`, `\\server\share`), a key or token (`ghp_…`, `sk-…`, `sk_live_…`, a long mix of letters and
digits), a secret by name (`token=…`, `password=…`), a card's number, an email, characters that aren't
seen (a zero-width space, a right-to-left override), a text of more than 100 characters, a shortcut's
keyword, in a scope, in Split View or in the Private profile (`asksSuggestionsFor`). The text is judged as
NFKC makes it, so fullwidth `ｌｏｃａｌｈｏｓｔ` or `＠` count as what they stand for. Two short words with a
slash (`24/7`, `tcp/ip`) and a single word (`intranet`), which can't be told from a search, still go;
better a search goes without suggestions than a text like the others leaves. The shell checks this again for whatever the
palette asks, and sends an answer only if no newer text was asked for and the engine and profile are the
same. Another profile's or engine's suggestions are dropped, and the palette opens without any. A
suggestion is always a search: one that reads as an address (`amazon.com`) searches for it rather than
visiting it, and one longer than 200 characters is dropped. The request goes out as Bark's own do (its
updates), through any `HTTPS_PROXY` set for Bark, not through the pages' network.

### Keys and ranking

↓ and ↑, and on macOS as in Arc ⌃J and ⌃N (down) and ⌃K and ⌃P (up), move the highlight; in the field
⌃K would otherwise delete to the end of the line (`apps/ui/src/palette-keys.ts`). On Windows and Linux
Ctrl+N and Ctrl+P are the app's own shortcuts, so only the arrows move it. ⌥Return opens the
highlighted page or tab beside the active one in Split View instead of where the palette would open it;
beside a Favorite, or with a split already full, there is no room, and it opens or switches as Return does.

Each page is listed once (`apps/ui/src/palette-dedupe.ts`, from Arc's `dedupByTitleAndHostList`): rows
whose addresses match without `www.` and a trailing slash are one page, and on sites whose pages share
titles (GitHub, YouTube, Figma, Notion, Google Docs and Maps, Gmail, Slack, Linear, Zoom, Google Cloud)
so are rows with the same host and title. The Archive's and the history's rows of a page fold into an
open tab's, which ranks with the best score among them, so Enter switches to it instead of opening the
page again; an archived tab's row stays over the history's. Every open tab keeps a row of its own, two on
one page or two untitled documents too. A row folded into an open tab claims nothing more for it, so
another page sharing only the folded row's title stays listed. The active tab, which is not listed, keeps its own page out of
the Archive and the history by its address alone, not its title. Rows without a title are not matched
by title. A page or tab seen lately rises (`apps/ui/src/palette-ranking.ts`): one seen in the last ten
minutes, the last hour, day or week by 30, 22, 14 and 7. A Pinned tab or Favorite restored at launch
counts as not seen until it is shown, which changes nothing of when it sleeps or is archived. Everything
the palette lists is the active profile's: its tabs, its Archive and its history.

The palette learns as it is used, as Arc's command bar does (`packages/protocol/src/palette-memory.ts`).
The page picked for a text, from the open tabs, the Archive or the history, ranks 150 higher for that text
next time, matched or not, and its section goes above the typed text so Enter opens it; an inline
completion, an address typed or a keyword's shortcut keeps Enter. Only the last pick for each text is kept,
for the 500 texts picked for most lately.
An address typed or completed is not learned, as the text already says where it goes. A tab switched to in
the last week rises by 3 for each of its last ten switches. An action run from the palette rises by 2 for
each run, up to ten, and the Actions scope lists the most run first with nothing typed. Each profile keeps
this in `palette.json`, written at most every two seconds; the Private profile learns nothing. Like the
history, it is sent to the palette's view alone (`Channel.paletteMemory`), never in `BrowserState`.
Deleting a page from the history forgets the picks that led to it. Clearing the history, over any range,
keeps only picks to pages still in it: picks aren't dated, so one to a page the history no longer has
goes too. Clearing it all time writes `palette.json` at once with `history.json`. Switches, which name a
tab rather than a page and are kept only for open tabs, and action counts stay.

Installed extensions are listed among the commands as "Extension: ‹name›"; Enter runs the extension's
button, opening its popup under its row when clicked and under the field on Return.

## History and closed tabs

**Archive → View History** (⌘Y on Mac, Ctrl+Y elsewhere) shows visits grouped by local date. Search by
title, domain or URL. Enter either date or both as `YYYY-MM-DD`. Use Older or Newer to move through 80
visits at a time.
Open a web result in a new tab or remove a single visit. Include hidden shows hidden and internal rows from
an import. Imported local file and internal addresses are read-only.

Each ordinary profile has its own local SQLite journal in `visits.sqlite`. It keeps each visit until you
remove it or clear history. Replacing the current address in place updates that visit. On first use, Bark
preserves the last known time and visit count for each address in the old cache. Those records appear as
Legacy. The old cache cannot supply times of earlier visits. An exact imported visit replaces a matching
legacy record. Private profiles do not open a journal.

The palette uses `history.json` for the latest 5,000 web addresses, once each, with its title, icon and
last visit, newest first. Typing in the palette finds them under History, below the open tabs, leaving out
pages a tab is already on. Only the trusted overlay receives history pages. Neither the journal nor the
cache goes into browser state for agents: the shell sends the cache on a channel of its own
(`Channel.history`) to the palette's view alone, while the palette is open and only when it changed. It is
written at most every two seconds, and at once when the browser quits. Inline (`data:`) icons are not
kept. Search terms and visit URLs are excluded from usage events. The journal stays on this device.
⌥⌘⌫ on a highlighted History row deletes that page from the cache and every visit to it from the journal at
once, as Arc's Delete Suggestion does; on any other row it does nothing.

**Clear Browsing Data…** (⇧⌘⌫, the Bark menu or the palette) opens Settings ▸ Privacy, which clears the
active profile's browsing: its history from the last hour, today, the last 7 days or all time; cookies and
every site's storage, and the cache, which Chromium keeps no dates for and so are cleared whole whatever
the range (the extensions' own storage stays); and the downloads list from that range, keeping the files.
With All Time, clearing the history also forgets the closed tabs and each tab's Back and Forward. It asks
once more, naming what goes, before it clears. **Clear Cache** (palette) empties the active profile's HTTP
cache while keeping cookies and site storage; **Clear Cache and Hard Reload** (⌥⇧⌘R, View menu or palette)
does the same and reloads the active page past the cache.

⇧⌘T (Reopen Closed Tab, in the File menu and the palette) brings back the profile's last closed tab, as in
Arc: in its zone and at its place there, with Back and Forward as they were, restored as a sleeping tab
wakes (`navigationHistory.restore`). Each profile remembers its last 25 closed tabs across launches in
`closed-tabs.json` (in memory only for the Private profile). Tabs agents close, tabs moved to another profile
and Today tabs archived for being left unseen are left out; cleared ones are not.

⌘Z takes back the last close made from the sidebar, as in Arc: a tab's ✕, middle click or Close Tab, a
group closed, Clear, or Archive Tabs, with every tab of that one step coming back together. Each further ⌘Z
takes back the step before. It is Bark's until a press into a page (or the palette opening), and the page
still gets the key first, so typing there is undone before a tab comes back. Favorites and Pinned tabs that
a close only puts to sleep are not steps.
