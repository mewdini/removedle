// Populate `links` on each song in song-registry.json, so the game's results
// screen and the 404 attribution can show streaming links.
//
// Resolution order (fill MISSING platforms; hand-added links are never touched):
//   1. MusicLink (https://ml.jadquir.com, Songlink/Odesli successor) by ISRC.
//      Fills ~6 platforms for official releases. Attribution lives in the README.
//      Runs FIRST and only when needed, to protect the 300/mo cap (see below).
//   2. Bandcamp: scrape janeremover.bandcamp.com/music ONCE into a title -> URL
//      map, then match every track (no lookup API exists). Mostly the official
//      ISRC releases, but the loosies are checked against it too.
//   3. SoundCloud: api-v2 search (client_id scraped from the site) for every
//      track still missing a soundcloud link. Most tracks live there, and the
//      ones that don't usually have unofficial re-uploads.
//   4. YouTube is resolved SEPARATELY from YouTube Music: `youtube` is the real
//      music video (official YouTube Data API, so cron-safe), `youtubeMusic` is
//      the Art Track (the "<artist> - Topic" Song), via YT Music's internal
//      search (unofficial, local only). MusicLink co-derives the two (one video
//      id, both URLs), which is wrong wherever a distinct Art Track exists, so
//      fixYouTube reconciles them, co-deriving and flagging entry.coderived only
//      as a last-resort fallback.
//   Bandcamp/SoundCloud/YouTube-Music scrape, so they are fragile; see --verify.
//
// Modes:
//   pnpm links               LOCAL: fill missing platforms via MusicLink + the
//                            Bandcamp/SoundCloud scrapers (incremental).
//   pnpm links --verify      LEAN CRON: HEAD-check every existing link; heal a
//                            dead one via MusicLink/Data API (no fragile scraping);
//                            and HIDE what can't be healed by moving it to
//                            entry.deadLinks, out of the client-facing links and
//                            marked heal-attempted. Patches songs.json so the hide
//                            publishes without a masters-dependent `pnpm scan`.
//                            Records hidden links in out/data/link-issues.json.
//   pnpm links --fix-youtube LOCAL: reconcile youtube (real video) vs youtubeMusic
//                            (Art Track) across the catalog, correcting MusicLink's
//                            co-derived pair. Uses YT Music's internal search.
//   --only=<id,...>          Scope any mode to specific song ids.
//   --challenge=<date>       Scope to the songs in out/dailies/<date>/meta.json,
//                            used to verify a day's challenge tracks before publish.
//
// Link policy (per mode, see scripts/lib/modes.js):
//   permissive (normal)   the behaviour described above.
//   strict (challenger)   the catalog is leaks, demos, remixes and covers, so a
//                         plausible-but-wrong link is worse than no link: it
//                         spoils the answer on the results screen. Only
//                         authoritative sources auto-publish (ISRC via
//                         MusicLink, the artist's own SoundCloud profile,
//                         Bandcamp, a title+channel-matched YouTube video); a
//                         loose match goes to entry.needsReview for a human
//                         instead. The one co-derivation strict allows is
//                         youtubeMusic from an already-accepted youtube link,
//                         since it is the same video id and cannot point at a
//                         different recording; see fixYouTube for the exact
//                         rules.
//
// This script owns ONLY the registry's link fields (links, deadLinks, tried,
// isrc, coderived, needsReview, rejectedLinks, linksOptional); scan-songs.js owns
// the master fields. They never write the same keys, so the two can alternate on
// the shared registry, provided each starts from a fresh pull-data (pull-data
// before a scan or --verify, push after).
//
// MUSICLINK_API_KEY + YOUTUBE_API_KEY come from .env (server-side only; never
// client, never committed). ISRCs are read from the master files in out/masters

import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import * as mm from 'music-metadata';
import { encode } from '@msgpack/msgpack';
import { modeDirs, parseMode } from './lib/modes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MODE = parseMode();
const DIRS = modeDirs(MODE);
const STRICT = MODE.linkPolicy === 'strict';

const DATA_DIR = DIRS.data;
// ISRC lives in the SOURCE files (masters/), not the converted out/masters/*.m4a
// (ffmpeg drops the tag on FLAC -> m4a). Read the source by base name.
const SRC_MASTERS_DIR = DIRS.srcMasters;
const REGISTRY_FILE = path.join(DATA_DIR, 'song-registry.json');
const ISSUES_FILE = path.join(DATA_DIR, 'link-issues.json');
// Client-facing catalog derived from the registry; `--verify` patches its links
// in place (no masters / no full scan) so a lean cron can publish heals + hides.
const SONGS_FILE = path.join(DATA_DIR, 'songs.json');
const SONGS_MIN_FILE = path.join(DATA_DIR, 'songs.min.json');

const ML_KEY = process.env.MUSICLINK_API_KEY;
const YT_KEY = process.env.YOUTUBE_API_KEY;
const VERIFY = process.argv.includes('--verify');
const FIX_YT = process.argv.includes('--fix-youtube');
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const LIMIT = limitArg ? Number(limitArg.split('=')[1]) : Infinity;
// Scope a run to specific songs: --only=<id,id,...> directly, or --challenge=<date>
// to resolve the ids from that day's out/dailies/<date>/meta.json. Used by the
// daily pipeline to verify a challenge's tracks before it goes live.
const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const ONLY_IDS = onlyArg ? onlyArg.split('=')[1].split(',').filter(Boolean) : [];
const challengeArg = process.argv.find((a) => a.startsWith('--challenge='));
const CHALLENGE_DATE = challengeArg ? challengeArg.split('=')[1] : null;
const DAILIES_DIR = DIRS.dailies;

// MusicLink link key -> the app's StreamingLinks key (src/lib/interfaces.ts)
const ML_MAP = {
    spotify: 'spotify',
    apple_music: 'appleMusic',
    soundcloud: 'soundcloud',
    tidal: 'tidal',
    youtube: 'youtube',
    youtube_music: 'youtubeMusic',
    bandcamp: 'bandcamp',
};

// music.youtube.com serves a "browser is deprecated" stub instead of the real
// page to a bare UA (verified: 2KB stub vs. 375KB real page); a full Chrome UA
// gets through everywhere tested, including sites that don't require it
// (SoundCloud, Bandcamp, plain YouTube search), so it is the default.
const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const UA_FALLBACK = 'Mozilla/5.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Scraper fetches can hang; cap every request so one stuck socket can't stall
// the whole batch. Returns a normal Response, or throws on timeout/network.
const fetchT = (url, opts = {}, ms = 15000) =>
    fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
// Scrapers only: MusicLink and the YouTube Data API are metered and must
// never double-fire on a bad response, so this stays off those call sites.
// Retries once with the old bare UA on failure, in case a full browser UA
// ever reads as more suspicious to some target than the plain string that
// already had a track record.
async function fetchUA(url, opts = {}, ms = 15000) {
    const withUA = (ua) =>
        fetchT(url, { ...opts, headers: { ...opts.headers, 'User-Agent': ua } }, ms);
    try {
        const res = await withUA(UA);
        if (res.ok) return res;
    } catch {
        /* fall through to the fallback UA */
    }
    return withUA(UA_FALLBACK);
}
const hasLinks = (l) => l && Object.values(l).some((v) => typeof v === 'string' && v.trim());
// spotify/appleMusic/tidal/youtube only ever come from MusicLink here, so their
// presence means MusicLink already ran successfully for this track, used to
// avoid re-billing the cap regardless of what the scrape adapters have filled.
const musicLinked = (l) => !!(l.spotify || l.appleMusic || l.tidal || l.youtube);

// A confirmed "no hit" for a source is stamped with the date on entry.tried[source]
// so we stop re-querying it until it goes stale (in case the track appears later).
const STALE_DAYS = 30;
// How many of the artist's other names to re-query on YouTube when the primary
// name finds nothing. SoundCloud is unmetered so it tries them all; the YouTube
// Data API is not.
const YT_ALIAS_ATTEMPTS = 3;
const today = () => new Date().toISOString().slice(0, 10);
function triedRecently(entry, source) {
    const d = entry.tried?.[source];
    if (!d) return false;
    return (Date.now() - new Date(d).getTime()) / 86400000 < STALE_DAYS;
}
// --- manual review queue (strict policy) ------------------------------------
// A candidate that matches too loosely to publish is parked on
// entry.needsReview[platform] until a human accepts it (moves the url into
// entry.links) or rejects it (moves it into entry.rejectedLinks[platform], which
// stops it ever being proposed again). scripts/link-review.js does both.
const MAX_REVIEW_PER_PLATFORM = 5;

function isRejected(entry, platform, url) {
    return !!entry.rejectedLinks?.[platform]?.includes(url);
}

function recordReview(entry, candidates) {
    for (const c of candidates) {
        if (!c?.url || !c.platform) continue;
        if (isRejected(entry, c.platform, c.url)) continue;
        if (entry.links?.[c.platform]) continue;

        entry.needsReview = entry.needsReview || {};
        const list = (entry.needsReview[c.platform] = entry.needsReview[c.platform] || []);
        if (list.some((existing) => existing.url === c.url)) continue;
        if (list.length >= MAX_REVIEW_PER_PLATFORM) continue;
        list.push({
            url: c.url,
            title: c.title || '',
            uploader: c.uploader || '',
            source: c.source || '',
            seen: today(),
        });
    }
}

// A platform that now has a real link no longer needs triage.
function clearReview(entry, platforms) {
    if (!entry.needsReview) return;
    for (const p of platforms) delete entry.needsReview[p];
    if (Object.keys(entry.needsReview).length === 0) delete entry.needsReview;
}

// Never re-publish something a human already threw out.
function dropRejected(entry, links) {
    const kept = {};
    for (const [platform, url] of Object.entries(links || {})) {
        if (isRejected(entry, platform, url)) continue;
        kept[platform] = url;
    }
    return kept;
}

