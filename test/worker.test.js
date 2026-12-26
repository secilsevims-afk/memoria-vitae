import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import worker from "../worker.js";

const SITE = "https://memoria-vitae.secilsevims.workers.dev";
const PLAYLIST_ID = "7tubjBvcVG4lWB0y6vXYnD";
const INVITE_URL =
  `https://open.spotify.com/playlist/${PLAYLIST_ID}?si=test-share&pt=test-invite`;
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

function createBucket() {
  const objects = new Map();
  return {
    objects,
    async get(key) {
      if (!objects.has(key)) return null;
      const value = objects.get(key);
      return { json: async () => JSON.parse(value) };
    },
    async put(key, value) {
      objects.set(key, value);
    },
    async delete(key) {
      objects.delete(key);
    },
    async head(key) {
      return objects.has(key) ? {} : null;
    },
    async list({ prefix }) {
      return {
        objects: [...objects.keys()]
          .filter(key => key.startsWith(prefix))
          .map(key => ({ key, uploaded: new Date(0) }))
      };
    }
  };
}

function createEnv(bucket = createBucket()) {
  return {
    ARCHIVE_BUCKET: bucket,
    SPOTIFY_CLIENT_ID: "test-client-id",
    SPOTIFY_CLIENT_SECRET: "test-client-secret",
    SPOTIFY_OAUTH_STATE_SECRET: "state-secret-with-at-least-thirty-two-bytes",
    SPOTIFY_TOKEN_ENCRYPTION_KEY: "encryption-secret-with-at-least-thirty-two-bytes",
    TELEGRAM_BOT_TOKEN: "test-telegram-token",
    TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
    ALLOWED_TELEGRAM_USER_ID: "77"
  };
}

function installFetch(handler) {
  globalThis.fetch = async (input, init = {}) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    return handler(url, init);
  };
}

function getStateCookie(response) {
  return response.headers.get("Set-Cookie").split(";")[0];
}

function stateFromCookie(cookie) {
  return cookie.slice(cookie.indexOf("=") + 1);
}

async function beginSpotifyAuthorization(env) {
  const response = await worker.fetch(
    new Request(`${SITE}/api/spotify/connect`),
    env
  );
  const authorizationUrl = new URL(response.headers.get("Location"));
  return { response, authorizationUrl, cookie: getStateCookie(response) };
}

function spotifyApiMock({
  accountId = "playlist-owner",
  collaborative = true,
  playlistUsers = []
} = {}) {
  return (url, init = {}) => {
    if (url.hostname === "accounts.spotify.com") {
      const parameters = new URLSearchParams(init.body);
      if (parameters.get("grant_type") === "authorization_code") {
        return Response.json({
          access_token: "access-token",
          refresh_token: "refresh-token",
          expires_in: 3600,
          scope: "playlist-read-private"
        });
      }
      assert.equal(parameters.get("grant_type"), "refresh_token");
      return Response.json({ access_token: "refreshed-token", expires_in: 3600 });
    }
    if (url.hostname === "api.spotify.com" && url.pathname === "/v1/me") {
      return Response.json({ id: accountId });
    }
    if (
      url.hostname === "api.spotify.com" &&
      url.pathname === `/v1/playlists/${PLAYLIST_ID}`
    ) {
      return Response.json({
        owner: { id: "playlist-owner" },
        collaborative
      });
    }
    if (
      url.hostname === "api.spotify.com" &&
      url.pathname === `/v1/playlists/${PLAYLIST_ID}/items`
    ) {
      if (url.searchParams.get("fields") === "items(added_by(id))") {
        return Response.json({ items: [] });
      }
      assert.equal(url.searchParams.get("fields"), "items(added_by(id)),next");
      const offset = Number(url.searchParams.get("offset") || 0);
      const pageUsers = offset === 0 ? playlistUsers.slice(0, 2) : playlistUsers.slice(2);
      const nextPage = new URL(url.href);
      nextPage.searchParams.set("offset", "100");
      const next = offset === 0 && playlistUsers.length > 2
        ? nextPage.href
        : null;
      return Response.json({
        items: pageUsers.map(id => ({ added_by: { id } })),
        next
      });
    }
    if (
      url.hostname === "api.spotify.com" &&
      url.pathname.startsWith("/v1/users/")
    ) {
      const id = decodeURIComponent(url.pathname.split("/").pop());
      return Response.json({
        id,
        display_name: `Display ${id}`,
        images: [{ url: `https://i.scdn.co/image/${id}` }]
      });
    }
    throw new Error(`Unexpected mock request: ${url.href}`);
  };
}

