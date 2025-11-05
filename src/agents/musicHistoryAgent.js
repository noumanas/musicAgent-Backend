import axios from "axios";
import * as cheerio from "cheerio";
// Load environment variables in local development
import dotenv from "dotenv";
dotenv.config();

const IO_API_KEY = process.env.IO_INTELLIGENCE_API_KEY;
const IO_BASE_URL = "https://api.intelligence.io.solutions/api/v1/chat/completions";
const LASTFM_API_KEY = process.env.LASTFM_API_KEY;

let spotifyTokenCache = { accessToken: null, expiresAt: 0 };

async function getSpotifyAccessToken() {
  const nowMs = Date.now();
  if (spotifyTokenCache.accessToken && nowMs < spotifyTokenCache.expiresAt) {
    return spotifyTokenCache.accessToken;
  }

  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("Missing SPOTIFY_CLIENT_ID or SPOTIFY_CLIENT_SECRET env vars");
  }

  const tokenResp = await axios.post(
    "https://accounts.spotify.com/api/token",
    new URLSearchParams({ grant_type: "client_credentials" }).toString(),
    {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      auth: { username: clientId, password: clientSecret },
    }
  );

  const { access_token, expires_in } = tokenResp.data;
  spotifyTokenCache.accessToken = access_token;
  // Subtract 30s as a buffer
  spotifyTokenCache.expiresAt = Date.now() + (expires_in - 30) * 1000;
  return access_token;
}

async function fetchMusicData(term, type = "artist") {
  const token = await getSpotifyAccessToken();
  const searchType = type === "track" ? "track" : "artist";

  const searchResp = await axios.get("https://api.spotify.com/v1/search", {
    params: { q: term, type: searchType, limit: 1, market: "US" },
    headers: { Authorization: `Bearer ${token}` },
  });

  if (searchType === "artist") {
    const item = searchResp.data?.artists?.items?.[0];
    if (!item) return { error: "Artist not found" };
    // Fetch top tracks for the artist to provide a track list
    const topResp = await axios.get(
      `https://api.spotify.com/v1/artists/${item.id}/top-tracks`,
      { params: { market: "US" }, headers: { Authorization: `Bearer ${token}` } }
    );
    // Enrich with Last.fm playcount when API key is present
    const rawTop = (topResp.data?.tracks || []).map(t => ({
      id: t.id,
      name: t.name,
      album: t.album?.name,
      release_year: t.album?.release_date ? Number((t.album.release_date || "").slice(0, 4)) : null,
      popularity: t.popularity,
      external_urls: t.external_urls,
      preview_url: t.preview_url,
      artist_name: t.artists?.[0]?.name || item.name,
    }));

    // Try to load Kworb streams by Spotify artist ID (Kworb uses IDs, not names)
    let kworbMap = new Map();
    let kworbAllTracks = [];
    try {
      kworbAllTracks = await scrapeKworbSpotifyByArtistId(item.id);
      kworbAllTracks.forEach(k => kworbMap.set((k.name || '').toLowerCase(), k.streams));
    } catch {}

    // Try to load YouTube data by artist name
    let youtubeMap = new Map();
    let youtubeAllTracks = [];
    try {
      youtubeAllTracks = await scrapeKworbYouTubeByArtistName(item.name);
      youtubeAllTracks.forEach(y => youtubeMap.set((y.name || '').toLowerCase(), { views: y.views, views_daily: y.views_daily }));
    } catch {}

    const topTracks = await Promise.all(
      rawTop.map(async (t) => {
        const playcount = await getLastFmPlaycountSafe(t.artist_name, t.name);
        const key = (t.name || '').toLowerCase();
        const kworbStreams = kworbMap.get(key) ?? null;
        const kworbDaily = kworbAllTracks.find(k => (k.name || '').toLowerCase() === key)?.daily ?? null;
        const youtubeData = youtubeMap.get(key) ?? null;
        const resolvedStreams = playcount ?? kworbStreams;
        const estimateM = resolvedStreams == null ? estimateStreamsMillions(t.popularity) : null;
        return {
          id: t.id,
          name: t.name,
          album: t.album,
          release_year: t.release_year,
          popularity: t.popularity,
          external_urls: t.external_urls,
          preview_url: t.preview_url,
          streams: resolvedStreams,
          streams_millions: typeof resolvedStreams === "number" ? +(resolvedStreams / 1e6).toFixed(2) : null,
          streams_daily: kworbDaily,
          streams_estimate_millions: estimateM,
          youtube_views: youtubeData?.views ?? null,
          youtube_views_millions: typeof youtubeData?.views === "number" ? +(youtubeData.views / 1e6).toFixed(2) : null,
          youtube_views_daily: youtubeData?.views_daily ?? null,
        };
      })
    );
    return {
      id: item.id,
      name: item.name,
      genres: item.genres,
      followers: item.followers?.total,
      popularity: item.popularity,
      images: item.images,
      external_urls: item.external_urls,
      top_tracks: topTracks,
      kworb_all_tracks: kworbAllTracks,
      youtube_all_tracks: youtubeAllTracks,
    };
  }

  const item = searchResp.data?.tracks?.items?.[0];
  if (!item) return { error: "Track not found" };
  const primaryArtist = item.artists?.[0]?.name || null;
  const releaseYear = item.album?.release_date ? Number((item.album.release_date || "").slice(0, 4)) : null;
  const playcount = await getLastFmPlaycountSafe(primaryArtist || "", item.name);
  // Attach kworb daily if artist page exists
  let streamsDaily = null;
  try {
    const artistForTrack = item.artists?.[0]?.id;
    if (artistForTrack) {
      const all = await scrapeKworbSpotifyByArtistId(artistForTrack);
      const match = all.find(k => (k.name || '').toLowerCase() === (item.name || '').toLowerCase());
      streamsDaily = match?.daily ?? null;
    }
  } catch {}
  // Attach YouTube views if artist page exists
  let youtubeViews = null;
  let youtubeViewsDaily = null;
  try {
    if (primaryArtist) {
      const youtubeAll = await scrapeKworbYouTubeByArtistName(primaryArtist);
      const youtubeMatch = youtubeAll.find(y => (y.name || '').toLowerCase() === (item.name || '').toLowerCase());
      if (youtubeMatch) {
        youtubeViews = youtubeMatch.views ?? null;
        youtubeViewsDaily = youtubeMatch.views_daily ?? null;
      }
    }
  } catch {}
  const estimateM = playcount == null ? estimateStreamsMillions(item.popularity) : null;
  return {
    // Provide fields matching your requested shape where possible
    release_year: releaseYear,
    peak_chart_position: null, // Not available from these APIs
    weeks_on_chart: null,      // Not available from these APIs
    streams: playcount,
    streams_millions: typeof playcount === "number" ? +(playcount / 1e6).toFixed(2) : null,
    streams_daily: streamsDaily,
    streams_estimate_millions: estimateM,
    youtube_views: youtubeViews,
    youtube_views_millions: typeof youtubeViews === "number" ? +(youtubeViews / 1e6).toFixed(2) : null,
    youtube_views_daily: youtubeViewsDaily,
    album: item.album?.name || null,
    artist: primaryArtist,
    // Also include useful Spotify extras
    id: item.id,
    name: item.name,
    popularity: item.popularity,
    external_urls: item.external_urls,
    preview_url: item.preview_url,
  };
}

