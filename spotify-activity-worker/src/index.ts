const ACTIVITY_KEY = "spotify:activity";
const REFRESH_TOKEN_KEY = "spotify:refresh-token";
const STATE_TTL_MS = 10 * 60 * 1000;
const PLAYLIST_ITEMS_ENDPOINT = "https://api.spotify.com/v1/playlists";
const TOKEN_ENDPOINT = "https://accounts.spotify.com/api/token";
const AUTHORIZE_ENDPOINT = "https://accounts.spotify.com/authorize";
const JSON_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type",
	"Cache-Control": "no-store",
};

type JsonValue = null | boolean | number | string | Array<JsonValue> | JsonObject;

type JsonObject = { [key: string]: JsonValue };

type ParsedPlaylistItem = {
	id: string | null;
	name: string;
	artists: Array<string>;
	albumImageUrl: string | null;
	spotifyUrl: string | null;
	addedAt: string | null;
	contributorId: string | null;
};

type Contributor = {
	id: string;
	name: string;
	imageUrl: string | null;
	spotifyUrl: string;
	trackCount: number;
};

type ActivityTrack = Omit<ParsedPlaylistItem, "contributorId"> & {
	addedBy: Contributor | null;
};

type ActivitySnapshot = {
	playlistId: string;
	updatedAt: string;
	contributors: Array<Contributor>;
	tracks: Array<ActivityTrack>;
};

type SpotifyToken = {
	accessToken: string;
	refreshToken: string | null;
};

function isJsonValue(value: unknown): value is JsonValue {
	if (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "string"
	) {
		return true;
	}
	if (Array.isArray(value)) {
		return value.every(isJsonValue);
	}
	return isJsonObject(value);
}

function isJsonObject(value: unknown): value is JsonObject {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	return Object.values(value).every(isJsonValue);
}

function asJsonObject(value: unknown): JsonObject | null {
	return isJsonObject(value) ? value : null;
}

function asJsonArray(value: JsonValue | undefined): Array<JsonValue> | null {
	if (!Array.isArray(value)) {
		return null;
	}
	const items: Array<JsonValue> = [];
	for (const item of value) {
		if (!isJsonValue(item)) {
			return null;
		}
		items.push(item);
	}
	return items;
}

function asString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function spotifyImageUrl(value: unknown): string | null {
	const candidate = asString(value);
	if (!candidate) {
		return null;
	}

	try {
		const url = new URL(candidate);
		return url.protocol === "https:" && url.hostname === "i.scdn.co" ? url.toString() : null;
	} catch {
		return null;
	}
}

function spotifyTrackUrl(value: unknown, id: string | null): string | null {
	const candidate = asString(value);
	if (candidate) {
		try {
			const url = new URL(candidate);
			if (url.protocol === "https:" && url.hostname === "open.spotify.com") {
				return url.toString();
			}
		} catch (error) {
			if (!(error instanceof TypeError)) {
				throw error;
			}
		}
	}

	return id ? `https://open.spotify.com/track/${encodeURIComponent(id)}` : null;
}

export function parsePlaylistItem(value: unknown): ParsedPlaylistItem | null {
	const row = asJsonObject(value);
	if (!row) {
		return null;
	}

	const item = asJsonObject(row.item) ?? asJsonObject(row.track);
	const name = asString(item?.name);
	if (!item || !name) {
		return null;
	}

	const id = asString(item.id);
	const externalUrls = asJsonObject(item.external_urls);
	const album = asJsonObject(item.album);
	const albumImages = asJsonArray(album?.images) ?? [];
	const albumImage =
		albumImages
			.map((image) => asJsonObject(image)?.url)
			.map(spotifyImageUrl)
			.find((image): image is string => image !== null) ?? null;
	const artists = asJsonArray(item.artists)
		? (asJsonArray(item.artists) ?? [])
				.map((artist) => asString(asJsonObject(artist)?.name))
				.filter((artist): artist is string => artist !== null)
		: [];
	const addedBy = asJsonObject(row.added_by);

	return {
		id,
		name,
		artists,
		albumImageUrl: albumImage,
		spotifyUrl: spotifyTrackUrl(externalUrls?.spotify, id),
		addedAt: asString(row.added_at),
		contributorId: asString(addedBy?.id),
	};
}