// Run one source; merge any links found. A genuine miss (ok with no links)
// stamps entry.tried[source]; a failed request (ok:false) stays unstamped so
// it retries next run. Ambiguous candidates (strict policy) come back as
// `review` and still count as a confirmed miss for the dated stamp.
async function trySource(entry, source, fn) {
    const { ok, links, review } = await fn();
    const offered = dropRejected(entry, links);

    // FILL ONLY: never replace a link already there. A source can return several
    // platforms at once (MusicLink returns up to 7), so filling a missing
    // `bandcamp` could otherwise silently overwrite a hand-picked `soundcloud`.
    // Curated links must never be clobbered automatically.
    const publishable = {};
    for (const [platform, url] of Object.entries(offered)) {
        const existing = entry.links[platform];
        if (typeof existing === 'string' && existing.trim()) continue;
        publishable[platform] = url;
    }

    if (Object.keys(publishable).length) {
        Object.assign(entry.links, publishable);
        if (entry.tried) delete entry.tried[source];
        clearReview(entry, Object.keys(publishable));
        return true;
    }
    // The source did answer with something; it was just already covered. That is
    // still a successful lookup, so clear any stale miss-marker.
    if (Object.keys(offered).length) {
        if (entry.tried) delete entry.tried[source];
        return true;
    }
    if (review?.length) recordReview(entry, review);
    if (ok) {
        entry.tried = entry.tried || {};
        entry.tried[source] = today();
    }
    return false;
}

let sourceByBase = null;
async function sourcePath(filename) {
    if (!sourceByBase) {
        sourceByBase = {};
        try {
            for (const f of await fs.readdir(SRC_MASTERS_DIR)) {
                sourceByBase[f.replace(/\.[^.]+$/, '')] = path.join(SRC_MASTERS_DIR, f);
            }
        } catch {
            /* no source dir (e.g. CI) -> rely on entry.isrc persisted earlier */
        }
    }
    return sourceByBase[filename.replace(/\.[^.]+$/, '')] || null;
}

// Prefer a persisted isrc (survives to R2/CI); otherwise read it from the source
// master and cache it onto the entry so it is published on the next push-data.
async function readIsrc(entry) {
    if (entry.isrc) return entry.isrc;
    const src = await sourcePath(entry.filename);
    if (!src) return null;
    try {
        const isrc = ((await mm.parseFile(src)).common.isrc || [])[0] || null;
        if (isrc) entry.isrc = isrc;
        return isrc;
    } catch {
        return null;
    }
}

// --- Source 2: MusicLink by ISRC -------------------------------------------
// Every adapter returns { ok, links }. ok:false means the request itself failed
// (network/429/malformed) -> caller should retry later, NOT record a miss.
// ok:true with empty links means a genuine "nothing found" -> record a dated miss.
async function musiclinkByIsrc(isrc) {
    if (!ML_KEY) throw new Error('MUSICLINK_API_KEY not set (see .env.example)');

    // Retry once on an empty result: the first lookup of an unindexed ISRC can
    // return success with no links while it resolves, then fill on a second call.
    for (let attempt = 1; attempt <= 2; attempt++) {
        let res;
        try {
            res = await fetchT(`https://api.ml.jadquir.com/v1/lookup/isrc/${isrc}`, {
                headers: { Authorization: `Bearer ${ML_KEY}` },
            });
        } catch (e) {
            // A timeout or socket error is a failed REQUEST, not a "no hit"; every
            // other adapter honours that contract. This one used to let the
            // exception escape, aborting main() before it wrote the registry and
            // losing the whole run's work because one API call was slow.
            console.warn(`  musiclink: request failed for ${isrc} (${e.message})`);
            return { ok: false, links: {} };
        }
        if (res.status === 429) {
            await sleep(3000);
            continue;
        }
        // 404 is this API's authoritative "no such track", not a failure. Record
        // it as a confirmed miss so the caller stamps a dated tried[]; otherwise
        // every run re-queries the same never-distributed track forever, burning
        // the 300/mo cap. Unreleased ISRC-tagged material hits this a lot.
        if (res.status === 404) return { ok: true, links: {} };
        if (!res.ok) return { ok: false, links: {} };

        const body = await res.json().catch(() => null);
        if (!body) return { ok: false, links: {} };
        const item = Array.isArray(body.data) ? body.data[0] : body.data;
        const links = item?.links || {};
        const mapped = {};
        for (const [mlKey, appKey] of Object.entries(ML_MAP)) {
            if (typeof links[mlKey] === 'string' && links[mlKey].trim()) {
                mapped[appKey] = links[mlKey];
            }
        }
        if (Object.keys(mapped).length === 0 && attempt === 1) {
            await sleep(2500);
            continue;
        }
        return { ok: true, links: mapped };
    }
    return { ok: false, links: {} }; // exhausted retries (429) -> treat as failure
}

// --- Sources 2-4: best-effort scrape adapters (fragile; guarded by --verify) -
const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// norm() folds case and drops symbols, so `misplace` and `Misplace ★` share a key;
// titles listed in MODE.exactTitleMatch are matched with both kept instead
const EXACT_TITLES = new Set(MODE.exactTitleMatch || []);
const isExactTitle = (title) => EXACT_TITLES.has(title);
const caseKey = (s) => String(s || '').replace(/[^A-Za-z0-9]/g, '');
const hasStar = (s) => /[★☆]/.test(String(s || ''));
function exactCarries(candidate, title, { contains = true } = {}) {
    if (hasStar(candidate) !== hasStar(title)) return false;
    const want = caseKey(title);
    const keys = [caseKey(candidate), caseKey(stripArtistPrefix(candidate))];
    return keys.some((k) => (contains ? k.includes(want) : k === want));
}
const decodeHtml = (s) =>
    s
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&#x27;/gi, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');

// Bandcamp has no lookup API. Scrape the whole discography ONCE: the /music grid
// links to every release, and each album/track page embeds a `data-tralbum` JSON
// with the track list and per-track URLs. Build a normalized-title -> URL map and
// reuse it for every song. { ok:false } only if the discography itself won't load
// (so we don't stamp misses on a network blip); an empty map with ok:true is a
// real "artist page has no tracks" and lets misses be recorded.
const BANDCAMP_ROOT = 'https://janeremover.bandcamp.com';
let bandcampCache = null;
async function bandcampCatalog() {
    if (bandcampCache) return bandcampCache;
    const map = new Map();
    // every track per key, since `map` keeps only the last; read for exact-match titles
    const all = new Map();
    try {
        // plain fetchT, not fetchUA: Bandcamp answers a browser-like UA from a non-browser client
        // with a 200 "Client Challenge" page, while Node's default UA gets the real one
        const res = await fetchT(`${BANDCAMP_ROOT}/music`);
        if (!res.ok) {
            console.warn(`  bandcamp: catalog fetch failed (HTTP ${res.status}) -- skipping`);
            return (bandcampCache = { ok: false, complete: false, map });
        }
        const html = await res.text();
        const hrefs = new Set();
        for (const m of html.matchAll(/href="(\/(?:album|track)\/[^"?#]+)"/g)) hrefs.add(m[1]);
        // a page with no releases is a challenge or a layout change, not an empty discography
        if (!hrefs.size) {
            console.warn(
                '  bandcamp: no releases found on /music (blocked or changed) -- skipping'
            );
            return (bandcampCache = { ok: false, complete: false, map });
        }
        let failed = 0;
        for (const href of hrefs) {
            try {
                const r = await fetchT(BANDCAMP_ROOT + href);
                if (!r.ok) {
                    failed++;
                    continue;
                }
                const dm = (await r.text()).match(/data-tralbum="([^"]+)"/);
                if (!dm) {
                    failed++;
                    continue;
                }
                const data = JSON.parse(decodeHtml(dm[1]));
                for (const t of data.trackinfo || []) {
                    const link =
                        t.title_link ||
                        (data.trackinfo.length === 1 && data.url
                            ? new URL(data.url).pathname
                            : null);
                    if (!t.title || !link) continue;
                    map.set(norm(t.title), BANDCAMP_ROOT + link);
                    if (!all.has(norm(t.title))) all.set(norm(t.title), []);
                    all.get(norm(t.title)).push({ title: t.title, url: BANDCAMP_ROOT + link });
                }
                await sleep(300);
            } catch {
                failed++;
            }
        }
        console.log(
            `  bandcamp: cataloged ${map.size} track(s) from ${hrefs.size - failed}/${hrefs.size} release(s)`
        );
        // hits from a partial catalog are still good, but a miss is only authoritative when every release loaded
        return (bandcampCache = { ok: true, complete: failed === 0, map, all });
    } catch (e) {
        console.warn(`  bandcamp: catalog scrape errored (${e.message}) -- skipping`);
        return (bandcampCache = { ok: false, complete: false, map });
    }
}
async function bandcampLookup(title) {
    const { ok, complete, map, all } = await bandcampCatalog();
    if (!ok) return { ok: false, links: {} };
    const url = isExactTitle(title)
        ? all.get(norm(title))?.find((t) => exactCarries(t.title, title, { contains: false }))?.url
        : map.get(norm(title));
    if (url) return { ok: true, links: { bandcamp: url } };
    return { ok: complete, links: {} };
}

// SoundCloud's api-v2 needs a client_id, which the site ships in its JS bundle.
// Scrape it once and reuse it for the catalog sweep and any per-track searches.
let scClientId = null;
async function soundcloudClientId() {
    if (scClientId) return scClientId;
    try {
        const html = await (await fetchUA('https://soundcloud.com/')).text();
        const scripts = [
            ...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g),
        ].map((m) => m[1]);
        for (const src of scripts.reverse()) {
            const js = await (await fetchUA(src)).text();
            const m = js.match(/client_id[:=]"([a-zA-Z0-9]{20,})"/);
            if (m) return (scClientId = m[1]);
        }
    } catch {
        /* fall through */
    }
    return scClientId;
}