export async function musicHistoryAgent(input) {
  const prompt = `
You are a music-history assistant.
User input: ${input}
You should identify whether the input is an artist or track.
Then fetch historical data (release year, chart history, notable facts) using your tool.
Respond with JSON ONLY: { "type": "artist"|"track", "name": "...", "data": { ... } }
`;

  const ioResponse = await axios.post(
    IO_BASE_URL,
    {
      model: "meta-llama/Llama-3.3-70B-Instruct",
      messages: [
        { role: "system", content: "You are a music-history assistant." },
        { role: "user", content: prompt },
      ],
      temperature: 0.3,
    },
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${IO_API_KEY}`,
      },
    }
  );

  const classification = ioResponse.data.choices?.[0]?.message?.content?.trim?.() || "";

  // Try strict JSON parse first, then attempt to extract the first JSON object if present
  const tryParse = (text) => {
    try { return JSON.parse(text); } catch { return null; }
  };
  const extractFirstJson = (text) => {
    if (!text) return null;
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) return null;
    const candidate = text.slice(start, end + 1);
    return tryParse(candidate);
  };

  let parsed = tryParse(classification) || extractFirstJson(classification);

  // Fallback: classify using Spotify directly if model output isn't valid JSON
  if (!parsed || !parsed.type || !parsed.name) {
    const fallback = await classifyWithSpotify(input);
    const data = await fetchMusicData(fallback.nameForFetch, fallback.type);
    return {
      type: fallback.type,
      name: fallback.displayName,
      data,
    };
  }

  const musicData = await fetchMusicData(parsed.name, parsed.type);

  return {
    type: parsed.type,
    name: parsed.name,
    data: musicData,
  };
}

async function classifyWithSpotify(term) {
  const token = await getSpotifyAccessToken();
  // Search both artist and track
  const [artistResp, trackResp] = await Promise.all([
    axios.get("https://api.spotify.com/v1/search", {
      params: { q: term, type: "artist", limit: 1, market: "US" },
      headers: { Authorization: `Bearer ${token}` },
    }),
    axios.get("https://api.spotify.com/v1/search", {
      params: { q: term, type: "track", limit: 1, market: "US" },
      headers: { Authorization: `Bearer ${token}` },
    }),
  ]);

  const artist = artistResp.data?.artists?.items?.[0] || null;
  const track = trackResp.data?.tracks?.items?.[0] || null;

  // Heuristics
  const lower = term.toLowerCase();
  const looksLikeTrack = lower.includes('(') || lower.includes(' - ');

  if (track && (!artist || looksLikeTrack)) {
    const primaryArtist = track.artists?.[0]?.name || '';
    return {
      type: 'track',
      nameForFetch: term, // we fetch with original term
      displayName: `${track.name}${primaryArtist ? ` (${primaryArtist})` : ''}`,
    };
  }

  if (artist) {
    return {
      type: 'artist',
      nameForFetch: artist.name,
      displayName: artist.name,
    };
  }

  // Default to track if both missing
  return { type: 'track', nameForFetch: term, displayName: term };
}

async function getLastFmPlaycountSafe(artist, track) {
  try {
    
    if (!LASTFM_API_KEY) return null;
    if (!artist || !track) return null;
    const url = "https://ws.audioscrobbler.com/2.0/";
    const resp = await axios.get(url, {
      params: {
        method: "track.getInfo",
        api_key: LASTFM_API_KEY,
        artist,
        track,
        format: "json",
      },
    });
    const pc = resp.data?.track?.playcount;
    const num = typeof pc === "string" ? Number(pc) : pc;
    return Number.isFinite(num) ? num : null;
  } catch {
    return null;
  }
}
async function scrapeKworbSpotifyByArtistId(spotifyArtistId) {
  try {
    if (!spotifyArtistId) return [];
    const url = `https://kworb.net/spotify/artist/${spotifyArtistId}_songs.html`;
    const { data } = await axios.get(url, { validateStatus: () => true });
    if (!data || /404 Not Found/i.test(String(data))) return [];
    const $ = cheerio.load(data);
    const rows = [];
    $("table tr").each((i, el) => {
      const tds = $(el).find("td");
      if (tds.length < 3) return;
      const name = $(tds[0]).find('a').text().trim() || $(tds[0]).text().trim() || $(tds[1]).text().trim();
      // Kworb has two tables; normalize columns by detecting header text
      const header = $(el).closest('table').find('thead th').map((_, th) => $(th).text().trim()).get().join('|');
      let streamsText = $(tds[1]).text().trim();
      let dailyText = $(tds[2]).text().trim();
      if (/Song Title\|Streams\|Daily/i.test(header)) {
        // Expected order already
      } else {
        // Fallback: some variants put name at index 1
        streamsText = $(tds[2]).text().trim();
        dailyText = $(tds[3]).text().trim();
      }
      const streams = Number((streamsText || '').replace(/,/g, ''));
      const daily = Number((dailyText || '').replace(/,/g, ''));
      if (name && Number.isFinite(streams)) rows.push({ name, streams, daily: Number.isFinite(daily) ? daily : null });
    });
    return rows;
  } catch {
    return [];
  }
}