function parsePlaylistPage(value: unknown): {
	items: Array<ParsedPlaylistItem>;
	rawCount: number;
	total: number;
} {
	const page = asJsonObject(value);
	const rawItems = page ? asJsonArray(page.items) : null;
	if (!page || !rawItems) {
		throw new Error("Spotify returned an invalid playlist page");
	}

	const items = rawItems
		.map(parsePlaylistItem)
		.filter((item): item is ParsedPlaylistItem => item !== null);
	const total =
		typeof page.total === "number" && Number.isFinite(page.total) ? page.total : rawItems.length;

	return { items, rawCount: rawItems.length, total };
}

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64Url(value: string): Uint8Array | null {
	try {
		const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
		const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
		return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
	} catch {
		return null;
	}
}

async function stateKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
}

export async function createOAuthState(secret: string, now = Date.now()): Promise<string> {
	const payload = `${now}.${crypto.randomUUID()}`;
	const signature = await crypto.subtle.sign(
		"HMAC",
		await stateKey(secret),
		new TextEncoder().encode(payload),
	);
	return `${payload}.${base64Url(new Uint8Array(signature))}`;
}

export async function verifyOAuthState(
	state: string,
	secret: string,
	now = Date.now(),
): Promise<boolean> {
	const [timestampText, nonce, signatureText, ...extra] = state.split(".");
	if (!timestampText || !nonce || !signatureText || extra.length > 0) {
		return false;
	}

	const timestamp = Number(timestampText);
	if (
		!Number.isSafeInteger(timestamp) ||
		timestamp > now + 60_000 ||
		now - timestamp > STATE_TTL_MS
	) {
		return false;
	}

	const signature = fromBase64Url(signatureText);
	if (!signature) {
		return false;
	}

	return crypto.subtle.verify(
		"HMAC",
		await stateKey(secret),
		signature,
		new TextEncoder().encode(`${timestampText}.${nonce}`),
	);
}

async function verifySetupKey(provided: string, expected: string): Promise<boolean> {
	if (!expected) {
		return false;
	}
	const encoder = new TextEncoder();
	const [providedHash, expectedHash] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(provided)),
		crypto.subtle.digest("SHA-256", encoder.encode(expected)),
	]);
	return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

function requiredSpotifyConfig(env: Env): void {
	if (
		!env.SPOTIFY_CLIENT_ID ||
		!env.SPOTIFY_CLIENT_SECRET ||
		!env.SPOTIFY_SETUP_KEY ||
		!env.SPOTIFY_PLAYLIST_ID ||
		!env.SPOTIFY_REDIRECT_URI
	) {
		throw new Error("Spotify app settings are not configured");
	}
}

function spotifyAuthorizationHeader(env: Env): string {
	return `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}`;
}

async function requestToken(env: Env, parameters: URLSearchParams): Promise<SpotifyToken> {
	const response = await fetch(TOKEN_ENDPOINT, {
		method: "POST",
		headers: {
			Authorization: spotifyAuthorizationHeader(env),
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: parameters,
	});

	if (!response.ok) {
		throw new Error(`Spotify token request failed (${response.status})`);
	}

	const payload: unknown = await response.json();
	const token = asJsonObject(payload);
	const accessToken = asString(token?.access_token);
	if (!accessToken) {
		throw new Error("Spotify returned no access token");
	}

	return {
		accessToken,
		refreshToken: asString(token?.refresh_token),
	};
}

async function refreshAccessToken(env: Env): Promise<string> {
	const refreshToken = await env.SPOTIFY_ACTIVITY.get(REFRESH_TOKEN_KEY);
	if (!refreshToken) {
		throw new Error("Spotify has not been connected");
	}

	const token = await requestToken(
		env,
		new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
		}),
	);
	if (token.refreshToken) {
		await env.SPOTIFY_ACTIVITY.put(REFRESH_TOKEN_KEY, token.refreshToken);
	}
	return token.accessToken;
}

