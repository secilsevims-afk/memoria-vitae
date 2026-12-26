const SITE_ORIGIN = "https://memoria-vitae.secilsevims.workers.dev";
const ALTERNATE_SITE_ORIGIN = "https://polished-snow-e745.secilsevims.workers.dev";
const SPOTIFY_PLAYLIST_ID = "7tubjBvcVG4lWB0y6vXYnD";
const SPOTIFY_TOKEN_OBJECT = "settings/spotify-owner-token.json";
const SPOTIFY_CONTRIBUTORS_OBJECT = "settings/spotify-contributors.json";
const SPOTIFY_INVITE_OBJECT = "settings/spotify-playlist-invite.json";
const SPOTIFY_STATE_COOKIE = "spotify_oauth_state";
const SPOTIFY_SYNC_INTERVAL_MS = 15 * 60 * 1000;
const SPOTIFY_PROFILE_LOOKUP_LIMIT = 100;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function responseHeaders(request) {
  const origin = request.headers.get("Origin");
  const allowed = !origin || origin === SITE_ORIGIN || origin === ALTERNATE_SITE_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allowed && origin ? origin : SITE_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}
function json(data, request, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...responseHeaders(request),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}
async function telegramMessage(env, chatId, text) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text })
  });
}
function isSpotifyPlaylistInvite(candidate) {
  if (typeof candidate !== "string") return null;
  try {
    const parsed = new URL(candidate);
    const inviteTokens = parsed.searchParams.getAll("pt");
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "open.spotify.com" ||
      parsed.port ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      parsed.pathname !== `/playlist/${SPOTIFY_PLAYLIST_ID}` ||
      inviteTokens.length !== 1 ||
      !inviteTokens[0]?.trim()
    ) {
      return null;
    }
    return parsed.href;
  } catch (_) {
    return null;
  }
}

function extractSpotifyPlaylistInvite(text) {
  if (typeof text !== "string") return null;
  const match = text.match(/https?:\/\/[^\s<>]+/i);
  if (!match) return null;
  return isSpotifyPlaylistInvite(match[0].replace(/[),.!?\]}]+$/, ""));
}

function spotifyFailure(code, status = 502) {
  const error = new Error(code);
  error.code = code;
  error.status = status;
  return error;
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function signSpotifyState(secret, payload) {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", key, textEncoder.encode(payload))
  );
}

async function createSpotifyState(secret) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const nonce = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const payload = `${issuedAt}.${nonce}`;
  const signature = await signSpotifyState(secret, payload);
  return `${payload}.${base64UrlEncode(signature)}`;
}

async function verifySpotifyState(secret, state) {
  const parts = state.split(".");
  if (parts.length !== 3) return false;
  const issuedAt = Number(parts[0]);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(issuedAt) || Math.abs(now - issuedAt) > 600) {
    return false;
  }
  try {
    const expected = await signSpotifyState(secret, `${parts[0]}.${parts[1]}`);
    const supplied = base64UrlDecode(parts[2]);
    if (expected.length !== supplied.length) return false;
    let difference = 0;
    for (let index = 0; index < expected.length; index++) {
      difference |= expected[index] ^ supplied[index];
    }
    return difference === 0;
  } catch (_) {
    return false;
  }
}

