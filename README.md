# Memoria Vitae

Memoria Vitae is a static site served by a Cloudflare Worker. It brings together the Visual Archive, anonymous 3 AM messages, the Listening Room, and a collaborative Spotify playlist.

## Project files

- \`public/index.html\` — site interface and browser interactions
- \`public/audio/track-1.mp3\` through \`track-3.mp3\` — bundled audio
- \`worker.js\` — site API, Telegram webhook, Spotify OAuth and playlist API
- \`wrangler.toml\` — Cloudflare Worker, R2 binding, and scheduled sync
- \`test/worker.test.js\` — Spotify and Worker behavior tests

## Spotify playlist

The Listening Room embeds the collaborative playlist \`7tubjBvcVG4lWB0y6vXYnD\`. Visitors add tracks in Spotify. The site uses an owner-authorized, read-only Spotify token to discover track contributors and show public profile names and images.

Contributor profiles are archived in the private R2 bucket. A scheduled sync runs every 15 minutes and processes up to 100 profile lookups per run. Playlist invite links are stored in R2 and can be updated by the allowlisted Telegram user with \`/spotifyinvite <playlist invite URL>\`. The Spotify owner connects at \`/api/spotify/connect\`.

Use \`/spotifyforget\` with the allowlisted Telegram bot to remove the saved Spotify token, contributor archive, and site invite link. A copied Spotify invite must be revoked separately in Spotify.

## Other features

- **Visual Archive:** Telegram-submitted images are served from the Worker API.
- **3 AM messages:** anonymous visitor messages are accepted by the Worker and forwarded through the Telegram bot.
- **Listening Room:** shared playlist, contributor activity, and track attribution.

## Tests

Run the Worker integration tests with Node.js 20 or newer:

\`\`\`powershell
npm test
\`\`\`

## Cloudflare configuration

The current Wrangler configuration binds the existing \`memoriavitae-archive\` R2 bucket. Keep that binding pointed at the bucket used by the live site.

Configure these Worker values before deploying:

- Secrets: \`TELEGRAM_BOT_TOKEN\`, \`TELEGRAM_WEBHOOK_SECRET\`, \`SPOTIFY_CLIENT_ID\`, \`SPOTIFY_CLIENT_SECRET\`, \`SPOTIFY_OAUTH_STATE_SECRET\`, \`SPOTIFY_TOKEN_ENCRYPTION_KEY\`.
- Variable: \`ALLOWED_TELEGRAM_USER_ID\`.
- Spotify redirect URI: \`https://memoria-vitae.secilsevims.workers.dev/api/spotify/callback\`.

The OAuth state and token encryption secrets must each contain at least 32 bytes and remain stable. Before deployment, verify the Telegram webhook, R2 binding, Spotify owner authorization, and playlist invite.