test("health endpoint remains available without Spotify configuration", async () => {
  const response = await worker.fetch(new Request(`${SITE}/health`), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "ok",
    archive: "memoriavitae"
  });
});

test("contributor data is unavailable before owner authorization", async () => {
  const env = createEnv();
  console.error = () => {};
  env.ARCHIVE_BUCKET.objects.set(
    "settings/spotify-contributors.json",
    JSON.stringify({
      contributors: [{ id: "private-id", displayName: "Private name" }],
      pendingContributorIds: [],
      lastSyncedAt: Date.now()
    })
  );
  const response = await worker.fetch(
    new Request(`${SITE}/api/spotify/contributors`),
    env
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "spotify_not_connected" });
});

test("Spotify callback rejects a valid signed state without its browser cookie", async () => {
  const env = createEnv();
  const { authorizationUrl, response: startResponse } =
    await beginSpotifyAuthorization(env);
  const setCookie = startResponse.headers.get("Set-Cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  let externalRequests = 0;
  installFetch(() => {
    externalRequests++;
    throw new Error("The callback must reject before making an upstream request.");
  });

  const response = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${authorizationUrl.searchParams.get("state")}`
    ),
    env
  );
  assert.equal(response.status, 400);
  assert.equal(externalRequests, 0);
  assert.match(response.headers.get("Set-Cookie"), /Max-Age=0/);

  const state = authorizationUrl.searchParams.get("state");
  const tamperedState = `${state}x`;
  const tampered = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${tamperedState}`,
      { headers: { Cookie: `spotify_oauth_state=${tamperedState}` } }
    ),
    env
  );
  assert.equal(tampered.status, 400);
  assert.equal(externalRequests, 0);
});

test("Spotify consent denial clears the OAuth state without exchanging a token", async () => {
  const env = createEnv();
  const { authorizationUrl, cookie } = await beginSpotifyAuthorization(env);
  let externalRequests = 0;
  installFetch(() => {
    externalRequests++;
    throw new Error("A denied consent must not call Spotify.");
  });
  const state = authorizationUrl.searchParams.get("state");
  const response = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?error=access_denied&state=${state}`,
      { headers: { Cookie: cookie } }
    ),
    env
  );
  assert.equal(response.status, 400);
  assert.match(await response.text(), /authorization was declined/);
  assert.match(response.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal(externalRequests, 0);
});

test("Spotify authorization accepts only the playlist owner and stores the token encrypted", async () => {
  const env = createEnv();
  const { authorizationUrl, cookie } = await beginSpotifyAuthorization(env);
  assert.equal(authorizationUrl.searchParams.get("scope"), "playlist-read-private");
  assert.equal(
    authorizationUrl.searchParams.get("redirect_uri"),
    `${SITE}/api/spotify/callback`
  );

  installFetch(spotifyApiMock({
    playlistUsers: ["user-a", "user-a", "user-b"]
  }));
  const state = authorizationUrl.searchParams.get("state");
  const response = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${state}`,
      { headers: { Cookie: cookie } }
    ),
    env
  );
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Contributor profiles are ready/);
  assert.match(response.headers.get("Set-Cookie"), /Max-Age=0/);

  const tokenEnvelope = env.ARCHIVE_BUCKET.objects.get("settings/spotify-owner-token.json");
  assert.equal(JSON.parse(tokenEnvelope).version, 2);
  assert.equal(tokenEnvelope.includes("refresh-token"), false);

  const responseData = await worker.fetch(
    new Request(`${SITE}/api/spotify/contributors`),
    env
  );
  assert.equal(responseData.status, 200);
  const body = await responseData.json();
  assert.deepEqual(
    body.contributors.map(person => person.displayName),
    ["Display user-a", "Display user-b"]
  );
  assert.deepEqual(
    Object.keys(body.contributors[0]).sort(),
    ["displayName", "imageUrl"]
  );
});