async function spotifyGet(url: string, accessToken: string): Promise<JsonObject> {
	const response = await fetch(url, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (!response.ok) {
		throw new Error(`Spotify API request failed (${response.status})`);
	}
	const payload: unknown = await response.json();
	const parsed = asJsonObject(payload);
	if (!parsed) {
		throw new Error("Spotify returned an invalid API response");
	}
	return parsed;
}

async function fetchPlaylistItems(
	env: Env,
	accessToken: string,
): Promise<Array<ParsedPlaylistItem>> {
	const tracks: Array<ParsedPlaylistItem> = [];
	let offset = 0;
	let total = Number.POSITIVE_INFINITY;

	while (offset < total) {
		const url = new URL(
			`${PLAYLIST_ITEMS_ENDPOINT}/${encodeURIComponent(env.SPOTIFY_PLAYLIST_ID)}/items`,
		);
		url.searchParams.set("limit", "100");
		url.searchParams.set("offset", String(offset));

		const page = parsePlaylistPage(await spotifyGet(url.toString(), accessToken));
		tracks.push(...page.items);
		offset += page.rawCount;
		total = page.total;
		if (page.rawCount === 0) {
			break;
		}
	}

	return tracks;
}

function fallbackContributor(id: string, trackCount: number): Contributor {
	return {
		id,
		name: id,
		imageUrl: null,
		spotifyUrl: `https://open.spotify.com/user/${encodeURIComponent(id)}`,
		trackCount,
	};
}

async function fetchContributor(
	id: string,
	trackCount: number,
	accessToken: string,
): Promise<Contributor> {
	const response = await fetch(`https://api.spotify.com/v1/users/${encodeURIComponent(id)}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (response.status === 404 || response.status === 403) {
		return fallbackContributor(id, trackCount);
	}
	if (!response.ok) {
		throw new Error(`Spotify profile request failed (${response.status})`);
	}

	const profilePayload: unknown = await response.json();
	const profile = asJsonObject(profilePayload);
	if (!profile) {
		throw new Error("Spotify returned an invalid user profile");
	}

	const externalUrls = asJsonObject(profile.external_urls);
	const suppliedUrl = asString(externalUrls?.spotify);
	const spotifyUrl = spotifyProfileUrl(suppliedUrl, id);
	const images = asJsonArray(profile.images) ?? [];
	const imageUrl =
		images
			.map((image) => asJsonObject(image)?.url)
			.map(spotifyImageUrl)
			.find((image): image is string => image !== null) ?? null;

	return {
		id,
		name: asString(profile.display_name) ?? id,
		imageUrl,
		spotifyUrl,
		trackCount,
	};
}

function spotifyProfileUrl(value: string | null, id: string): string {
	if (value) {
		try {
			const url = new URL(value);
			if (url.protocol === "https:" && url.hostname === "open.spotify.com") {
				return url.toString();
			}
		} catch (error) {
			if (!(error instanceof TypeError)) {
				throw error;
			}
		}
	}
	return `https://open.spotify.com/user/${encodeURIComponent(id)}`;
}

async function mapConcurrent<T, U>(
	values: Array<T>,
	concurrency: number,
	mapper: (value: T) => Promise<U>,
): Promise<Array<U>> {
	const results = new Array<U>(values.length);
	let nextIndex = 0;
	const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
		while (nextIndex < values.length) {
			const index = nextIndex++;
			results[index] = await mapper(values[index]);
		}
	});
	await Promise.all(workers);
	return results;
}

async function buildSnapshot(env: Env, accessToken: string): Promise<ActivitySnapshot> {
	const items = await fetchPlaylistItems(env, accessToken);
	const counts = new Map<string, number>();
	for (const item of items) {
		if (item.contributorId) {
			counts.set(item.contributorId, (counts.get(item.contributorId) ?? 0) + 1);
		}
	}

	const contributors = await mapConcurrent(Array.from(counts.entries()), 5, ([id, count]) =>
		fetchContributor(id, count, accessToken),
	);
	const byId = new Map(contributors.map((contributor) => [contributor.id, contributor]));
	const tracks = items
		.map(({ contributorId, ...item }) => ({
			...item,
			addedBy: contributorId ? (byId.get(contributorId) ?? null) : null,
		}))
		.sort((left, right) => {
			const leftTime = left.addedAt ? Date.parse(left.addedAt) : 0;
			const rightTime = right.addedAt ? Date.parse(right.addedAt) : 0;
			return rightTime - leftTime;
		});

	return {
		playlistId: env.SPOTIFY_PLAYLIST_ID,
		updatedAt: new Date().toISOString(),
		contributors: contributors.sort((left, right) => right.trackCount - left.trackCount),
		tracks,
	};
}