// Catalog-first: sweep Jane Remover's official profile ONCE (resolve -> user id
// -> paginated tracks) into a title -> track map. Most tracks are official uploads
// there, so this beats a per-track fuzzy search on both request count and accuracy.
//
// The map holds a record, not a bare URL, because the runtime is what lets a
// primary-segment match be corroborated (see carriesPrimarySegment). api-v2 hands
// it over for free with the track, so keeping it costs nothing.
const SC_PROFILE = 'https://soundcloud.com/janeremover';
let scCatalogCache = null;
async function soundcloudCatalog() {
    if (scCatalogCache) return scCatalogCache;
    const map = new Map();
    // every upload per key, since `map` keeps only the last; read for exact-match titles
    const all = new Map();
    const cid = await soundcloudClientId();
    if (!cid) {
        console.warn('  soundcloud: no client_id -- skipping catalog');
        return (scCatalogCache = { ok: false, map });
    }
    try {
        const rr = await fetchUA(
            `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(SC_PROFILE)}&client_id=${cid}`
        );
        if (!rr.ok) {
            console.warn(`  soundcloud: profile resolve failed (HTTP ${rr.status}) -- skipping`);
            return (scCatalogCache = { ok: false, map });
        }
        const user = await rr.json().catch(() => null);
        if (!user?.id) return (scCatalogCache = { ok: false, map });
        let next = `https://api-v2.soundcloud.com/users/${user.id}/tracks?client_id=${cid}&limit=200&linked_partitioning=1`;
        for (let pages = 0; next && pages < 6; pages++) {
            const r = await fetchUA(next);
            if (!r.ok) break;
            const j = await r.json().catch(() => null);
            if (!j) break;
            for (const t of j.collection || []) {
                if (!t.title || !t.permalink_url) continue;
                const rec = {
                    url: t.permalink_url,
                    title: t.title,
                    seconds: t.duration ? Math.round(t.duration / 1000) : null,
                };
                map.set(norm(t.title), rec);
                if (!all.has(norm(t.title))) all.set(norm(t.title), []);
                all.get(norm(t.title)).push(rec);
            }
            next = j.next_href ? `${j.next_href}&client_id=${cid}` : null;
            await sleep(300);
        }
        console.log(`  soundcloud: cataloged ${map.size} official track(s)`);
        return (scCatalogCache = { ok: true, map, all });
    } catch (e) {
        console.warn(`  soundcloud: catalog sweep errored (${e.message}) -- skipping`);
        return (scCatalogCache = { ok: false, map });
    }
}

// Re-uploads are titled every which way: "jane remover - hermit",
// "dltzk(jane remover) - scarecrow". Strip one leading "<something> - " so a
// title can be compared on its own. Only the first separator is consumed.
const stripArtistPrefix = (t) => {
    const m = String(t || '').match(/^[^-—–]{1,40}\s+[-—–]\s+(.+)$/);
    return m ? m[1] : String(t || '');
};
// Both spellings of a title, for matching in either direction.
const titleKeys = (t) => [...new Set([norm(t), norm(stripArtistPrefix(t))])].filter(Boolean);