test("Spotify owner mismatch does not persist authorization", async () => {
  const env = createEnv();
  const { authorizationUrl, cookie } = await beginSpotifyAuthorization(env);
  console.error = () => {};
  installFetch(spotifyApiMock({
    accountId: "different-account",
    playlistUsers: []
  }));

  const state = authorizationUrl.searchParams.get("state");
  const response = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${state}`,
      { headers: { Cookie: cookie } }
    ),
    env
  );
  assert.equal(response.status, 403);
  assert.match(await response.text(), /account that owns this playlist/);
  assert.equal(
    env.ARCHIVE_BUCKET.objects.has("settings/spotify-owner-token.json"),
    false
  );
});

test("Spotify authorization rejects a playlist that is not collaborative", async () => {
  const env = createEnv();
  const { authorizationUrl, cookie } = await beginSpotifyAuthorization(env);
  console.error = () => {};
  installFetch(spotifyApiMock({
    collaborative: false,
    playlistUsers: []
  }));

  const state = authorizationUrl.searchParams.get("state");
  const response = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${state}`,
      { headers: { Cookie: cookie } }
    ),
    env
  );
  assert.equal(response.status, 409);
  assert.match(await response.text(), /not collaborative/);
  assert.equal(
    env.ARCHIVE_BUCKET.objects.has("settings/spotify-owner-token.json"),
    false
  );
});