async function scrapeKworbYouTubeByArtistName(artistName) {
  try {
    if (!artistName) return [];
    // Convert artist name to URL-friendly format (lowercase, spaces removed)
    // e.g., "Taylor Swift" -> "taylorswift"
    const urlSlug = artistName.toLowerCase().trim().replace(/\s+/g, '');
    const url = `https://kworb.net/youtube/artist/${urlSlug}.html`;
    const { data } = await axios.get(url, { validateStatus: () => true });
    if (!data || /404 Not Found/i.test(String(data))) return [];
    const $ = cheerio.load(data);
    const rows = [];
    
    // Find the main table with video data
    $("table tr").each((i, el) => {
      const tds = $(el).find("td");
      if (tds.length < 3) return;
      
      // Extract video title (remove feature markers like *)
      let name = $(tds[0]).find('a').text().trim() || $(tds[0]).text().trim();
      // Remove leading asterisk and whitespace if present (features are marked with *)
      name = name.replace(/^\*\s*/, '').trim();
      if (!name) return;
      
      // Extract views (second column)
      const viewsText = $(tds[1]).text().trim();
      const views = Number((viewsText || '').replace(/,/g, ''));
      
      // Extract daily views (third column - "Yesterday")
      const dailyText = $(tds[2]).text().trim();
      const daily = Number((dailyText || '').replace(/,/g, ''));
      
      if (name && Number.isFinite(views)) {
        rows.push({ 
          name, 
          views: views, 
          views_daily: Number.isFinite(daily) ? daily : null 
        });
      }
    });
    return rows;
  } catch {
    return [];
  }
}

function estimateStreamsMillions(popularity) {
  if (typeof popularity !== "number" || popularity < 0) return null;
  // Simple heuristic: cube scaling, max ~1500M at popularity 100
  const ratio = Math.min(1, Math.max(0, popularity / 100));
  const estimate = Math.pow(ratio, 3) * 1500; // millions
  return +estimate.toFixed(2);
}


