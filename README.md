# Memoria Vitae — recovered project

Recovered from the supplied older ZIP frontend and Cloudflare Worker source text.

## Files
- `public/index.html` — recovered legacy UI (large single-file app)
- `public/audio/track-1.mp3` through `track-3.mp3` — bundled audio
- `worker.js` — Worker API/webhook source recovered from supplied text
- `wrangler.toml` — deployment configuration scaffold

## Before deploying
1. Replace `REPLACE_WITH_EXISTING_R2_BUCKET_NAME` with the actual R2 bucket bound to the original Worker.
2. Configure Worker secrets: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`.
3. Configure `ALLOWED_TELEGRAM_USER_ID` as a Worker variable.
4. Verify the original Telegram webhook URL/secret and R2 binding before deployment.
5. Test routes and static assets in a staging Worker first.

This is a recovered older frontend plus backend source; it is not verified byte-for-byte against Cloudflare version `72f183d9`.