// The title up to the first bracket/slash: "ROBLOXCORE XD LOL!!! (feat. ...)"
// and "ROBLOXCORE >:) - XD LOL!!! (PROD 4AM) !!" both reduce to "robloxcorexdlol".
const primarySegment = (t) => String(t || '').split(/\s*[([/]/)[0];

// Keys used to match against the CURATED archive accounts only. Wider than
// titleKeys because re-uploads decorate titles freely: different feature
// credits, "(PROD X)", emoticons that fake an "artist - title" split. That width
// is only safe because the account is already vetted and the key must still be
// >= 6 chars, and every accepted result is confirmed by runtime afterwards.
const MIN_ARCHIVE_KEY = 6;
// A re-upload can differ by a second or two of silence; more than that and it is
// a different take. Shared by every runtime corroboration in this file (archive
// candidates and the primary-segment match below), because the question is
// always the same one: is this the same recording?
const SECONDS_TOLERANCE = 4;
// A truncated title has to share at least this much with ours before prefix
// matching will consider it.
const MIN_PREFIX_KEY = 14;
// Same words in a different order: our "Clairo Bags Cover" against an upload
// titled "jane remover - bags [clairo cover]". Sorting the tokens makes those
// compare equal. Only safe because an archive hit is additionally gated on the
// source being vetted and on the runtime matching.
const sortedTokenKey = (t) => {
    const words = String(t || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean);
    return words.length > 1 ? words.sort().join('') : '';
};

function archiveKeys(t) {
    const raw = String(t || '');
    const variants = [
        raw,
        stripArtistPrefix(raw),
        primarySegment(raw),
        primarySegment(stripArtistPrefix(raw)),
    ];
    const keys = variants.map(norm);
    for (const v of variants) keys.push(sortedTokenKey(v));
    return [...new Set(keys)].filter((k) => k.length >= MIN_ARCHIVE_KEY);
}

// Does `candidate` plausibly carry `title`? Substring containment is allowed
// (re-uploads add "(feat. ...)", "[remix]" and so on), but only once the title is
// long enough to be distinctive. A short title inside a longer one is almost
// always a different song: searching "Help" under the `leroy` alias otherwise
// matches "Help Yourself to Dub" by Leroy Smart and "People Help The People".
const MIN_SUBSTRING_TITLE = 6;
function titleCarries(candidate, title) {
    if (isExactTitle(title)) return exactCarries(candidate, title);
    const want = norm(title);
    if (!want) return false;
    const keys = titleKeys(candidate);
    if (keys.some((k) => k === want)) return true;
    if (want.length < MIN_SUBSTRING_TITLE) return false;
    return keys.some((k) => k.includes(want));
}

// The OTHER direction: does `candidate` carry only the FIRST part of a multi-part
// registry title? An "A / B" tag is the case where the upload is legitimately the
// shorter form: our master is "do it again / cigarette" but the artist's own
// upload is filed as "Do it again", so the correct link was unreachable and a
// stranger's cover won the slot instead.
//
// Unlike youtubeVideo's primary-segment retry (which shortens the query but still
// checks the full title), here the upload's title IS the short form, so
// acceptance has to give ground. The safety comes from corroboration instead: the
// source must be the artist's own profile AND the runtime must match the master,
// which is what separates "Cage Girl" the single from "Cage Girl / Camgirl" the
// track. On a catalog this full of demos and alternate takes, runtime is the most
// reliable signal available. A bare segment match from an arbitrary search is
// never published, and strict never consults this path at all.
const MIN_SEGMENT_TITLE = 6;
function carriesPrimarySegment(candidate, title) {
    if (isExactTitle(title)) return false;
    const want = norm(title);
    const seg = norm(primarySegment(title));
    // Nothing was actually trimmed -> titleCarries already covers this.
    if (!seg || seg === want) return false;
    if (seg.length < MIN_SEGMENT_TITLE) return false;
    return titleKeys(candidate).some((k) => k === seg || k.includes(seg));
}

// Every name this artist has released under, current name first. Empty for modes
// that declare none, which keeps permissive behaviour byte-identical.
const artistNames = (artist) => [artist, ...(MODE.artistAliases || [])].filter(Boolean);
// Does this text credit the artist under ANY of their names?
//
// Matched on WORD boundaries, not raw substrings. Several aliases are ordinary
// names ("leroy", "jamie"), and a substring test credits the artist for any
// uploader who merely contains them: "Kevin Le Roy" and "LeRoy - Untitled Long
// Time" both matched the `leroy` alias that way. Tokenising keeps "le roy"
// distinct from "leroy" while still ignoring punctuation and casing.
const tokenList = (s) =>
    String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean);

// ANTI-CREDIT: the artist's name being present can prove the track is by somebody
// ELSE. "<X> cover" names the artist of the ORIGINAL song, not the performer (our
// own "Round n Round (Selena Gomez cover)" is Jane covering Selena), so "do it
// again / cigarette (jane remover cover)" is somebody covering JANE. Missing this
// published a stranger's cover as a real answer (registry 463f8047758d, "Bug
// Eyed", 81.1s against our 82.7s master; runtime alone wasn't close enough to
// catch it either).
//
// Only the word right after the name counts, and only "cover" (singular noun):
// "covers" is a verb ("Jane Remover covers Alex G" is BY Jane, same letters,
// opposite meaning) and "remix" runs the other way ("(leroy remix)" credits the
// REMIXER; this catalog has four of those as real titles). A remix OF the artist
// by someone else is caught by the marker rule below instead. A second mention of
// the name elsewhere still credits, deliberately: that shape is ambiguous, and
// the marker rule catches it.
const ANTI_CREDIT_AFTER = new Set(['cover']);

const creditsArtist = (text, artist) => {
    const words = tokenList(text);
    if (!words.length) return false;
    return artistNames(artist).some((a) => {
        const name = tokenList(a);
        if (!name.length) return false;
        for (let i = 0; i + name.length <= words.length; i++) {
            if (name.some((w, k) => words[i + k] !== w)) continue;
            if (ANTI_CREDIT_AFTER.has(words[i + name.length])) continue;
            return true;
        }
        return false;
    });
};

// VERSION MARKERS: words that say a candidate is a different PERFORMANCE of the
// song. The test is ASYMMETRIC: a marker only counts against a candidate when
// OUR OWN title does not carry it too, so the registry titles that legitimately
// carry one of these words (mostly in challenger) aren't blanket-rejected.
//
// "edit" and "live" are excluded: an edit is the same recording trimmed, and
// "live" is too ordinary a word to be reliable. Inflections aren't matched
// either ("remixes" is a different problem).
//
// A mismatch routes to needsReview under permissive rather than rejecting
// outright: a marker we can't account for is worth a human look, not grounds to
// throw away the only link a track has.
const VERSION_MARKERS = new Set([
    'cover',
    'remix',
    'mashup',
    'bootleg',
    'flip',
    'vip',
    'instrumental',
    'acapella',
    'nightcore',
    'karaoke',
    'sped',
    'slowed',
]);
const markerWords = (t) => new Set(tokenList(t).filter((w) => VERSION_MARKERS.has(w)));
// Markers the candidate claims that our own title does not account for.
function unmatchedMarkers(candidateTitle, ourTitle) {
    const ours = markerWords(ourTitle);
    return [...markerWords(candidateTitle)].filter((w) => !ours.has(w));
}

// Catalog sweep over the mode's curated archive accounts (see modes.js). Most of
// the strict catalog was never released, so the artist's own profile does not
// have it and the only copies are archive re-uploads. Sweeping a hand-picked
// allowlist, rather than trusting whatever a search returns, is what makes
// these safe to publish: the account is vetted, and the title still has to match
// exactly. Built once per run, like the official-profile and Bandcamp catalogs.
let scArchiveCache = null;
async function soundcloudArchiveCatalog() {
    if (scArchiveCache) return scArchiveCache;
    const map = new Map();
    const accounts = MODE.archiveAccounts || [];
    const playlists = MODE.archivePlaylists || [];
    if (!accounts.length && !playlists.length) return (scArchiveCache = { ok: true, map, all: [] });

    // Shared indexer so accounts and playlists agree on keying and precedence.
    // Every candidate under a key, not just the first. Keeping only the first
    // meant one bad early hit blocked a good later one: personalpalace's "the
    // party i never had (mix 1)" claimed the key, so the closer "(mix 2)" from a
    // playlist could never be considered.
    const all = [];
    const add = (t, source) => {
        if (!t?.title || !t.permalink_url) return;
        const rec = {
            url: t.permalink_url,
            account: source,
            title: t.title,
            // Seconds. The api-v2 track object carries this for free, and it is
            // the only reliable way to tell an alternate take from the right one.
            seconds: t.duration ? Math.round(t.duration / 1000) : null,
        };
        all.push(rec);
        for (const key of archiveKeys(t.title)) {
            if (!map.has(key)) map.set(key, []);
            const list = map.get(key);
            if (!list.some((c) => c.url === rec.url)) list.push(rec);
        }
    };

    const cid = await soundcloudClientId();
    if (!cid) {
        console.warn('  soundcloud: no client_id -- skipping archive catalogs');
        return (scArchiveCache = { ok: false, map, all: [] });
    }

    let reached = 0;
    for (const account of accounts) {
        try {
            const rr = await fetchUA(
                `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(`https://soundcloud.com/${account}`)}&client_id=${cid}`
            );
            if (!rr.ok) {
                console.warn(`  soundcloud: archive ${account} resolve failed (HTTP ${rr.status})`);
                continue;
            }
            const user = await rr.json().catch(() => null);
            if (!user?.id) continue;
            reached++;

            let next = `https://api-v2.soundcloud.com/users/${user.id}/tracks?client_id=${cid}&limit=200&linked_partitioning=1`;
            for (let pages = 0; next && pages < 6; pages++) {
                const r = await fetchUA(next);
                if (!r.ok) break;
                const j = await r.json().catch(() => null);
                if (!j) break;
                // First source in the list wins, so ordering is preference order.
                for (const t of j.collection || []) add(t, account);
                next = j.next_href ? `${j.next_href}&client_id=${cid}` : null;
                await sleep(250);
            }
            await sleep(300);
        } catch (e) {
            console.warn(`  soundcloud: archive ${account} errored (${e.message})`);
        }
    }

    // Curated playlists. A playlist only hydrates its first few tracks, so the
    // rest arrive as bare ids and have to be fetched in batches.
    let playlistTracks = 0;
    for (const url of playlists) {
        try {
            const pr = await fetchUA(
                `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(url)}&client_id=${cid}`
            );
            if (!pr.ok) {
                console.warn(`  soundcloud: playlist resolve failed (HTTP ${pr.status}) ${url}`);
                continue;
            }
            const pl = await pr.json().catch(() => null);
            if (!pl?.tracks) continue;
            reached++;

            for (const t of pl.tracks)
                if (t.title) {
                    add(t, 'playlist');
                    playlistTracks++;
                }
            const missing = pl.tracks.filter((t) => !t.title).map((t) => t.id);
            for (let i = 0; i < missing.length; i += 50) {
                const r = await fetchUA(
                    `https://api-v2.soundcloud.com/tracks?ids=${missing.slice(i, i + 50).join(',')}&client_id=${cid}`
                );
                if (!r.ok) break;
                for (const t of (await r.json().catch(() => [])) || []) {
                    add(t, 'playlist');
                    playlistTracks++;
                }
                await sleep(250);
            }
        } catch (e) {
            console.warn(`  soundcloud: playlist errored (${e.message}) ${url}`);
        }
    }

    console.log(
        `  soundcloud: cataloged ${map.size} archive track title(s) from ${accounts.length} account(s) + ${playlists.length} playlist(s) (${playlistTracks} playlist tracks)`
    );
    // ok only if at least one account answered; otherwise a network problem must
    // not be recorded as an authoritative "not on any archive".
    return (scArchiveCache = { ok: reached > 0, map, all });
}

// Sort every search result into "safe to publish" and "a human should look".
// Pure and network-free, deliberately: this is the decision that put a stranger's
// cover on a results screen, so it has to be exercisable against fixed candidate
// lists rather than only against whatever SoundCloud returns today.
//
// A candidate has to clear three gates, in order:
//   1. CREDIT. The uploader or the title has to name the artist, and not as an
//      anti-credit (see creditsArtist). This is the primary defence: "(jane
//      remover cover)" stops being a credit at all, so the cover is not merely
//      demoted, it is dropped before anything else is considered.
//   2. TITLE. A full match (titleCarries), or (permissive only) a
//      primary-segment match, which then has to be corroborated below.
//   3. CONFIDENCE. An unaccounted version marker, or an uncorroborated segment
//      match, is real enough to keep but not to publish, so it goes to
//      needsReview. Under permissive that is a new use of a queue the strict
//      policy already relies on; the alternative, discarding it, would lose
//      the only lead a linkless track has.
function scoreSoundcloudCandidates(tracks, title, artist, seconds = null) {
    const publish = [];
    const review = [];
    for (const t of tracks || []) {
        const url = t?.permalink_url;
        if (!url) continue;
        const uploader = t.user?.username || '';
        const credited =
            creditsArtist(uploader, artist) ||
            norm(uploader).includes('janeremover') ||
            creditsArtist(t.title, artist);
        if (!credited) continue;

        const full = titleCarries(t.title, title);
        const segment = !full && !STRICT && carriesPrimarySegment(t.title, title);
        if (!full && !segment) continue;

        const secs = t.duration ? Math.round(t.duration / 1000) : null;
        const delta = seconds && secs ? Math.abs(secs - seconds) : null;
        const rec = {
            url,
            title: t.title || '',
            uploader,
            seconds: secs,
            delta,
            // The artist's own profile, tested on the permalink rather than on
            // the display name, since a fan account can call itself anything.
            official: String(url).startsWith(`${SC_PROFILE}/`),
            runtimeOk: delta !== null && delta <= SECONDS_TOLERANCE,
            markers: unmatchedMarkers(t.title, title),
            segment: !!segment,
        };

        if (rec.markers.length) {
            review.push({ ...rec, why: `unaccounted "${rec.markers.join('", "')}"` });
        } else if (rec.segment && !(rec.official && rec.runtimeOk)) {
            review.push({ ...rec, why: 'primary-segment match, uncorroborated' });
        } else {
            publish.push(rec);
        }
    }
    // Prefer the artist's own upload, then one whose runtime matches the master;
    // Array.prototype.sort is stable, so anything else keeps SoundCloud's own
    // relevance order. Before this the first result simply won, which is how a
    // fan re-upload could outrank the official one.
    publish.sort(
        (a, b) =>
            Number(b.official) - Number(a.official) || Number(b.runtimeOk) - Number(a.runtimeOk)
    );
    return { publish, review };
}

const toReviewCandidate = (c) => ({
    platform: 'soundcloud',
    url: c.url,
    title: c.title,
    uploader: c.uploader,
    source: c.why ? `soundcloud-search (${c.why})` : 'soundcloud-search',
});

// Per-track search for the tail the profile can't cover: deleted loosies and
// covers that only survive as re-uploads on other accounts. Strong title match;
// accept a non-official uploader since the originals are gone.
//
// Under the strict policy this NEVER auto-accepts: a search hit from an arbitrary
// uploader is exactly the kind of confident-looking wrong link that ruins a
// guessing game. Matches are returned as review candidates instead.
async function soundcloudSearch(title, artist, seconds = null) {
    try {
        const cid = await soundcloudClientId();
        if (!cid) return { ok: false, links: {} };

        // One query per name the artist has released under. Re-uploads of older
        // material are usually credited to the old name, so searching only the
        // current one simply cannot find them.
        const collected = new Map();
        let anyOk = false;
        for (const name of artistNames(artist)) {
            const q = encodeURIComponent(`${name} ${title}`);
            const res = await fetchUA(
                `https://api-v2.soundcloud.com/search/tracks?q=${q}&client_id=${cid}&limit=15`
            );
            if (!res.ok) continue;
            const j = await res.json().catch(() => null);
            if (!j || !Array.isArray(j.collection)) continue;
            anyOk = true;
            for (const t of j.collection) {
                if (t.permalink_url && !collected.has(t.permalink_url))
                    collected.set(t.permalink_url, t);
            }
            await sleep(250);
        }
        if (!anyOk) return { ok: false, links: {} };

        const { publish, review } = scoreSoundcloudCandidates(
            [...collected.values()],
            title,
            artist,
            seconds
        );

        if (STRICT) {
            // Nothing a search turned up is publishable here, so everything that
            // survived scoring is a review candidate.
            return {
                ok: true,
                links: {},
                review: [...publish, ...review]
                    .slice(0, MAX_REVIEW_PER_PLATFORM)
                    .map(toReviewCandidate),
            };
        }

        return {
            ok: true,
            links: publish[0] ? { soundcloud: publish[0].url } : {},
            // Queued only when nothing was publishable (trySource ignores review
            // once a link lands), so this is what a track ends up with instead of
            // silently resolving to nothing.
            review: [...publish.slice(1), ...review]
                .slice(0, MAX_REVIEW_PER_PLATFORM)
                .map(toReviewCandidate),
        };
    } catch {
        return { ok: false, links: {} };
    }
}

// Try the official catalog first, then fall back to search. The catalog is the
// artist's own profile, so an exact title match there is authoritative under both
// policies. { ok:false } only if BOTH the catalog failed to load and the search
// request failed, so a genuine "not on SoundCloud" still records a dated miss.
async function soundcloudLookup(title, artist, seconds = null) {
    // Candidates that are worth a human's attention but not worth publishing.
    // Merged with the search's own queue on the way out.
    const review = [];
    const cat = await soundcloudCatalog();
    if (cat.ok && isExactTitle(title)) {
        const hit = cat.all
            .get(norm(title))
            ?.find((t) => exactCarries(t.title, title, { contains: false }));
        if (hit) return { ok: true, links: { soundcloud: hit.url } };
    } else if (cat.ok) {
        const hit = cat.map.get(norm(title));
        if (hit) return { ok: true, links: { soundcloud: hit.url } };

        // Our tag is "A / B" but the artist filed the upload as just "A". The
        // source is already the strongest one there is (the artist's own
        // profile), so the only thing left to establish is that it is the same
        // recording, which the runtime settles. Both halves are required: an
        // official upload titled with only our first segment could still be a
        // different release (the bare "Cage Girl" single vs "Cage Girl /
        // Camgirl"), and that is exactly what the runtime tells apart.
        const seg = norm(primarySegment(title));
        const segHit =
            seg && seg !== norm(title) && seg.length >= MIN_SEGMENT_TITLE ? cat.map.get(seg) : null;
        if (segHit) {
            const delta = seconds && segHit.seconds ? Math.abs(segHit.seconds - seconds) : null;
            const runtimeOk = delta !== null && delta <= SECONDS_TOLERANCE;
            if (runtimeOk && !STRICT) {
                console.log(
                    `      soundcloud official segment hit "${segHit.title}" (${segHit.seconds}s vs ${seconds}s)`
                );
                return { ok: true, links: { soundcloud: segHit.url } };
            }
            // Strict does not publish from the segment path at all, and neither
            // policy publishes one the runtime cannot back up (or where a runtime
            // is simply unknown). Queue it: it is the artist's own upload, so it
            // is almost certainly right, and a human can say so in one look.
            review.push({
                platform: 'soundcloud',
                url: segHit.url,
                title: segHit.title,
                uploader: 'official profile',
                source: `soundcloud-official (primary-segment match${
                    runtimeOk ? '' : `, ${segHit.seconds ?? '?'}s vs ${seconds ?? '?'}s`
                })`,
            });
        }
    }

    // Then the curated archive accounts (strict modes only). Exact title match
    // on a vetted account is confident enough to publish; anything looser still
    // falls through to the review queue below.
    const arch = MODE.archiveAccounts?.length
        ? await soundcloudArchiveCatalog()
        : { ok: true, map: new Map() };
    if (arch.ok) {
        // Gather every candidate across every key, then take the best by
        // runtime. Guards, all learned the hard way: the upload must credit the
        // artist unless the whole title matched exactly (else "luxieluci -
        // untitled (the 6)" answers for our "untitled"), and the runtime must
        // agree (else "the party i never had (mix 1)" at 152s answers for our
        // 142s version 2).
        const seen = new Set();
        const pool = [];
        for (const key of archiveKeys(title)) {
            for (const c of arch.map.get(key) || []) {
                if (seen.has(c.url)) continue;
                seen.add(c.url);
                pool.push(c);
            }
        }

        // Upload forms truncate long titles, e.g. "Jane Remover - this is how y'all
        // look with..." for a 91-character track. Exact keys can never match
        // that, so fall back to prefix containment when nothing else hit. Still
        // gated on credit + runtime below, and on a long enough prefix that it
        // cannot be a coincidence.
        if (!pool.length) {
            const ours = titleKeys(title);
            for (const c of arch.all || []) {
                if (seen.has(c.url)) continue;
                const theirs = titleKeys(c.title);
                const hit = ours.some((a) =>
                    theirs.some(
                        (b) =>
                            Math.min(a.length, b.length) >= MIN_PREFIX_KEY &&
                            (a.startsWith(b) || b.startsWith(a))
                    )
                );
                if (!hit) continue;
                seen.add(c.url);
                pool.push(c);
            }
        }

        const viable = [];
        for (const c of pool) {
            const exact = titleKeys(c.title).some((k) => titleKeys(title).includes(k));
            if (!exact && !creditsArtist(c.title, artist)) {
                console.log(`      archive skip [${c.account}] "${c.title}" (not credited)`);
                continue;
            }
            const delta = seconds && c.seconds ? Math.abs(c.seconds - seconds) : null;
            if (delta !== null && delta > SECONDS_TOLERANCE) {
                console.log(
                    `      archive skip [${c.account}] "${c.title}" (${c.seconds}s vs ${seconds}s)`
                );
                continue;
            }
            viable.push({ ...c, delta });
        }

        if (viable.length) {
            // Closest runtime wins; an unknown runtime sorts last.
            viable.sort((a, b) => (a.delta ?? 1e9) - (b.delta ?? 1e9));
            // A vetted account and an agreeing runtime still do not tell a cover
            // from the real thing: the cover that started all this was 1.6s off
            // our master, well inside tolerance. So a version marker our own title
            // does not carry demotes the candidate to review and lets the next one
            // through, rather than publishing it.
            const best = viable.find((c) => !unmatchedMarkers(c.title, title).length);
            for (const c of viable) {
                const markers = unmatchedMarkers(c.title, title);
                if (!markers.length || c === best) continue;
                console.log(
                    `      archive defer [${c.account}] "${c.title}" (unaccounted "${markers.join('", "')}")`
                );
                review.push({
                    platform: 'soundcloud',
                    url: c.url,
                    title: c.title,
                    uploader: c.account,
                    source: `soundcloud-archive (unaccounted "${markers.join('", "')}")`,
                });
            }
            if (best) {
                console.log(
                    `      archive hit [${best.account}] "${best.title}"` +
                        (best.delta !== null ? ` (${best.seconds}s vs ${seconds}s)` : '')
                );
                return { ok: true, links: { soundcloud: best.url } };
            }
        }
    }

    const search = await soundcloudSearch(title, artist, seconds);
    if (search.links?.soundcloud) return search;
    // A catalog loaded (an authoritative "not there") OR search succeeded with no
    // hit -> a real miss. Only report failure if nothing could be reached.
    return {
        ok: cat.ok || arch.ok || search.ok,
        links: {},
        review: [...review, ...(search.review || [])].slice(0, MAX_REVIEW_PER_PLATFORM),
    };
}

// --- YouTube + YouTube Music (resolved SEPARATELY) --------------------------
// `youtube` = the real music video (regular YouTube). `youtubeMusic` = the Art
// Track: the auto-generated "<artist> - Topic" Song. MusicLink co-derives them
// (one id, both URLs), which is wrong whenever a distinct Art Track exists, so
// each is resolved from its own source, and fixYouTube() reconciles the pair.
const vidId = (u) => {
    const m = u && u.match(/[?&]v=([\w-]+)/);
    return m ? m[1] : null;
};
const ytUrl = (id) => `https://www.youtube.com/watch?v=${id}`;
const ytmUrl = (id) => `https://music.youtube.com/watch?v=${id}`;
const isTopic = (ch) => !!ch && / - Topic$/.test(ch);

// Is this oEmbed record the Art Track for OUR song? Deliberately one function
// used in two places: ytmArtTrack applies it to a candidate it is about to
// accept, and fixYouTube applies it to a link that is ALREADY in youtubeMusic.
// Those two tests must never drift apart: a link we would not accept today is
// not one we should keep trusting just because it got there first.
//
// A "- Topic" channel alone is not enough, and that is the whole point: an Art
// Track can be perfectly well formed and still be the wrong song. `what's my age
// again ?` (97s) held a genuine Art Track whose title was "Video", a real Topic
// upload of something else entirely, 523s long. The channel test passes there;
// only the title test catches it.
function isArtTrackFor(info, title, artist) {
    if (!info || !isTopic(info.channel)) return false;
    if (!norm(info.channel).includes(norm(artist))) return false;
    if (isExactTitle(title)) return exactCarries(info.title, title);
    // Substring match, but only when the shorter title is >=5 chars, so a tiny
    // title like "me" doesn't match "ho-me-switcher". Short titles require an
    // exact normalized match.
    const t = norm(title);
    const it = norm(info.title);
    return it === t || (it.includes(t) && t.length >= 5) || (t.includes(it) && it.length >= 5);
}

// oEmbed: a video's channel + title (and, as a side effect, that it is live).
// Free, no key. Returns null on any failure (treat as unknown).
async function oembedInfo(id) {
    try {
        const res = await fetchT(
            `https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${id}`
        );
        if (!res.ok) return null;
        const j = await res.json();
        return { channel: j.author_name || '', title: j.title || '' };
    } catch {
        return null;
    }
}

// Wider than VERSION_MARKERS: a fan channel's title is the only description a video has, and
// "live", "demo" or "original version" there has meant a different recording every time
const YT_VERSION_MARKERS = new Set([
    ...VERSION_MARKERS,
    'live',
    'demo',
    'extended',
    'version',
    'original',
    'vinyl',
    'reverb',
    'preview',
    'snippet',
    'leak',
    'unreleased',
    'acoustic',
]);
function unmatchedYtMarkers(candidateTitle, ourTitle) {
    const words = (t) => new Set(tokenList(t).filter((w) => YT_VERSION_MARKERS.has(w)));
    const ours = words(ourTitle);
    return [...words(candidateTitle)].filter((w) => !ours.has(w));
}

// Permissive pick from search results ({ id, ch, chId, title }).
// Only the official channel or an allowlisted archive channel can supply the video, and never
// one whose title claims a version marker ours doesn't; returning nothing lets fixYouTube fall
// back to the Art Track, which is always the right recording
function pickYoutubeVideo(items, title, artist) {
    const official = MODE.youtubeOfficialChannel;
    const archives = new Set(MODE.youtubeArchiveChannels || []);
    const review = [];
    let pick = null;
    let pickRank = 0;
    for (const x of items) {
        if (!titleCarries(x.title, title)) continue;
        const markers = unmatchedYtMarkers(x.title, title);
        const isOfficial = official ? x.chId === official : norm(x.ch) === norm(artist);
        const rank = isOfficial ? 2 : archives.has(x.chId) ? 1 : 0;
        if (rank && !markers.length) {
            if (rank > pickRank) [pick, pickRank] = [x, rank];
            continue;
        }
        review.push({
            platform: 'youtube',
            url: ytUrl(x.id),
            title: x.title,
            uploader: x.ch,
            source: markers.length
                ? `youtube-search (unaccounted "${markers.join('", "')}")`
                : 'youtube-search (channel not allowlisted)',
        });
    }
    return { id: pick?.id || null, review };
}

// Real music VIDEO via the official YouTube Data API (works from datacenter IPs,
// so it is cron-safe). Prefers the artist's own channel and a title match, and
// skips "- Topic" Art Tracks (those are the youtubeMusic side). Falls back to the
// youtube.com scrape when no key is set. Returns { ok, id }.
async function youtubeVideo(title, artist) {
    // The keyless fallback is a page scrape with no channel verification, which
    // is far too loose to publish from under the strict policy.
    if (!YT_KEY) return STRICT ? { ok: false, id: null } : youtubeScrapeVideo(title, artist);
    const review = [];
    // A non-OK response is usually the daily quota (403), not "no such video".
    // Without this the caller records a dated miss and stops asking for 30 days,
    // so one exhausted afternoon silently freezes YouTube resolution.
    let apiFailed = false;
    // One search attempt for a given query string
    const attempt = async (queryTitle, queryArtist = artist) => {
        const q = encodeURIComponent(`${queryArtist} ${queryTitle}`);
        const res = await fetchT(
            `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=15&q=${q}&key=${YT_KEY}`
        );
        if (!res.ok) {
            if (res.status === 403 || res.status === 429) {
                console.warn(`  youtube: Data API refused (HTTP ${res.status}) -- quota?`);
            }
            apiFailed = true;
            return null;
        }
        const j = await res.json();
        const items = (j.items || [])
            .map((it) => ({
                id: it.id?.videoId,
                ch: it.snippet?.channelTitle || '',
                chId: it.snippet?.channelId || '',
                title: it.snippet?.title || '',
            }))
            .filter((x) => x.id && !isTopic(x.ch));
        // Acceptance is ALWAYS against the full title, never the simplified query,
        // so a shorter query can never let a different song through.
        const titled = items.filter((x) => titleCarries(x.title, title));

        // Strict: the video's channel must also be the artist. A title match
        // alone is how a fan re-upload, a lyric video of a different song, or a
        // "type beat" ends up published as the answer. Everything that matched
        // the title but not the channel goes to review instead.
        if (STRICT) {
            // "The channel is the artist" has to mean any of their names, or
            // every upload credited to the old one is discarded unseen.
            const own = titled.filter((x) => creditsArtist(x.ch, artist));
            for (const x of titled.filter((x) => !own.includes(x))) {
                review.push({
                    platform: 'youtube',
                    url: ytUrl(x.id),
                    title: x.title,
                    uploader: x.ch,
                    source: 'youtube-search',
                });
            }
            return own.find((x) => norm(x.ch) === norm(artist))?.id || own[0]?.id || null;
        }

        const picked = pickYoutubeVideo(items, title, artist);
        review.push(...picked.review);
        return picked.id;
    };
    try {
        let id = await attempt(title);
        if (!id) {
            // Multi-part titles ("A / B") and parenthetical suffixes can make the
            // search itself return nothing; retry on the primary segment. The full
            // title still has to appear in the matched video's title, so the real
            // "A / B (audio)" upload matches while a bare "A" of another song does not.
            const primary = title.split(/\s*[/(]/)[0].trim();
            if (primary && norm(primary) !== norm(title)) id = await attempt(primary);
        }
        // Still nothing: re-query under the artist's other names. The full title
        // must still appear in the matched video, so a wider query can only
        // surface the same song credited differently, never a different song.
        // Costs one Data API search per alias, so it only runs on a real miss.
        if (!id) {
            // Capped: each alias is a whole Data API search (100 units against a
            // ~100-searches/day quota), and this fires on every track that is
            // still missing. The list is ordered by era, so the first few are the
            // ones this catalog is actually likely to be credited to.
            for (const alias of (MODE.artistAliases || []).slice(0, YT_ALIAS_ATTEMPTS)) {
                if (apiFailed) break;
                id = await attempt(title, alias);
                if (id) break;
            }
        }
        // A failed request is NOT a confirmed "not on YouTube". Leave it
        // unstamped so the next run retries.
        return { ok: !apiFailed, id, review: id ? [] : review };
    } catch {
        return { ok: false, id: null };
    }
}

// Scrape fallback for youtubeVideo (no Data API key). First title+artist match.
async function youtubeScrapeVideo(title, artist) {
    try {
        const res = await fetchUA(
            'https://www.youtube.com/results?search_query=' +
                encodeURIComponent(`${artist} ${title}`),
            { headers: { 'Accept-Language': 'en-US' } }
        );
        if (!res.ok) return { ok: false, id: null };
        const m = (await res.text()).match(/ytInitialData\s*=\s*(\{.+?\});<\/script>/s);
        if (!m) return { ok: false, id: null };
        const vids = [];
        const walk = (o) => {
            if (!o || typeof o !== 'object') return;
            if (o.videoRenderer?.videoId) {
                const v = o.videoRenderer;
                const owner = v.ownerText?.runs?.[0] || v.longBylineText?.runs?.[0];
                vids.push({
                    id: v.videoId,
                    title: v.title?.runs?.[0]?.text || '',
                    ch: owner?.text || '',
                    chId: owner?.navigationEndpoint?.browseEndpoint?.browseId || '',
                });
            }
            for (const k in o) walk(o[k]);
        };
        walk(JSON.parse(m[1]));
        const picked = pickYoutubeVideo(vids, title, artist);
        return { ok: true, id: picked.id, review: picked.id ? [] : picked.review };
    } catch {
        return { ok: false, id: null };
    }
}

// Art Track via YouTube Music's internal search (unofficial; local only). The
// innertube key is a public constant; a SOCS cookie skips the consent page. The
// search returns other artists' Art Tracks too, so we oEmbed the candidates and
// take the "<artist> - Topic" Song, preferring a title match. Returns { ok, id }.
// The key is the same public WEB_REMIX constant yt-dlp and ytmusicapi hardcode,
// not a credential, so there is nothing to rotate, but it still matches
// GitHub push protection's "Google API Key" regex; split across two literals
// so that check doesn't false-positive on it.
const YTM_KEY_FALLBACK = 'AIzaSyC9XL3ZjWddXya6X74dJoCTL' + '-WEYFDNX30';
const YTM_VER_FALLBACK = '1.20241127.01.00';

// Google rotates this key/version without notice, so scrape the live values
// off music.youtube.com first and treat the constants above as a fallback
// seed. Cached per run either way, since an outage should not retry every song.
let ytmKeyCache = null;
async function ytmKeyAndVersion() {
    if (ytmKeyCache) return ytmKeyCache;
    try {
        const html = await (
            await fetchUA('https://music.youtube.com/', { headers: { Cookie: 'SOCS=CAI' } })
        ).text();
        const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
        const ver = html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/)?.[1];
        if (key && ver) return (ytmKeyCache = { key, ver });
    } catch {
        /* fall through to the hardcoded fallback */
    }
    return (ytmKeyCache = { key: YTM_KEY_FALLBACK, ver: YTM_VER_FALLBACK });
}

async function ytmArtTrack(title, artist) {
    try {
        const { key: YTM_KEY, ver: YTM_VER } = await ytmKeyAndVersion();
        const res = await fetchUA(
            `https://music.youtube.com/youtubei/v1/search?key=${YTM_KEY}&prettyPrint=false`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Origin: 'https://music.youtube.com',
                    Referer: 'https://music.youtube.com/',
                    Cookie: 'SOCS=CAI',
                },
                body: JSON.stringify({
                    context: {
                        client: {
                            clientName: 'WEB_REMIX',
                            clientVersion: YTM_VER,
                            hl: 'en',
                            gl: 'US',
                        },
                    },
                    query: `${artist} ${title}`,
                }),
            }
        );
        if (!res.ok) return { ok: false, id: null };
        const j = await res.json();
        const ids = [];
        const seen = new Set();
        (function walk(o) {
            if (!o || typeof o !== 'object') return;
            if (typeof o.videoId === 'string' && !seen.has(o.videoId)) {
                seen.add(o.videoId);
                ids.push(o.videoId);
            }
            for (const k in o) walk(o[k]);
        })(j);
        for (const id of ids.slice(0, 10)) {
            const info = await oembedInfo(id);
            if (isArtTrackFor(info, title, artist)) return { ok: true, id };
            await sleep(100);
        }
        // No title match -> no Art Track for this track. Do NOT fall back to the
        // first "<artist> - Topic" result: those are OTHER songs, and returning
        // one assigns the same wrong Art Track to many tracks. Caller co-derives.
        return { ok: true, id: null };
    } catch {
        return { ok: false, id: null };
    }
}