function readCookie(request, name) {
  const cookies = request.headers.get("Cookie") || "";
  for (const part of cookies.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}

function spotifyStateCookie(state) {
  return `${SPOTIFY_STATE_COOKIE}=${state}; Path=/api/spotify/callback; Max-Age=600; HttpOnly; Secure; SameSite=Lax`;
}

function clearSpotifyStateCookie() {
  return `${SPOTIFY_STATE_COOKIE}=; Path=/api/spotify/callback; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

async function spotifyTokenEncryptionKey(secret) {
  if (typeof secret !== "string" || textEncoder.encode(secret).byteLength < 32) {
    throw spotifyFailure("spotify_encryption_key_invalid", 503);
  }
  const material = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    "HKDF",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: textEncoder.encode("memoria-vitae"),
      info: textEncoder.encode("spotify-token-storage-v1")
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function readSpotifyToken(env) {
  const stored = await env.ARCHIVE_BUCKET.get(SPOTIFY_TOKEN_OBJECT);
  if (!stored) return null;
  try {
    const envelope = await stored.json();
    if (envelope.version !== 2 || !envelope.iv || !envelope.ciphertext) {
      throw new Error("Invalid token envelope");
    }
    const key = await spotifyTokenEncryptionKey(env.SPOTIFY_TOKEN_ENCRYPTION_KEY);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlDecode(envelope.iv) },
      key,
      base64UrlDecode(envelope.ciphertext)
    );
    const token = JSON.parse(textDecoder.decode(plaintext));
    if (
      typeof token.accessToken !== "string" ||
      typeof token.refreshToken !== "string" ||
      !Number.isFinite(token.expiresAt)
    ) {
      throw new Error("Invalid token data");
    }
    return token;
  } catch (_) {
    throw spotifyFailure("spotify_token_store_unreadable", 500);
  }
}

async function storeSpotifyToken(env, token) {
  const key = await spotifyTokenEncryptionKey(env.SPOTIFY_TOKEN_ENCRYPTION_KEY);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    textEncoder.encode(JSON.stringify(token))
  );
  await env.ARCHIVE_BUCKET.put(
    SPOTIFY_TOKEN_OBJECT,
    JSON.stringify({
      version: 2,
      iv: base64UrlEncode(iv),
      ciphertext: base64UrlEncode(new Uint8Array(ciphertext))
    }),
    { httpMetadata: { contentType: "application/json; charset=utf-8" } }
  );
}

function spotifyIsConfigured(env) {
  return Boolean(
    env.SPOTIFY_CLIENT_ID &&
    env.SPOTIFY_CLIENT_SECRET &&
    typeof env.SPOTIFY_OAUTH_STATE_SECRET === "string" &&
    textEncoder.encode(env.SPOTIFY_OAUTH_STATE_SECRET).byteLength >= 32 &&
    typeof env.SPOTIFY_TOKEN_ENCRYPTION_KEY === "string" &&
    textEncoder.encode(env.SPOTIFY_TOKEN_ENCRYPTION_KEY).byteLength >= 32 &&
    env.ARCHIVE_BUCKET
  );
}

function spotifyBasicAuth(env) {
  return `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}`;
}

async function requestSpotifyToken(env, parameters) {
  const response = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: spotifyBasicAuth(env),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: parameters.toString()
  });
  let data;
  try {
    data = await response.json();
  } catch (_) {
    throw spotifyFailure("spotify_token_response_invalid");
  }
  if (!response.ok) {
    if (response.status === 429) {
      throw spotifyFailure("spotify_rate_limited", 503);
    }
    if (data?.error === "invalid_grant") {
      throw spotifyFailure("spotify_reauthorization_required", 503);
    }
    throw spotifyFailure(
      "spotify_token_exchange_failed",
      response.status >= 500 ? 502 : 400
    );
  }
  if (
    typeof data.access_token !== "string" ||
    !Number.isFinite(Number(data.expires_in)) ||
    Number(data.expires_in) <= 0
  ) {
    throw spotifyFailure("spotify_token_response_invalid");
  }
  return data;
}

async function getSpotifyAccessToken(env) {
  const token = await readSpotifyToken(env);
  if (!token) throw spotifyFailure("spotify_not_connected", 503);
  if (token.expiresAt > Date.now() + 60_000) return token.accessToken;

  const refreshed = await requestSpotifyToken(
    env,
    new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: token.refreshToken
    })
  ).catch(async error => {
    if (error.code === "spotify_reauthorization_required") {
      await env.ARCHIVE_BUCKET.delete(SPOTIFY_TOKEN_OBJECT);
      throw spotifyFailure("spotify_reauthorization_required", 503);
    }
    throw error;
  });
  const updated = {
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token || token.refreshToken,
    expiresAt: Date.now() + Number(refreshed.expires_in) * 1000
  };
  await storeSpotifyToken(env, updated);
  return updated.accessToken;
}

async function spotifyApiJson(url, accessToken) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!response.ok) {
    throw spotifyFailure(
      response.status === 401
        ? "spotify_reauthorization_required"
        : response.status === 429
          ? "spotify_rate_limited"
          : response.status === 403
            ? "spotify_playlist_access_denied"
            : "spotify_api_request_failed",
      response.status === 401 || response.status === 429
        ? 503
        : response.status === 403
          ? 403
          : 502
    );
  }
  try {
    return await response.json();
  } catch (_) {
    throw spotifyFailure("spotify_response_invalid");
  }
}

async function fetchSpotifyContributorIds(accessToken) {
  const path = `/v1/playlists/${SPOTIFY_PLAYLIST_ID}/items`;
  const firstPage = new URL(path, "https://api.spotify.com");
  firstPage.search = new URLSearchParams({
    fields: "items(added_by(id)),next",
    limit: "100",
    offset: "0"
  }).toString();
  let pageUrl = firstPage;
  let pageCount = 0;
  const seenPages = new Set();
  const contributors = new Set();

  while (pageUrl) {
    if (pageCount >= 100 || seenPages.has(pageUrl.href)) {
      throw spotifyFailure("spotify_playlist_pagination_limit");
    }
    if (
      pageUrl.origin !== "https://api.spotify.com" ||
      pageUrl.pathname !== path
    ) {
      throw spotifyFailure("spotify_pagination_url_invalid", 502);
    }
    seenPages.add(pageUrl.href);
    pageCount++;
    const page = await spotifyApiJson(pageUrl, accessToken);
    if (!Array.isArray(page.items)) {
      throw spotifyFailure("spotify_playlist_response_invalid");
    }
    for (const item of page.items) {
      const id = item?.added_by?.id;
      if (typeof id === "string" && id) contributors.add(id);
    }
    if (page.next) {
      try {
        pageUrl = new URL(page.next);
      } catch (_) {
        throw spotifyFailure("spotify_pagination_url_invalid", 502);
      }
    } else {
      pageUrl = null;
    }
  }
  return [...contributors];
}

async function fetchSpotifyContributorProfile(userId, accessToken) {
  const response = await fetch(
    `https://api.spotify.com/v1/users/${encodeURIComponent(userId)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (response.status === 403 || response.status === 404) {
    return { id: userId, displayName: "Spotify user", imageUrl: null };
  }
  if (!response.ok) {
    throw spotifyFailure(
      response.status === 429 ? "spotify_rate_limited" : "spotify_profile_request_failed",
      response.status === 429 ? 503 : 502
    );
  }
  let profile;
  try {
    profile = await response.json();
  } catch (_) {
    throw spotifyFailure("spotify_profile_response_invalid");
  }
  const image = Array.isArray(profile.images)
    ? profile.images.find(item => typeof item?.url === "string")
    : null;
  return {
    id: userId,
    displayName:
      typeof profile.display_name === "string" && profile.display_name.trim()
        ? profile.display_name.trim()
        : "Spotify user",
    imageUrl: image?.url || null
  };
}

