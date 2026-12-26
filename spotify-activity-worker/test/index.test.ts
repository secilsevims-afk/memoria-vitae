import { expect, it } from "vite-plus/test";
import { createOAuthState, parsePlaylistItem, verifyOAuthState } from "../src/index.ts";

it("normalizes Spotify playlist items with contributor and track metadata", () => {
	const item = parsePlaylistItem({
		added_at: "2026-12-26T10:00:00Z",
		added_by: { id: "spotify-user-1" },
		item: {
			id: "track-1",
			name: "A song",
			artists: [{ name: "An artist" }],
			album: { images: [{ url: "https://i.scdn.co/image/cover" }] },
			external_urls: { spotify: "https://open.spotify.com/track/track-1" },
		},
	});

	expect(item).toEqual({
		id: "track-1",
		name: "A song",
		artists: ["An artist"],
		albumImageUrl: "https://i.scdn.co/image/cover",
		spotifyUrl: "https://open.spotify.com/track/track-1",
		addedAt: "2026-12-26T10:00:00Z",
		contributorId: "spotify-user-1",
	});
});

it("supports legacy track objects and tolerates missing attribution", () => {
	const item = parsePlaylistItem({
		added_at: null,
		added_by: null,
		track: {
			name: "Older track",
			artists: [],
			external_urls: { spotify: "https://open.spotify.com/track/older" },
		},
	});

	expect(item?.name).toBe("Older track");
	expect(item?.addedAt).toBeNull();
	expect(item?.contributorId).toBeNull();
});

it("rejects non-Spotify profile images and track URLs", () => {
	const item = parsePlaylistItem({
		item: {
			id: "track-2",
			name: "A song",
			artists: [],
			album: { images: [{ url: "https://example.com/photo.png" }] },
			external_urls: { spotify: "https://example.com/track/track-2" },
		},
	});

	expect(item?.albumImageUrl).toBeNull();
	expect(item?.spotifyUrl).toBe("https://open.spotify.com/track/track-2");
});

it("validates signed OAuth state and rejects tampering or expired state", async () => {
	const secret = "local-test-secret";
	const state = await createOAuthState(secret, 1_000_000);

	expect(await verifyOAuthState(state, secret, 1_000_100)).toBe(true);
	expect(await verifyOAuthState(`${state}x`, secret, 1_000_100)).toBe(false);
	expect(await verifyOAuthState(state, secret, 1_000_000 + 11 * 60_000)).toBe(false);
});