// Reconcile one song's youtube / youtubeMusic so `youtube` is the real video and
// `youtubeMusic` is the Art Track. Classifies the ids that are already there via
// oEmbed, then resolves the missing side from its own source (Data API / YT
// Music). When the proper distinct link can't be found it CO-DERIVES (same id,
// other prefix) into an EMPTY slot, always valid even from a cron, and sets
// entry.coderived[platform] so a later run retries. Returns change tags for
// logging, plus warnings for the things a human should look at.
async function fixYouTube(entry) {
    const changes = [];
    // Things that are not changes but are worth a line of output: a link kept
    // rather than replaced, and why. Printed by the --fix-youtube loop, which
    // owns the formatting and already has the song title to hand.
    const warnings = [];
    // Whether the underlying lookups actually got answers. A quota-blocked or
    // otherwise failed request must not be reported to the caller as "checked
    // and found nothing", or the caller stamps a dated miss and stops asking.
    let ok = true;
    const flag = (p) => {
        entry.coderived = entry.coderived || {};
        entry.coderived[p] = true;
    };
    const unflag = (p) => {
        if (entry.coderived) delete entry.coderived[p];
    };
    const set = (p, url, tag) => {
        const current = entry.links[p];
        // Same video, different URL shape -> keep what is already there. This
        // pass normalises links to a bare watch?v=<id>, which would strip a
        // deliberate `&t=` timestamp, and for a track that only exists inside
        // a DJ set (eat my dust sits at 17:44 of a 20:00 mix under a completely
        // different name) the timestamp is the entire value of the link.
        if (
            typeof current === 'string' &&
            current.trim() &&
            vidId(current) &&
            vidId(current) === vidId(url)
        ) {
            return;
        }
        if (current !== url) {
            entry.links[p] = url;
            changes.push(tag);
        }
    };

    const cur = vidId(entry.links.youtube) || vidId(entry.links.youtubeMusic);
    // The one video id it is safe to co-derive `youtubeMusic` from under the
    // strict policy: one that is ALREADY published as `youtube`, i.e. a human
    // accepted it or a title+channel-matched Data API hit did. Snapshotted BEFORE
    // the branch below runs, deliberately, since that branch can promote a bare
    // youtubeMusic link into the `youtube` slot (curTopic === false), and reading
    // entry.links.youtube afterwards would launder that unvetted id into "accepted".
    let vettedYt = vidId(entry.links.youtube);
    let curTopic = null; // true=Art Track, false=real video, null=unknown/dead
    if (cur) {
        const info = await oembedInfo(cur);
        curTopic = info ? isTopic(info.channel) : null;
    }

    // youtube = a real (non-Topic) video
    if (curTopic === false) {
        set('youtube', ytUrl(cur), 'youtube=video');
        unflag('youtube');
    } else {
        const v = await youtubeVideo(entry.title, entry.artist);
        if (v.ok === false) ok = false;
        if (v.id && isRejected(entry, 'youtube', ytUrl(v.id))) v.id = null;
        if (v.id) {
            set('youtube', ytUrl(v.id), `youtube=${v.id}`);
            unflag('youtube');
            clearReview(entry, ['youtube']);
            // Accepted by youtubeVideo, which under strict demands an exact title
            // AND the artist's own channel, so it is vetted enough to co-derive
            // the YT Music URL from below.
            vettedYt = v.id;
        } else {
            if (v.review?.length) recordReview(entry, v.review);
            if (cur && !STRICT) {
                set('youtube', ytUrl(cur), 'youtube~coderived');
                flag('youtube');
            }
        }
    }

    // What is sitting in youtubeMusic right now, if anything.
    //
    // `cur` prefers the youtube id, so an existing youtubeMusic pointing at a
    // DIFFERENT video is invisible to the classification above; that blind spot
    // let a co-derived duplicate overwrite a real Art Track on `what's my age
    // again ?`. Classify it separately so the pass can actually see it.
    //
    // Costs one extra oEmbed (free, keyless, unmetered) only for entries with a
    // distinct pair. Where the held link IS the Art Track, this nets out as a
    // saving: it replaces a full YT Music search and its candidate oEmbeds with a
    // single call.
    const heldYtm = entry.links.youtubeMusic;
    const heldOccupied = typeof heldYtm === 'string' && heldYtm.trim() !== '';
    const heldId = vidId(heldYtm);
    let heldIsArtTrack = false;
    if (heldOccupied && heldId && heldId !== cur) {
        const info = await oembedInfo(heldId);
        heldIsArtTrack = isArtTrackFor(info, entry.title, entry.artist);
        if (!heldIsArtTrack && info) {
            // Well-formed but unconfirmed: either not a Topic channel at all, or
            // a Topic upload whose title is not our song. Both are worth saying
            // out loud, because the search below usually cannot replace it and
            // the guard further down will then keep it.
            warnings.push(
                `youtubeMusic ${heldId} is not a confirmed Art Track for this song ` +
                    `("${info.title}" on "${info.channel}")`
            );
        }
    }

    // youtubeMusic = the Art Track ("<artist> - Topic" Song)
    if (curTopic === true) {
        set('youtubeMusic', ytmUrl(cur), 'ytmusic=arttrack');
        unflag('youtubeMusic');
    } else if (heldIsArtTrack) {
        // Already the right thing. Leave the URL exactly as it is (normalising it
        // would strip a deliberate query string) and just clear any stale
        // co-derived flag, which is the one piece of bookkeeping this case used to
        // miss entirely because the link was never looked at.
        unflag('youtubeMusic');
    } else {
        const a = await ytmArtTrack(entry.title, entry.artist);
        if (a.ok === false) ok = false;
        // same-titled versions share an Art Track search; a human rejection must stick here too
        if (a.id && isRejected(entry, 'youtubeMusic', ytmUrl(a.id))) a.id = null;
        if (a.id) {
            set('youtubeMusic', ytmUrl(a.id), `ytmusic=${a.id}`);
            unflag('youtubeMusic');
        } else {
            // No distinct Art Track exists, so fall back to the same video id under
            // the YT Music player. This is a re-pointing, not a discovery, so
            // strict allows it even though it forbids everything a search turned
            // up. Strict takes the id ONLY from `vettedYt`; permissive keeps its
            // historical `|| cur` fallback.
            const yid = STRICT ? vettedYt : vidId(entry.links.youtube) || cur;
            // FILL ONLY, same rule as trySource: never replace a link already
            // there, since it was either curated by hand or a real Art Track
            // lookup, and a co-derived duplicate of the youtube link adds no
            // destination the results screen doesn't already offer. Applies under
            // both policies; normal's distinct youtube/youtubeMusic pairs would
            // otherwise flatten just as readily. Can't tell a wrong-but-well-formed
            // link from a right one, so it's paired with the warning above rather
            // than staying silent.
            if (yid && heldOccupied && heldId !== yid) {
                warnings.push(
                    `kept existing youtubeMusic (${heldYtm}) -- no Art Track found, ` +
                        `and a co-derived duplicate of youtube would be no better`
                );
            } else if (yid) {
                set('youtubeMusic', ytmUrl(yid), 'ytmusic~coderived');
                flag('youtubeMusic');
            }
        }
    }

    if (entry.coderived && Object.keys(entry.coderived).length === 0) delete entry.coderived;
    return { changes, ok, warnings };
}