async function mapWithConcurrency(items, concurrency, callback) {
  const results = new Array(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        results[index] = await callback(items[index]);
      }
    })
  );
  return results;
}

async function readSpotifyContributorArchive(env) {
  const stored = await env.ARCHIVE_BUCKET.get(SPOTIFY_CONTRIBUTORS_OBJECT);
  if (!stored) {
    return { contributors: [], pendingContributorIds: [], lastSyncedAt: 0 };
  }
  let archive;
  try {
    archive = await stored.json();
  } catch (_) {
    throw spotifyFailure("spotify_contributor_store_unreadable", 500);
  }
  if (
    !Array.isArray(archive.contributors) ||
    !Number.isFinite(archive.lastSyncedAt) ||
    archive.contributors.some(
      person =>
        typeof person?.id !== "string" ||
        typeof person?.displayName !== "string" ||
        (person?.imageUrl != null && typeof person.imageUrl !== "string")
    ) ||
    (archive.pendingContributorIds !== undefined &&
      (!Array.isArray(archive.pendingContributorIds) ||
        archive.pendingContributorIds.some(id => typeof id !== "string")))
  ) {
    throw spotifyFailure("spotify_contributor_store_invalid", 500);
  }
  return {
    contributors: archive.contributors.map(person => ({
      id: person.id,
      displayName: person.displayName,
      imageUrl: person.imageUrl || null
    })),
    pendingContributorIds: archive.pendingContributorIds || [],
    lastSyncedAt: archive.lastSyncedAt
  };
}