test("Spotify authorization does not store a token when playlist read access is denied", async () => {
  const env = createEnv();
  const { authorizationUrl, cookie } = await beginSpotifyAuthorization(env);
  const apiMock = spotifyApiMock({ playlistUsers: [] });
  console.error = () => {};
  installFetch((url, init) => {
    if (
      url.hostname === "api.spotify.com" &&
      url.pathname === `/v1/playlists/${PLAYLIST_ID}/items`
    ) {
      return Response.json({ error: "insufficient_scope" }, { status: 403 });
    }
    return apiMock(url, init);
  });

  const state = authorizationUrl.searchParams.get("state");
  const response = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${state}`,
      { headers: { Cookie: cookie } }
    ),
    env
  );
  assert.equal(response.status, 403);
  assert.equal(
    env.ARCHIVE_BUCKET.objects.has("settings/spotify-owner-token.json"),
    false
  );
});

test("scheduled sync refreshes tokens and archives new contributors without exposing IDs", async () => {
  const env = createEnv();
  const { authorizationUrl, cookie } = await beginSpotifyAuthorization(env);
  let playlistUsers = ["user-a", "user-b"];
  let refreshCalls = 0;
  installFetch((url, init = {}) => {
    if (url.hostname === "accounts.spotify.com") {
      const parameters = new URLSearchParams(init.body);
      if (parameters.get("grant_type") === "refresh_token") {
        refreshCalls++;
        return Response.json({ access_token: "refreshed-token", expires_in: 3600 });
      }
      return Response.json({
        access_token: "access-token",
        refresh_token: "refresh-token",
        expires_in: 3600,
        scope: "playlist-read-private"
      });
    }
    if (url.pathname === "/v1/me") return Response.json({ id: "playlist-owner" });
    if (url.pathname === `/v1/playlists/${PLAYLIST_ID}`) {
      return Response.json({ owner: { id: "playlist-owner" }, collaborative: true });
    }
    if (url.pathname === `/v1/playlists/${PLAYLIST_ID}/items`) {
      const offset = Number(url.searchParams.get("offset") || 0);
      return Response.json({
        items: (offset === 0 ? playlistUsers.slice(0, 2) : playlistUsers.slice(2))
          .map(id => ({ added_by: { id } })),
        next: null
      });
    }
    if (url.pathname.startsWith("/v1/users/")) {
      const id = decodeURIComponent(url.pathname.split("/").pop());
      return Response.json({
        display_name: `Display ${id}`,
        images: [{ url: `https://i.scdn.co/image/${id}` }]
      });
    }
    throw new Error(`Unexpected mock request: ${url.href}`);
  });

  const state = authorizationUrl.searchParams.get("state");
  const callback = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${state}`,
      { headers: { Cookie: cookie } }
    ),
    env
  );
  assert.equal(callback.status, 200);

  playlistUsers = ["user-a", "user-c"];
  const originalNow = Date.now;
  Date.now = () => originalNow() + 2 * 60 * 60 * 1000;
  try {
    const pending = [];
    await worker.scheduled({}, env, {
      waitUntil(promise) {
        pending.push(promise);
      }
    });
    await Promise.all(pending);
  } finally {
    Date.now = originalNow;
  }

  assert.equal(refreshCalls, 1);
  const response = await worker.fetch(
    new Request(`${SITE}/api/spotify/contributors`),
    env
  );
  const body = await response.json();
  assert.deepEqual(
    body.contributors.map(person => person.displayName),
    ["Display user-a", "Display user-b", "Display user-c"]
  );
  assert.deepEqual(
    Object.keys(body.contributors[0]).sort(),
    ["displayName", "imageUrl"]
  );
});

test("temporary Spotify token refresh failures preserve the encrypted token", async () => {
  const env = createEnv();
  const { authorizationUrl, cookie } = await beginSpotifyAuthorization(env);
  const apiMock = spotifyApiMock({ playlistUsers: [] });
  let refreshCalls = 0;
  installFetch((url, init) => {
    if (url.hostname === "accounts.spotify.com") {
      const parameters = new URLSearchParams(init.body);
      if (parameters.get("grant_type") === "refresh_token") {
        refreshCalls++;
        return Response.json({ error: "temporarily_unavailable" }, { status: 500 });
      }
    }
    return apiMock(url, init);
  });

  const state = authorizationUrl.searchParams.get("state");
  const callback = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${state}`,
      { headers: { Cookie: cookie } }
    ),
    env
  );
  assert.equal(callback.status, 200);
  const tokenKey = "settings/spotify-owner-token.json";
  const originalNow = Date.now;
  Date.now = () => originalNow() + 2 * 60 * 60 * 1000;
  try {
    const pending = [];
    await worker.scheduled({}, env, {
      waitUntil(promise) {
        pending.push(promise);
      }
    });
    await Promise.all(pending);
  } finally {
    Date.now = originalNow;
  }
  assert.equal(refreshCalls, 1);
  assert.equal(env.ARCHIVE_BUCKET.objects.has(tokenKey), true);
});