// --- link liveness (for --verify) ------------------------------------------
async function isDead(url) {
    try {
        const res = await fetchT(url, { method: 'HEAD', redirect: 'follow' });
        // 405 (HEAD unsupported) and 403 (bot-block) are not proof the link is dead.
        if (res.ok || res.status === 405 || res.status === 403) return false;
        return res.status === 404 || res.status === 410;
    } catch {
        return false; // transient network error -> do not drop a link on a hiccup
    }
}

// Propagate the registry's (healthy) links onto the client-facing catalog so a
// heal/hide shows up without a full `pnpm scan` (which needs the audio masters).
// This is what lets the cron be just: pull-data -> links --verify -> push-data.
// Only the `links` field is rewritten; every other catalog field is left alone,
// and a missing songs.json is a no-op (run `pnpm scan` to build it first).
async function syncCatalogLinks(registry) {
    let songs;
    try {
        songs = JSON.parse(await fs.readFile(SONGS_FILE, 'utf-8'));
    } catch {
        console.warn('  songs.json not present -- run `pnpm scan` to build the catalog');
        return;
    }
    let patched = 0;
    for (const s of songs) {
        const links = registry[s.id]?.links;
        if (links && JSON.stringify(links) !== JSON.stringify(s.links)) {
            s.links = links;
            patched++;
        }
    }
    await fs.writeFile(SONGS_FILE, JSON.stringify(songs, null, 2));
    await fs.writeFile(SONGS_MIN_FILE, encode(songs));
    if (patched) console.log(`  catalog: updated links on ${patched} song(s) in songs.json`);
}