async function syncSpotifyContributors(env, force = false) {
  if (!spotifyIsConfigured(env)) {
    throw spotifyFailure("spotify_not_configured", 503);
  }
  const archive = await readSpotifyContributorArchive(env);
  if (
    !force &&
    archive.lastSyncedAt &&
    Date.now() - archive.lastSyncedAt < SPOTIFY_SYNC_INTERVAL_MS
  ) {
    return archive;
  }

  const accessToken = await getSpotifyAccessToken(env);
  const userIds = await fetchSpotifyContributorIds(accessToken);
  const existingIds = new Set(archive.contributors.map(person => person.id));
  const pendingIds = new Set(
    archive.pendingContributorIds.filter(id => !existingIds.has(id))
  );
  for (const id of userIds) {
    if (!existingIds.has(id)) pendingIds.add(id);
  }
  const profileIds = [...pendingIds].slice(0, SPOTIFY_PROFILE_LOOKUP_LIMIT);
  const nextPendingIds = [...pendingIds].slice(SPOTIFY_PROFILE_LOOKUP_LIMIT);
  const newProfiles = await mapWithConcurrency(
    profileIds,
    4,
    userId => fetchSpotifyContributorProfile(userId, accessToken)
  );
  const contributorsById = new Map(
    archive.contributors.map(person => [person.id, person])
  );
  for (const person of newProfiles) contributorsById.set(person.id, person);

  const updated = {
    contributors: [...contributorsById.values()].sort((a, b) =>
      a.displayName.localeCompare(b.displayName)
    ),
    pendingContributorIds: nextPendingIds,
    lastSyncedAt: Date.now()
  };
  await env.ARCHIVE_BUCKET.put(
    SPOTIFY_CONTRIBUTORS_OBJECT,
    JSON.stringify(updated),
    { httpMetadata: { contentType: "application/json; charset=utf-8" } }
  );
  return updated;
}

