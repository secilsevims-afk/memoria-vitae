import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "memoria-vitae-spotify-activity",
		compatibilityDate: "2026-12-26",
		entrypoint,
		triggers: [triggers.scheduled({ schedule: "0 4 * * *" })],
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
			redactQueryString: true,
		},
		env: {
			SPOTIFY_ACTIVITY: bindings.kv({
				id: "81fcc4b5149e4b83abcaf1560092461a",
			}),
			SPOTIFY_CLIENT_ID: bindings.secret(),
			SPOTIFY_CLIENT_SECRET: bindings.secret(),
			SPOTIFY_SETUP_KEY: bindings.secret(),
			SPOTIFY_PLAYLIST_ID: bindings.text("7tubjBvcVG4lWB0y6vXYnD"),
			SPOTIFY_REDIRECT_URI: bindings.text(
				"https://memoria-vitae-spotify-activity.secilsevims.workers.dev/api/spotify/callback",
			),
			SITE_URL: bindings.text("https://memoria-vitae.secilsevims.workers.dev/"),
		},
	},
});