test("scheduled contributor sync preserves cached profiles after Spotify rate limits", async () => {
  const env = createEnv();
  const { authorizationUrl, cookie } = await beginSpotifyAuthorization(env);
  const apiMock = spotifyApiMock({ playlistUsers: ["user-a"] });
  installFetch(apiMock);
  const state = authorizationUrl.searchParams.get("state");
  const callback = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${state}`,
      { headers: { Cookie: cookie } }
    ),
    env
  );
  assert.equal(callback.status, 200);
  const originalArchive = env.ARCHIVE_BUCKET.objects.get(
    "settings/spotify-contributors.json"
  );
  const tokenKey = "settings/spotify-owner-token.json";
  console.error = () => {};
  installFetch((url, init) => {
    if (
      url.hostname === "api.spotify.com" &&
      url.pathname === `/v1/playlists/${PLAYLIST_ID}/items`
    ) {
      return Response.json({ error: "rate_limited" }, { status: 429 });
    }
    return apiMock(url, init);
  });
  const originalNow = Date.now;
  Date.now = () => originalNow() + 16 * 60 * 1000;
  try {
    const pending = [];
    await worker.scheduled({}, env, {
      waitUntil(promise) {
        pending.push(promise);
      }
    });
    await Promise.all(pending);
  } finally {
    Date.now = originalNow;
  }
  assert.equal(env.ARCHIVE_BUCKET.objects.has(tokenKey), true);
  assert.equal(
    env.ARCHIVE_BUCKET.objects.get("settings/spotify-contributors.json"),
    originalArchive
  );
});

test("large contributor batches continue over scheduled syncs", async () => {
  const env = createEnv();
  const playlistUsers = Array.from({ length: 101 }, (_, index) => `user-${index}`);
  const { authorizationUrl, cookie } = await beginSpotifyAuthorization(env);
  let profileLookups = 0;
  const apiMock = spotifyApiMock({ playlistUsers });
  installFetch((url, init) => {
    if (url.pathname.startsWith("/v1/users/")) profileLookups++;
    return apiMock(url, init);
  });

  const state = authorizationUrl.searchParams.get("state");
  const callback = await worker.fetch(
    new Request(
      `${SITE}/api/spotify/callback?code=authorization-code&state=${state}`,
      { headers: { Cookie: cookie } }
    ),
    env
  );
  assert.equal(callback.status, 200);
  assert.equal(profileLookups, 100);
  let archive = JSON.parse(
    env.ARCHIVE_BUCKET.objects.get("settings/spotify-contributors.json")
  );
  assert.equal(archive.contributors.length, 100);
  assert.deepEqual(archive.pendingContributorIds, ["user-100"]);

  const originalNow = Date.now;
  Date.now = () => originalNow() + 16 * 60 * 1000;
  try {
    const pending = [];
    await worker.scheduled({}, env, {
      waitUntil(promise) {
        pending.push(promise);
      }
    });
    await Promise.all(pending);
  } finally {
    Date.now = originalNow;
  }

  assert.equal(profileLookups, 101);
  archive = JSON.parse(
    env.ARCHIVE_BUCKET.objects.get("settings/spotify-contributors.json")
  );
  assert.equal(archive.contributors.length, 101);
  assert.deepEqual(archive.pendingContributorIds, []);
});

test("only the allowlisted Telegram user can manage Spotify invite and privacy data", async () => {
  const env = createEnv();
  const updates = [];
  installFetch((url, init = {}) => {
    assert.equal(url.hostname, "api.telegram.org");
    updates.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  });
  async function sendTelegram(text, userId = 77) {
    return worker.fetch(
      new Request(`${SITE}/telegram-webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET
        },
        body: JSON.stringify({
          message: {
            from: { id: userId },
            chat: { id: userId },
            text,
            date: 100
          }
        })
      }),
      env
    );
  }

  const response = await sendTelegram(`/spotifyinvite ${INVITE_URL}`);
  assert.equal(response.status, 200);
  assert.equal(updates.length, 1);

  const inviteResponse = await worker.fetch(
    new Request(`${SITE}/api/spotify/invite`),
    env
  );
  assert.deepEqual(await inviteResponse.json(), { url: INVITE_URL });

  await sendTelegram(
    `/spotifyinvite https://open.spotify.com.evil/playlist/${PLAYLIST_ID}?pt=bad`
  );
  const unchanged = await worker.fetch(
    new Request(`${SITE}/api/spotify/invite`),
    env
  );
  assert.deepEqual(await unchanged.json(), { url: INVITE_URL });

  for (const key of [
    "settings/spotify-owner-token.json",
    "settings/spotify-contributors.json"
  ]) {
    env.ARCHIVE_BUCKET.objects.set(key, "private-data");
  }
  await sendTelegram("/spotifyforget", 88);
  assert.equal(
    env.ARCHIVE_BUCKET.objects.has("settings/spotify-owner-token.json"),
    true
  );
  await sendTelegram("/spotifyforget");
  assert.equal(
    env.ARCHIVE_BUCKET.objects.has("settings/spotify-owner-token.json"),
    false
  );
  assert.equal(
    env.ARCHIVE_BUCKET.objects.has("settings/spotify-contributors.json"),
    false
  );
  assert.equal(
    env.ARCHIVE_BUCKET.objects.has("settings/spotify-playlist-invite.json"),
    false
  );
});