function spotifyCallbackMessage(message, status = 200, clearState = false) {
  const headers = new Headers({
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff"
  });
  if (clearState) headers.set("Set-Cookie", clearSpotifyStateCookie());
  return new Response(message, {
    status,
    headers
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: responseHeaders(request)
      });
    }
    if (path === "/health") {
      return json({ status: "ok", archive: "memoriavitae" }, request);
    }
    // Image archive
    if (path === "/api/images" && request.method === "GET") {
      const result = await env.ARCHIVE_BUCKET.list({
        prefix: "images/",
        limit: 100
      });
      const images = result.objects.reverse().map(obj => ({
        key: obj.key,
        url: `${url.origin}/media/${encodeURIComponent(obj.key)}`,
        uploaded: obj.uploaded
      }));
      return json({ images }, request);
    }
    // Currently Obsessed messages
    if (path === "/api/mumblings" && request.method === "GET") {
      const result = await env.ARCHIVE_BUCKET.list({
        prefix: "mumblings/",
        limit: 100
      });
      const messages = [];
      for (const obj of result.objects) {
        const stored = await env.ARCHIVE_BUCKET.get(obj.key);
        if (!stored) continue;
        try {
          messages.push(await stored.json());
        } catch (_) {}
      }
      messages.sort((a, b) =>
        Number(b.timestamp || 0) - Number(a.timestamp || 0)
      );
      return json({ messages: messages.slice(0, 60) }, request);
    }
    if (path === "/api/spotify/invite" && request.method === "GET") {
      const stored = await env.ARCHIVE_BUCKET.get(SPOTIFY_INVITE_OBJECT);
      if (!stored) return json({ url: null }, request);
      let invite;
      try {
        invite = await stored.json();
      } catch (_) {
        return json({ error: "spotify_invite_store_unreadable" }, request, 500);
      }
      const url = isSpotifyPlaylistInvite(invite?.url);
      if (!url) {
        return json({ error: "spotify_invite_store_invalid" }, request, 500);
      }
      return json({ url }, request);
    }
    // Spotify owner authorization and contributor profiles
    if (path === "/api/spotify/connect" && request.method === "GET") {
      if (url.origin !== SITE_ORIGIN) {
        return Response.redirect(
          new URL("/api/spotify/connect", SITE_ORIGIN).href,
          302
        );
      }
      if (!spotifyIsConfigured(env)) {
        return spotifyCallbackMessage("Spotify integration is not configured.", 503);
      }
      const redirectUri = new URL("/api/spotify/callback", SITE_ORIGIN).href;
      const state = await createSpotifyState(env.SPOTIFY_OAUTH_STATE_SECRET);
      const authorizeUrl = new URL("https://accounts.spotify.com/authorize");
      authorizeUrl.search = new URLSearchParams({
        client_id: env.SPOTIFY_CLIENT_ID,
        response_type: "code",
        redirect_uri: redirectUri,
        scope: "playlist-read-private",
        state
      }).toString();
      return new Response(null, {
        status: 302,
        headers: {
          Location: authorizeUrl.href,
          "Set-Cookie": spotifyStateCookie(state),
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer"
        }
      });
    }
    if (path === "/api/spotify/callback" && request.method === "GET") {
      if (url.origin !== SITE_ORIGIN) {
        return spotifyCallbackMessage(
          "Spotify authorization must complete on the configured site.",
          400,
          true
        );
      }
      if (!spotifyIsConfigured(env)) {
        return spotifyCallbackMessage(
          "Spotify integration is not configured.",
          503,
          true
        );
      }
      const state = url.searchParams.get("state") || "";
      if (
        !state ||
        readCookie(request, SPOTIFY_STATE_COOKIE) !== state ||
        !await verifySpotifyState(env.SPOTIFY_OAUTH_STATE_SECRET, state)
      ) {
        return spotifyCallbackMessage(
          "Spotify authorization could not be verified.",
          400,
          true
        );
      }
      if (url.searchParams.has("error")) {
        return spotifyCallbackMessage(
          "Spotify authorization was declined.",
          400,
          true
        );
      }
      const code = url.searchParams.get("code");
      if (!code) {
        return spotifyCallbackMessage(
          "Spotify did not return an authorization code.",
          400,
          true
        );
      }
      const redirectUri = new URL("/api/spotify/callback", SITE_ORIGIN).href;
      try {
        const tokenResponse = await requestSpotifyToken(
          env,
          new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri
          })
        );
        if (typeof tokenResponse.refresh_token !== "string") {
          throw spotifyFailure("spotify_refresh_token_missing");
        }
        const account = await spotifyApiJson(
          new URL("/v1/me", "https://api.spotify.com"),
          tokenResponse.access_token
        );
        const playlist = await spotifyApiJson(
          new URL(
            `/v1/playlists/${SPOTIFY_PLAYLIST_ID}?fields=owner(id),collaborative`,
            "https://api.spotify.com"
          ),
          tokenResponse.access_token
        );
        if (!account.id || playlist.owner?.id !== account.id) {
          throw spotifyFailure("spotify_owner_mismatch", 403);
        }
        if (playlist.collaborative !== true) {
          throw spotifyFailure("spotify_playlist_not_collaborative", 409);
        }
        const playlistItemsUrl = new URL(
          `/v1/playlists/${SPOTIFY_PLAYLIST_ID}/items`,
          "https://api.spotify.com"
        );
        playlistItemsUrl.search = new URLSearchParams({
          fields: "items(added_by(id))",
          limit: "1"
        }).toString();
        await spotifyApiJson(playlistItemsUrl, tokenResponse.access_token);
        await storeSpotifyToken(env, {
          accessToken: tokenResponse.access_token,
          refreshToken: tokenResponse.refresh_token,
          expiresAt: Date.now() + Number(tokenResponse.expires_in) * 1000
        });
        try {
          await syncSpotifyContributors(env, true);
        } catch (error) {
          console.error(JSON.stringify({
            event: "spotify_initial_contributor_sync_failed",
            code: error.code || "spotify_sync_failed"
          }));
          return spotifyCallbackMessage(
            "Spotify is connected. The contributor list will retry its first sync automatically.",
            200,
            true
          );
        }
        return spotifyCallbackMessage(
          "Spotify is connected. Contributor profiles are ready to view in the Listening Room.",
          200,
          true
        );
      } catch (error) {
        console.error(JSON.stringify({
          event: "spotify_authorization_callback_failed",
          code: error.code || "spotify_authorization_failed"
        }));
        return spotifyCallbackMessage(
          error.code === "spotify_owner_mismatch"
            ? "Connect with the Spotify account that owns this playlist."
            : error.code === "spotify_playlist_not_collaborative"
              ? "The configured Spotify playlist is not collaborative."
              : "Spotify could not connect to this playlist. Check that the authorized account can access it.",
          error.status || 502,
          true
        );
      }
    }
    if (path === "/api/spotify/contributors" && request.method === "GET") {
      try {
        if (!await env.ARCHIVE_BUCKET.head(SPOTIFY_TOKEN_OBJECT)) {
          throw spotifyFailure("spotify_not_connected", 503);
        }
        const archive = await readSpotifyContributorArchive(env);
        return json({
          contributors: archive.contributors.map(person => ({
            displayName: person.displayName,
            imageUrl: person.imageUrl
          }))
        }, request);
      } catch (error) {
        const code = error.code || "spotify_sync_failed";
        console.error(JSON.stringify({
          event: "spotify_contributors_request_failed",
          code
        }));
        return json(
          { error: code },
          request,
          error.status || 502
        );
      }
    }
    // Anonymous 3 AM messages
    if (path === "/api/3am" && request.method === "POST") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== SITE_ORIGIN && origin !== ALTERNATE_SITE_ORIGIN) {
        return json({ ok: false }, request, 403);
      }
      const contentType = request.headers.get("Content-Type") || "";
      if (!contentType.includes("application/json")) {
        return json({ ok: false }, request, 415);
      }
      let body;
      try {
        body = await request.json();
      } catch (_) {
        return json({ ok: false }, request, 400);
      }
      if (typeof body.website === "string" && body.website.trim()) {
        return json({ ok: true }, request);
      }
      const message = typeof body.message === "string"
        ? body.message.trim()
        : "";
      if (!message || message.length > 1200) {
        return json({ ok: false, error: "invalid_message" }, request, 400);
      }
      const destination = env.ALLOWED_TELEGRAM_USER_ID;
      if (!env.TELEGRAM_BOT_TOKEN || !destination) {
        return json({ ok: false, error: "not_configured" }, request, 503);
      }
      const sent = await telegramMessage(
        env,
        destination,
        `✦ 3 AM / anonymous visitor\n\n${message}`
      );
      if (!sent.ok) {
        return json({ ok: false, error: "delivery_failed" }, request, 502);
      }
      return json({ ok: true }, request);
    }
    // Serve archived images
    if (path.startsWith("/media/") && request.method === "GET") {
      const key = decodeURIComponent(path.slice("/media/".length));
      if (!key.startsWith("images/")) {
        return new Response("Not found", { status: 404 });
      }
      const object = await env.ARCHIVE_BUCKET.get(key);
      if (!object) {
        return new Response("Image not found", { status: 404 });
      }
      const headers = new Headers(responseHeaders(request));
      object.writeHttpMetadata(headers);
      headers.set("Cache-Control", "public, max-age=3600");
      headers.set("Content-Disposition", "inline");
      return new Response(object.body, { headers });
    }
    // Telegram webhook
    if (path === "/telegram-webhook" && request.method === "POST") {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!secret || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const update = await request.json();
      const message = update.message;
      if (!message || String(message.from?.id) !== String(env.ALLOWED_TELEGRAM_USER_ID)) {
        return new Response("Ignored");
      }
      const chatId = message.chat.id;
      if (message.text === "/list") {
        const result = await env.ARCHIVE_BUCKET.list({
          prefix: "images/",
          limit: 100
        });
        await telegramMessage(
          env,
          chatId,
          `Arşivde ${result.objects.length} görsel var.\n${url.origin}/api/images`
        );
        return new Response("OK");
      }
      if (message.text === "/spotifyforget") {
        await Promise.all([
          env.ARCHIVE_BUCKET.delete(SPOTIFY_TOKEN_OBJECT),
          env.ARCHIVE_BUCKET.delete(SPOTIFY_CONTRIBUTORS_OBJECT),
          env.ARCHIVE_BUCKET.delete(SPOTIFY_INVITE_OBJECT)
        ]);
        await telegramMessage(
          env,
          chatId,
          "Spotify tokens, contributor profiles, and the site invite link were removed. Reconnecting will import contributors who are still on the playlist."
        );
        return new Response("OK");
      }
      const inviteCommand = typeof message.text === "string"
        ? message.text.match(/^\/spotifyinvite(?:@\w+)?(?:\s+(.+))?$/i)
        : null;
      if (inviteCommand) {
        const inviteUrl = extractSpotifyPlaylistInvite(inviteCommand[1] || "");
        if (!inviteUrl) {
          await telegramMessage(
            env,
            chatId,
            `Use /spotifyinvite with the current open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID} collaborator link.`
          );
          return new Response("OK");
        }
        await env.ARCHIVE_BUCKET.put(
          SPOTIFY_INVITE_OBJECT,
          JSON.stringify({
            url: inviteUrl,
            updatedAt: new Date().toISOString()
          }),
          {
            httpMetadata: {
              contentType: "application/json; charset=utf-8"
            }
          }
        );
        await telegramMessage(
          env,
          chatId,
          "Spotify playlist invite updated. This link allows collaborators to edit the playlist."
        );
        return new Response("OK");
      }
      // Save Telegram photos
      if (message.photo?.length) {
        const photo = message.photo[message.photo.length - 1];
        const fileResponse = await fetch(
          `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${photo.file_id}`
        );
        const fileData = await fileResponse.json();
        if (!fileData.ok) {
          await telegramMessage(env, chatId, "Fotoğraf alınamadı.");
          return new Response("OK");
        }
        const downloadResponse = await fetch(
          `https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${fileData.result.file_path}`
        );
        if (!downloadResponse.ok) {
          await telegramMessage(env, chatId, "Fotoğraf indirilemedi.");
          return new Response("OK");
        }
        const bytes = await downloadResponse.arrayBuffer();
        const extension = fileData.result.file_path.split(".").pop() || "jpg";
        const key = `images/${Date.now()}-${crypto.randomUUID()}.${extension}`;
        await env.ARCHIVE_BUCKET.put(key, bytes, {
          httpMetadata: {
            contentType: downloadResponse.headers.get("Content-Type") || "image/jpeg"
          },
          customMetadata: {
            caption: message.caption || "",
            telegramUserId: String(message.from.id)
          }
        });
        await telegramMessage(env, chatId, "Görsel arşive eklendi. ✦");
        if (message.caption?.trim()) {
          await saveMumbling(env, message.caption.trim(), message.date);
        }
        return new Response("OK");
      }
      // Save regular text messages
      if (message.text && !message.text.startsWith("/")) {
        await saveMumbling(env, message.text.trim(), message.date);
        await telegramMessage(env, chatId, "Currently Obsessed'e eklendi. ✦");
      }
      return new Response("OK");
    }
    return new Response("Not found", { status: 404 });
  },
  async scheduled(controller, env, ctx) {
    if (!spotifyIsConfigured(env)) return;
    const token = await env.ARCHIVE_BUCKET.head(SPOTIFY_TOKEN_OBJECT);
    if (!token) return;
    ctx.waitUntil(
      syncSpotifyContributors(env).catch(error => {
        console.error(JSON.stringify({
          event: "spotify_contributors_scheduled_sync_failed",
          code: error.code || "spotify_sync_failed"
        }));
      })
    );
  }
};

async function saveMumbling(env, text, date) {
  if (!text) return;
  const timestamp = Number(date) || Math.floor(Date.now() / 1000);
  const key = `mumblings/${timestamp}-${crypto.randomUUID()}.json`;
  await env.ARCHIVE_BUCKET.put(
    key,
    JSON.stringify({
      text: text.slice(0, 4000),
      timestamp,
      date: new Date(timestamp * 1000).toISOString()
    }),
    {
      httpMetadata: {
        contentType: "application/json; charset=utf-8"
      }
    }
  );
}
