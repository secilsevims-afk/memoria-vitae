const SITE_ORIGIN = "https://memoria-vitae.secilsevims.workers.dev";
const ALTERNATE_SITE_ORIGIN = "https://polished-snow-e745.secilsevims.workers.dev";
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
function getSpotifyJamUrl(text) {
  if (typeof text !== "string") return null;
  const match = text.match(/https?:\/\/[^\s<>]+/i);
  if (!match) return null;
  const candidate = match[0].replace(/[),.!?\]}]+$/, "");
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    const isShortLink = host === "spotify.link";
    const isJamPath =
      (host === "open.spotify.com" ||
       host === "spotify.com" ||
       host.endsWith(".spotify.com")) &&
      /^\/jam(?:\/|$)/i.test(parsed.pathname);
    return (isShortLink || isJamPath) ? parsed.href : null;
  } catch (_) {
    return null;
  }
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
    // Current Spotify Jam link
    if (path === "/api/jam" && request.method === "GET") {
      const stored = await env.ARCHIVE_BUCKET.get("settings/spotify-jam.json");
      if (!stored) return json({ url: null }, request);
      try {
        return json(await stored.json(), request);
      } catch (_) {
        return json({ url: null }, request);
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
      // Detect and save Spotify Jam links
      const jamUrl = getSpotifyJamUrl(message.text || message.caption || "");
      if (jamUrl) {
        const timestamp = Number(message.date) || Math.floor(Date.now() / 1000);
        await env.ARCHIVE_BUCKET.put(
          "settings/spotify-jam.json",
          JSON.stringify({
            url: jamUrl,
            timestamp,
            updatedAt: new Date(timestamp * 1000).toISOString()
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
          "Spotify Jam bağlantısı güncellendi. Sitedeki Listening Room artık bu bağlantıyı kullanıyor. ✦"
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