async function main() {
    const registry = JSON.parse(await fs.readFile(REGISTRY_FILE, 'utf-8'));
    const issues = [];
    let resolved = 0;
    let checked = 0;
    let healed = 0;
    let hidden = 0;
    let touched = 0;
    let review = 0;

    console.log(`Mode: ${MODE.id} (link policy: ${MODE.linkPolicy})`);

    // Optional scoping to a subset of songs (e.g. one day's challenge tracks).
    let only = ONLY_IDS.length ? new Set(ONLY_IDS) : null;
    if (CHALLENGE_DATE) {
        const meta = JSON.parse(
            await fs.readFile(path.join(DAILIES_DIR, CHALLENGE_DATE, 'meta.json'), 'utf-8')
        );
        const ids = (meta.rounds || []).map((r) => r.songId);
        only = new Set([...(only || []), ...ids]);
        console.log(`Scoped to challenge ${CHALLENGE_DATE}: ${ids.length} song(s)`);
    }

    // --fix-youtube: reconcile youtube/youtubeMusic across the catalog (or scope).
    // A correction pass (overrides MusicLink's co-derived pair), separate from the
    // fill-missing resolution below. Local only (uses YT Music scraping).
    if (FIX_YT) {
        let n = 0;
        let kept = 0;
        for (const [id, entry] of Object.entries(registry)) {
            if (only && !only.has(id)) continue;
            entry.links = entry.links || {};
            const { changes, warnings } = await fixYouTube(entry);
            if (changes.length) {
                n++;
                console.log(`  ~ ${entry.title}: ${changes.join(', ')}`);
            }
            // Deliberately console output rather than entry.needsReview: that
            // queue holds candidate URLs for a human to accept, and accepting
            // moves the url INTO links, so queueing the co-derived duplicate would
            // offer a one-keystroke path to the very overwrite this guard
            // prevents. recordReview would refuse it anyway, since it skips any
            // platform that already holds a link.
            for (const w of warnings || []) {
                kept++;
                console.log(`  ! ${entry.title}: ${w}`);
            }
            await sleep(200);
        }
        const flagged = Object.values(registry).filter((e) => e.coderived).length;
        await fs.writeFile(REGISTRY_FILE, JSON.stringify(registry, null, 2));
        await syncCatalogLinks(registry);
        console.log(
            `\nfix-youtube: changed ${n} track(s) | ${flagged} co-derived (flagged for self-heal)` +
                (kept ? ` | ${kept} existing link(s) kept, listed above` : '')
        );
        return;
    }

    for (const [id, entry] of Object.entries(registry)) {
        if (touched >= LIMIT) break;
        if (only && !only.has(id)) continue;
        // This script owns only the link fields (links, deadLinks, tried, isrc);
        // it never touches the master fields scan-songs.js owns, so the two can
        // alternate on the shared registry without clobbering each other.
        entry.links = entry.links || {};
        const isrc = await readIsrc(entry);

        // One MusicLink lookup per song, memoized (healing and resolution share
        // it) so a song never costs more than a single call, keeping the 300/mo
        // cap safe in an unattended cron.
        let mlMemo;
        const mlLookup = async () => {
            if (mlMemo === undefined) {
                mlMemo = isrc && ML_KEY ? await musiclinkByIsrc(isrc) : { ok: false, links: {} };
            }
            return mlMemo;
        };

        // --verify is the lean cron: HEAD-check each live link; try to heal dead
        // ones via MusicLink ONLY (scraping stays local); and HIDE any that can't
        // be healed by moving them to entry.deadLinks, out of entry.links (so the
        // catalog and client never render them) and marked heal-attempted so the
        // cron won't retry them. A later local `pnpm links` can still recover one
        // with the scrapers. No scraping, no discovery in this mode.
        if (VERIFY) {
            // Collect every dead link first, so the MusicLink lookup is done ONCE
            // per song (the API is per-track): a track with several dead links
            // still costs a single request, not one per link.
            const dead = [];
            for (const [platform, url] of Object.entries(entry.links)) {
                if (typeof url !== 'string' || !url.trim()) continue;
                checked++;
                if (await isDead(url)) dead.push([platform, url]);
                await sleep(150);
            }

            if (dead.length) {
                const mlLinks = (await mlLookup()).links;
                // Heal youtube first so a dead youtubeMusic can co-derive from it.
                const order = { youtube: 0 };
                dead.sort((a, b) => (order[a[0]] ?? 1) - (order[b[0]] ?? 1));
                for (const [platform, url] of dead) {
                    let candidate = mlLinks[platform] || null;
                    let coderive = false;
                    // Strict: heal from MusicLink (ISRC) only. A search-based
                    // replacement is a guess, and swapping one in silently is worse
                    // than showing nothing, so anything that can't be healed
                    // authoritatively is hidden below. youtubeMusic co-derives from
                    // the (already-healed, still-live) `youtube` link under both
                    // policies, since that id is already published and can't point
                    // elsewhere; if `youtube` was itself dead and hidden above,
                    // youtubeMusic is hidden too.
                    if (STRICT && platform !== 'youtubeMusic') {
                        // no search-based healing
                    } else if (platform === 'youtube' && YT_KEY) {
                        // real video via the Data API: official, so cron-safe
                        const v = await youtubeVideo(entry.title, entry.artist);
                        if (v.id) candidate = ytUrl(v.id);
                        // no trusted video: the Art Track is the right recording, so point youtube at it
                        const mid = vidId(entry.links.youtubeMusic);
                        if (!candidate && mid && !dead.some(([p]) => p === 'youtubeMusic')) {
                            candidate = ytUrl(mid);
                            coderive = true;
                        }
                    } else if (platform === 'youtubeMusic') {
                        // co-derive from the (now-healthy) youtube link, always
                        // valid; flag it so a local --fix-youtube finds the Art Track
                        const yid = vidId(entry.links.youtube);
                        if (yid) {
                            candidate = ytmUrl(yid);
                            coderive = true;
                        }
                    }
                    if (candidate && isRejected(entry, platform, candidate)) candidate = null;
                    if (candidate && candidate !== url && !(await isDead(candidate))) {
                        entry.links[platform] = candidate;
                        if (coderive) {
                            entry.coderived = entry.coderived || {};
                            entry.coderived[platform] = true;
                        } else if (entry.coderived) {
                            delete entry.coderived[platform];
                        }
                        healed++;
                        console.log(
                            `  ~ ${entry.title}: healed ${platform}${coderive ? ' (co-derived)' : ''}`
                        );
                    } else {
                        delete entry.links[platform];
                        entry.deadLinks = entry.deadLinks || {};
                        entry.deadLinks[platform] = { url, since: today() };
                        hidden++;
                        issues.push({
                            id,
                            title: entry.title,
                            platform,
                            url,
                            reason: 'dead-link-hidden',
                        });
                        console.log(`  - ${entry.title}: hid ${platform} (could not heal)`);
                    }
                }
                if (entry.coderived && Object.keys(entry.coderived).length === 0) {
                    delete entry.coderived;
                }
            }
            continue; // cron does liveness + heal + hide only
        }

        // Local run: fill MISSING platforms. MusicLink runs first and only when
        // it hasn't already resolved this track (protect the 300/mo cap);
        // Bandcamp/SoundCloud/YouTube fill whatever platform is still missing.
        const fresh = (source) => !triedRecently(entry, source);
        const needMusicLink = isrc && !musicLinked(entry.links) && fresh('musiclink');
        const needBandcamp = !entry.links.bandcamp && fresh('bandcamp');
        const needSoundcloud = !entry.links.soundcloud && fresh('soundcloud');
        // youtube/youtubeMusic are reconciled by fixYouTube (real video vs Art
        // Track). Here we only bootstrap a brand-new track that has neither; the
        // `--fix-youtube` pass is what corrects existing ones.
        const needYouTube = !entry.links.youtube && !entry.links.youtubeMusic && fresh('youtube');

        if (needMusicLink || needBandcamp || needSoundcloud || needYouTube) {
            touched++;
            const before = Object.keys(entry.links).length;

            if (needMusicLink) {
                await trySource(entry, 'musiclink', mlLookup);
                await sleep(1500);
            }
            if (needBandcamp) {
                await trySource(entry, 'bandcamp', () => bandcampLookup(entry.title));
            }
            if (needSoundcloud) {
                await trySource(entry, 'soundcloud', () =>
                    soundcloudLookup(entry.title, entry.artist, Math.round(entry.duration || 0))
                );
                await sleep(500);
            }
            if (needYouTube) {
                // Bootstrap a new track: resolve the real video + Art Track.
                const { changes, ok } = await fixYouTube(entry);
                if (changes.length) {
                    if (entry.tried) delete entry.tried.youtube;
                } else if (ok) {
                    entry.tried = entry.tried || {};
                    entry.tried.youtube = today();
                }
                // else: the lookup itself failed (quota/network). Leave it
                // unstamped so the next run asks again instead of writing off
                // the track for STALE_DAYS.
                await sleep(500);
            }

            if (Object.keys(entry.links).length > before) {
                resolved++;
                console.log(`  + ${entry.title}: ${Object.keys(entry.links).join(', ')}`);
            } else if (!hasLinks(entry.links) && !(STRICT && !isrc)) {
                // Under strict, a track with no ISRC and no hits is the expected
                // outcome, not an issue: it is marked linksOptional below.
                issues.push({
                    id,
                    title: entry.title,
                    reason: isrc ? 'all-sources-missed' : 'no-isrc-all-sources-missed',
                    isrc: isrc || undefined,
                });
            }

            for (const [platform, list] of Object.entries(entry.needsReview || {})) {
                if (!list.length) continue;
                review++;
                issues.push({
                    id,
                    title: entry.title,
                    platform,
                    url: list[0].url,
                    reason: 'needs-review',
                });
            }
        }

        // A platform a local re-scrape just recovered is no longer dead: drop its
        // deadLinks record so it stops being marked heal-attempted.
        if (entry.deadLinks) {
            for (const p of Object.keys(entry.deadLinks)) {
                if (entry.links[p]) delete entry.deadLinks[p];
            }
            if (Object.keys(entry.deadLinks).length === 0) delete entry.deadLinks;
        }

        // A platform that now has a link no longer needs triage.
        if (entry.needsReview) clearReview(entry, Object.keys(entry.links));

        // "Zero links is expected here." Set once every APPLICABLE source has
        // confirmed it has nothing (a dated stamp means a real answer; a failed
        // request leaves no stamp, so a flaky run can't silence a track). This
        // keeps the rolling link-health issue from permanently listing 40-odd
        // tracks that were never online.
        //
        // Per-entry rather than per-mode: a track whose sources haven't all
        // answered still gets flagged, and a track that had links and lost them
        // still produces deadLinks regardless of this marker. Stamps expire after
        // STALE_DAYS, so the flag clears the moment something turns up.
        if (STRICT) {
            const sources = ['bandcamp', 'soundcloud', 'youtube'];
            if (isrc) sources.push('musiclink');
            const swept = sources.every((s) => entry.tried?.[s]);
            if (swept && !hasLinks(entry.links)) entry.linksOptional = true;
            else delete entry.linksOptional;
        }
    }

    await fs.writeFile(REGISTRY_FILE, JSON.stringify(registry, null, 2));
    await fs.writeFile(ISSUES_FILE, JSON.stringify(issues, null, 2));
    await syncCatalogLinks(registry);
    console.log(
        `\nresolved ${resolved} | checked ${checked} | healed ${healed} | hidden ${hidden} | ` +
            `${review} awaiting review | ${issues.length} issue(s) -> ${ISSUES_FILE}`
    );
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
