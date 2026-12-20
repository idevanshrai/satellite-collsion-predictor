// Photo and short description for a satellite, from Wikipedia's REST API.
//
// Names are matched against an explicit list of CelesTrak naming patterns.
// No free-text search: "ODIN" would find the Norse god. Objects without a
// match get no image rather than a wrong one. Constellation matches are
// labelled as representative, since the photo is not of that exact object.

const RULES = [
    // [pattern, Wikipedia title (string or function of the match), kind]
    [/^ISS \(/, 'International Space Station', 'exact'],
    [/^CSS \(/, 'Tiangong space station', 'exact'],
    [/^HST$/, 'Hubble Space Telescope', 'exact'],
    [/^NOAA (\d+)/, (m) => `NOAA-${m[1]}`, 'exact'],
    [/^GOES (\d+)/, (m) => `GOES-${m[1]}`, 'exact'],
    [/^LANDSAT (\d+)/, (m) => `Landsat ${m[1]}`, 'exact'],
    [/^TERRA$/, 'Terra (satellite)', 'exact'],
    [/^AQUA$/, 'Aqua (satellite)', 'exact'],
    [/^AURA$/, 'Aura (satellite)', 'exact'],
    [/^SWIFT$/, 'Neil Gehrels Swift Observatory', 'exact'],
    [/^SENTINEL-(\d)/, (m) => `Sentinel-${m[1]}`, 'mission'],
    [/^SWARM [A-C]$/, 'Swarm (spacecraft)', 'mission'],
    [/^STARLINK/, 'Starlink', 'constellation'],
    [/^ONEWEB/, 'OneWeb', 'constellation'],
    [/^IRIDIUM/, 'Iridium satellite constellation', 'constellation'],
    [/^KUIPER/, 'Project Kuiper', 'constellation'],
    [/^(QIANFAN|THOUSAND SAILS)/, 'Qianfan', 'constellation'],
    [/^GPS /, 'Global Positioning System', 'constellation'],
    [/GLONASS/, 'GLONASS', 'constellation'],
    [/^(GALILEO|GSAT0\d)/, 'Galileo (satellite navigation)', 'constellation'],
    [/^BEIDOU/, 'BeiDou', 'constellation'],
    [/^(FLOCK|DOVE)/, 'Planet Labs', 'constellation'],
    [/^LEMUR/, 'Spire Global', 'constellation'],
    [/^ORBCOMM/, 'Orbcomm', 'constellation'],
    [/^GLOBALSTAR/, 'Globalstar', 'constellation'],
    [/^METEOSAT/, 'Meteosat', 'constellation'],
];

const cache = new Map();

export function wikipediaTitle(name) {
    for (const [pattern, title, kind] of RULES) {
        const m = name.match(pattern);
        if (m) return { title: typeof title === 'function' ? title(m) : title, kind };
    }
    return null;
}

// Resolves to { title, kind, image, description, extract, url } or null.
export async function fetchMedia(name) {
    const match = wikipediaTitle(name);
    if (!match) return null;
    if (cache.has(match.title)) return cache.get(match.title);
    const promise = (async () => {
        const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(match.title.replace(/ /g, '_'))}`;
        const res = await fetch(url, { headers: { Accept: 'application/json' } });
        if (!res.ok) return null;
        const page = await res.json();
        if (page.type === 'disambiguation') return null;
        return {
            ...match,
            title: page.title || match.title,
            image: page.thumbnail?.source || null,
            description: page.description || '',
            extract: firstSentences(page.extract || '', 2),
            url: page.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(match.title)}`,
        };
    })().catch(() => null);
    cache.set(match.title, promise);
    return promise;
}

function firstSentences(text, n) {
    const parts = text.match(/[^.!?]+[.!?]+(\s|$)/g);
    return parts ? parts.slice(0, n).join('').trim() : text;
}

export function captionFor(media) {
    if (media.kind === 'constellation') return `Representative image: ${media.title} constellation`;
    if (media.kind === 'mission') return `Representative image: ${media.title} mission`;
    return media.title;
}