async function saveCurrentActivity(env: Env, accessToken: string): Promise<void> {
	const snapshot = await buildSnapshot(env, accessToken);
	await env.SPOTIFY_ACTIVITY.put(ACTIVITY_KEY, JSON.stringify(snapshot));
}

function pageResponse(env: Env, title: string, message: string, status = 200): Response {
	const siteUrl = new URL(env.SITE_URL);
	const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root{color-scheme:dark;font:16px/1.6 system-ui,sans-serif;background:#101512;color:#e5e9e2}
  body{min-height:100vh;display:grid;place-items:center;margin:0;padding:24px}
  main{width:min(440px,100%);box-sizing:border-box;padding:28px;border:1px solid #48533d;border-radius:20px;background:#1a211b}
  h1{font-size:22px;margin:0 0 12px;color:#c5e85b}
  p{color:#c3cbc0}
  a{color:#d3f278}
</style>
<main><h1>${title}</h1><p>${message}</p><a href="${siteUrl.toString().replaceAll("&", "&amp;")}">Return to the site</a></main>
</html>`;
	return new Response(html, {
		status,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy":
				"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

const SETUP_PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Spotify playlist</title>
<style>
  :root{color-scheme:dark;font:16px/1.6 system-ui,sans-serif;background:#101512;color:#e5e9e2}
  body{min-height:100vh;display:grid;place-items:center;margin:0;padding:24px}
  main{width:min(440px,100%);box-sizing:border-box;padding:28px;border:1px solid #48533d;border-radius:20px;background:#1a211b}
  h1{font-size:22px;margin:0 0 12px;color:#c5e85b}
  p{color:#c3cbc0}
  label{display:block;margin:20px 0 8px}
  input,button{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;font:inherit}
  input{border:1px solid #59634e;background:#111713;color:#fff}
  button{margin-top:14px;border:0;background:#b8df3d;color:#151a10;font-weight:700;cursor:pointer}
</style>
<main>
  <h1>Connect Spotify</h1>
  <p>Enter the setup key configured for this Worker. It is sent only to this page's Worker, then Spotify will ask you to authorize playlist access.</p>
  <form method="post" action="/api/spotify/connect">
    <label for="setupKey">Worker setup key</label>
    <input id="setupKey" name="setupKey" type="password" required autocomplete="off">
    <button type="submit">Continue to Spotify</button>
  </form>
</main>
</html>`;

async function startSpotifyConnect(request: Request, env: Env): Promise<Response> {
	const requestUrl = new URL(request.url);
	if (request.headers.get("Origin") !== requestUrl.origin) {
		return new Response("Forbidden", { status: 403 });
	}

	const contentType = request.headers.get("Content-Type") ?? "";
	if (!contentType.toLowerCase().includes("application/x-www-form-urlencoded")) {
		return new Response("Unsupported media type", { status: 415 });
	}

	const form = await request.formData();
	const setupKey = form.get("setupKey");
	if (typeof setupKey !== "string" || !(await verifySetupKey(setupKey, env.SPOTIFY_SETUP_KEY))) {
		return new Response("Invalid setup key", { status: 401 });
	}
	requiredSpotifyConfig(env);

	const state = await createOAuthState(env.SPOTIFY_SETUP_KEY);
	const authorizeUrl = new URL(AUTHORIZE_ENDPOINT);
	authorizeUrl.search = new URLSearchParams({
		client_id: env.SPOTIFY_CLIENT_ID,
		response_type: "code",
		redirect_uri: env.SPOTIFY_REDIRECT_URI,
		scope: "playlist-read-private playlist-read-collaborative",
		state,
	}).toString();

	return Response.redirect(authorizeUrl.toString(), 303);
}

async function completeSpotifyConnect(request: Request, env: Env): Promise<Response> {
	requiredSpotifyConfig(env);
	const url = new URL(request.url);
	const state = url.searchParams.get("state");
	if (!state || !(await verifyOAuthState(state, env.SPOTIFY_SETUP_KEY))) {
		return pageResponse(
			env,
			"Spotify connection rejected",
			"The authorization state was missing, invalid, or expired. Please start again from the setup page.",
			400,
		);
	}
	if (url.searchParams.has("error")) {
		return pageResponse(
			env,
			"Spotify authorization declined",
			"No playlist data was changed. You can try connecting again later.",
			400,
		);
	}

	const code = url.searchParams.get("code");
	if (!code) {
		return pageResponse(
			env,
			"Spotify connection failed",
			"Spotify did not return an authorization code. Please start again from the setup page.",
			400,
		);
	}

	const token = await requestToken(
		env,
		new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: env.SPOTIFY_REDIRECT_URI,
		}),
	);
	if (!token.refreshToken) {
		throw new Error("Spotify returned no refresh token");
	}

	await env.SPOTIFY_ACTIVITY.put(REFRESH_TOKEN_KEY, token.refreshToken);
	try {
		await saveCurrentActivity(env, token.accessToken);
	} catch (error) {
		console.error(
			JSON.stringify({
				message: "Initial Spotify playlist sync failed",
				error: error instanceof Error ? error.message : "Unknown error",
			}),
		);
		return pageResponse(
			env,
			"Spotify connected",
			"Authorization was saved, but the first playlist sync failed. The daily Worker will retry; check the Worker logs and playlist access.",
			502,
		);
	}

	return pageResponse(
		env,
		"Spotify connected",
		"Playlist contributions have been synced. The Worker will refresh them daily at 04:00 UTC.",
	);
}

async function activityResponse(env: Env): Promise<Response> {
	const snapshot = await env.SPOTIFY_ACTIVITY.get(ACTIVITY_KEY);
	if (!snapshot) {
		return Response.json({ error: "not_connected" }, { status: 503, headers: JSON_HEADERS });
	}

	return new Response(snapshot, {
		headers: {
			...JSON_HEADERS,
			"Cache-Control": "public, max-age=300",
			"Content-Type": "application/json; charset=utf-8",
		},
	});
}

function jsonError(message: string, status: number): Response {
	return Response.json({ error: message }, { status, headers: JSON_HEADERS });
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);

		try {
			if (url.pathname === "/api/spotify/activity") {
				if (request.method === "OPTIONS") {
					return new Response(null, { status: 204, headers: JSON_HEADERS });
				}
				if (request.method !== "GET") {
					return jsonError("method_not_allowed", 405);
				}
				return await activityResponse(env);
			}
			if (url.pathname === "/api/spotify/setup" && request.method === "GET") {
				return new Response(SETUP_PAGE, {
					headers: {
						"Content-Type": "text/html; charset=utf-8",
						"Cache-Control": "no-store",
						"Content-Security-Policy":
							"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
						"X-Content-Type-Options": "nosniff",
					},
				});
			}
			if (url.pathname === "/api/spotify/connect" && request.method === "POST") {
				return await startSpotifyConnect(request, env);
			}
			if (url.pathname === "/api/spotify/callback" && request.method === "GET") {
				return await completeSpotifyConnect(request, env);
			}
			return jsonError("not_found", 404);
		} catch (error) {
			console.error(
				JSON.stringify({
					message: "Spotify activity request failed",
					path: url.pathname,
					error: error instanceof Error ? error.message : "Unknown error",
				}),
			);
			return jsonError("spotify_activity_unavailable", 502);
		}
	},

	async scheduled(controller, env): Promise<void> {
		try {
			const accessToken = await refreshAccessToken(env);
			await saveCurrentActivity(env, accessToken);
			console.log(
				JSON.stringify({
					message: "Spotify playlist activity refreshed",
					cron: controller.cron,
				}),
			);
		} catch (error) {
			console.error(
				JSON.stringify({
					message: "Scheduled Spotify playlist refresh failed",
					error: error instanceof Error ? error.message : "Unknown error",
				}),
			);
			throw error;
		}
	},
} satisfies ExportedHandler<Env>;
