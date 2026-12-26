# Memoria Vitae

The site is a static HTML/CSS/JavaScript app served by the `memoria-vitae` Worker.

## Files

- `public/index.html` — site UI, including the shared playlist and contribution feed
- `public/audio/track-1.mp3` through `track-3.mp3` — bundled audio
- `worker.js` — site API and Telegram webhook
- `wrangler.toml` — existing site's Wrangler deployment configuration
- `spotify-activity-worker/` — separate Spotify OAuth and daily playlist activity API

## Before deploying the site Worker

1. Replace `REPLACE_WITH_EXISTING_R2_BUCKET_NAME` with the R2 bucket used by the current site.
2. Configure the existing Telegram secrets and `ALLOWED_TELEGRAM_USER_ID` variable.
3. Verify the Telegram webhook and R2 binding before deployment.
4. Test the Worker and static assets in staging before updating the live site.

## Spotify activity API

Follow `spotify-activity-worker/README.md` to configure the Spotify Developer app, add local secrets, and deploy the separate activity Worker. The setup page requires one-time authorization from a Spotify account that can access the shared playlist; the cached activity then refreshes daily.
