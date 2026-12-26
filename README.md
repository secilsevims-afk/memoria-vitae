# Memoria Vitae

## Files
- `public/index.html` — recovered legacy UI (large single-file app)
- `public/audio/track-1.mp3` through `track-3.mp3` — bundled audio
- `worker.js` — Worker API, Telegram webhook, and Spotify playlist integration
- `wrangler.toml` — deployment configuration scaffold

## Spotify playlist

The Listening Room embeds the collaborative playlist `7tubjBvcVG4lWB0y6vXYnD`. Visitors add tracks in Spotify; they do not sign in through this site. The Worker uses an owner-authorized, read-only Spotify token to discover `added_by` profile IDs and fetch public display names and images. It does not add, remove, or reorder tracks.

The Worker keeps a cumulative archive of contributor IDs, display names, and image URLs in the private R2 bucket. The public endpoint returns only display names and image URLs. A 15-minute scheduled sync discovers new contributors, processing at most 100 profile lookups per run to avoid an unbounded burst; larger backlogs continue on later runs. Attribution for tracks removed before the first successful sync is not available through this integration.

Collaborator invite links grant editing access and may expire. The current link is stored in R2 rather than committed to the page. To set or replace it, send the authorized Telegram bot:

```text
/spotifyinvite https://open.spotify.com/playlist/<playlist-id>?si=<share-id>&pt=<invite-token>
```

The Worker accepts only HTTPS Spotify links for the configured playlist with one non-empty `pt` invite token. Do not publish an invite link unless you intend site visitors to be able to edit the playlist. The playlist's Spotify visibility is not changed by this integration.

The playlist owner must connect once at `/api/spotify/connect` after deployment. The callback accepts only the account whose Spotify ID owns the configured playlist.

To stop syncing and remove the stored Spotify token, contributor archive, and site invite link, send `/spotifyforget` to the allowlisted Telegram bot. Reconnecting later imports contributors still present on the playlist again. This removes the invite from the site but does not revoke a link already copied by a visitor; manage or replace the invite in Spotify as needed. To revoke Spotify access entirely, also remove this app from the owner's Spotify account settings.

## Testing

Run the built-in Node test suite (no third-party test dependencies):

```powershell
npm test
```

## Before deploying

1. Replace `REPLACE_WITH_EXISTING_R2_BUCKET_NAME` with the actual R2 bucket bound to the original Worker.
2. Configure Worker secrets: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`.
3. Configure `ALLOWED_TELEGRAM_USER_ID` as a Worker variable.
4. Create a Spotify Developer app and configure `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` as Worker secrets.
5. Configure independent random Worker secrets `SPOTIFY_OAUTH_STATE_SECRET` and `SPOTIFY_TOKEN_ENCRYPTION_KEY` (each at least 32 bytes). Generate each separately, for example with `node --input-type=commonjs -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`. Keep them stable; changing the encryption key requires the playlist owner to reconnect.
6. Register `https://memoria-vitae.secilsevims.workers.dev/api/spotify/callback` as the Spotify app redirect URI.
7. Verify the Telegram webhook URL/secret and R2 binding, set the current collaborator invite through Telegram, and authorize the playlist owner at `/api/spotify/connect`.
8. Test routes and static assets in a staging Worker before deploying.
