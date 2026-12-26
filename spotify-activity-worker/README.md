# Spotify playlist activity Worker

This Worker provides the contributor and track activity feed used by the site. It stores a daily snapshot and refreshes it at 04:00 UTC. Spotify authorization is required because playlist adders are not exposed by the embed.

## One-time setup

1. Create a Spotify Developer app and add this exact redirect URI:
   `https://memoria-vitae-spotify-activity.secilsevims.workers.dev/api/spotify/callback`
2. From the repository root, enter this directory and create `.dev.vars` with these entries, replacing the placeholders locally:
   ```powershell
   cd .\spotify-activity-worker
   notepad .dev.vars
   ```
   File contents:
   ```text
   SPOTIFY_CLIENT_ID=your-client-id
   SPOTIFY_CLIENT_SECRET=your-client-secret
   SPOTIFY_SETUP_KEY=your-unique-long-random-key
   ```
   `.dev.vars` is ignored by git. Keep it local and never commit or share it.
3. Confirm Cloudflare CLI is signed into the intended account with `cf auth whoami`. Install dependencies from the lock file and deploy this Worker with its secrets:
   ```powershell
   npm ci
   cf deploy --secrets-file .dev.vars
   ```
   The config already binds the `spotify-activity-cache` KV namespace and schedules the daily refresh. For later secret changes, use `cf workers secrets update <SECRET_NAME> --worker memoria-vitae-spotify-activity`.
4. Open `https://memoria-vitae-spotify-activity.secilsevims.workers.dev/api/spotify/setup`, enter the setup key, and authorize the Spotify account that can access the playlist.
5. Confirm `https://memoria-vitae-spotify-activity.secilsevims.workers.dev/api/spotify/activity` returns playlist JSON.
6. Deploy the site separately through the repository root's existing Wrangler config. Its static assets and `worker.js` are the `memoria-vitae` Worker; complete the R2 and Telegram setup described in the root README first. This Spotify API Worker is an additional service and must be deployed from this subdirectory.

The Worker requests `playlist-read-private` and `playlist-read-collaborative`. Until authorization and the initial sync succeed, the site displays an unavailable status instead of fabricated activity.
