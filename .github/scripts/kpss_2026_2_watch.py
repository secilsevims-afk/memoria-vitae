import base64
import json
import os
import sys
from html.parser import HTMLParser
from urllib.parse import urljoin

import requests

BASE = "https://www.osym.gov.tr/"
REPO = os.environ["GITHUB_REPOSITORY"]
TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
GH_TOKEN = os.environ["GITHUB_TOKEN"]
STATE_PATH = ".github/kpss-2026-2-notified.json"
HEADERS = {"User-Agent": "KPSS-2026-2-official-guide-watcher/1.0"}

class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.items = []
        self.href = None
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            self.href = dict(attrs).get("href")
            self.parts = []

    def handle_data(self, data):
        if self.href is not None:
            self.parts.append(data)

    def handle_endtag(self, tag):
        if tag == "a" and self.href is not None:
            self.items.append((self.href, " ".join(" ".join(self.parts).split())))
            self.href = None
            self.parts = []

def get(url):
    r = requests.get(url, headers=HEADERS, timeout=25)
    r.raise_for_status()
    return r

def state():
    url = f"https://api.github.com/repos/{REPO}/contents/{STATE_PATH}"
    r = requests.get(url, headers={"Authorization": f"Bearer {GH_TOKEN}", "Accept": "application/vnd.github+json"}, timeout=20)
    if r.status_code == 404:
        return None, url
    r.raise_for_status()
    data = r.json()
    raw = base64.b64decode(data["content"]).decode()
    return json.loads(raw), (url, data["sha"])

def save_state(state_url, payload, sha=None):
    url = state_url[0] if isinstance(state_url, tuple) else state_url
    body = {
        "message": "Record KPSS-2026/2 guide notification",
        "content": base64.b64encode(json.dumps(payload, ensure_ascii=False, indent=2).encode()).decode(),
        "branch": "main",
    }
    if sha:
        body["sha"] = sha
    r = requests.put(url, headers={"Authorization": f"Bearer {GH_TOKEN}", "Accept": "application/vnd.github+json"}, json=body, timeout=20)
    r.raise_for_status()

def main():
    if not TOKEN:
        raise RuntimeError("GitHub secret KPSS_TELEGRAM_BOT_TOKEN is missing.")
    updates = get(f"https://api.telegram.org/bot{TOKEN}/getUpdates").json()
    if not updates.get("ok"):
        raise RuntimeError("Telegram getUpdates failed.")
    starts = []
    for item in updates.get("result", []):
        msg = item.get("message") or item.get("channel_post") or {}
        if str(msg.get("text", "")).startswith("/start") and msg.get("chat", {}).get("id"):
            starts.append(msg["chat"]["id"])
    if not starts:
        raise RuntimeError("No /start update found. Open the bot and send /start again.")
    chat_id = starts[-1]

    homepage = get(BASE).text
    parser = Links()
    parser.feed(homepage)
    candidates = []
    for href, label in parser.items:
        text = label.casefold()
        if "kpss-2026/2" in text and ("kılavuz" in text or "tercihlerin alınması" in text or "tercih" in text):
            candidates.append((urljoin(BASE, href), label))

    guide = None
    for article_url, label in candidates:
        page = get(article_url).text
        plain = " ".join(LinksText(page).split()).casefold()
        if "tercih kılavuzu" in plain or "tercih kilavuzu" in plain:
            p = Links()
            p.feed(page)
            pdfs = [urljoin(article_url, href) for href, name in p.items if ".pdf" in href.casefold() or ".pdf" in name.casefold()]
            guide = {"url": article_url, "title": label, "pdf": pdfs[0] if pdfs else None}
            break

    if not guide:
        print("KPSS-2026/2 official preference guide not found yet; no message sent.")
        return

    previous, state_info = state()
    if previous and previous.get("url") == guide["url"]:
        print("This guide was already notified; no duplicate message sent.")
        return

    lines = [
        "KPSS-2026/2 TERCİH KILAVUZU YAYIMLANDI",
        "",
        "ÖSYM'nin resmî duyuru sayfası:",
        guide["url"],
        "",
        "Tercih ekranı: https://ais.osym.gov.tr/",
    ]
    if guide["pdf"]:
        lines += ["", "Resmî PDF:", guide["pdf"]]
    text = "\n".join(lines)
    sent = get_json_post(f"https://api.telegram.org/bot{TOKEN}/sendMessage", {"chat_id": chat_id, "text": text})
    if not sent.get("ok"):
        raise RuntimeError("Telegram message could not be delivered.")
    save_state(state_info, {"url": guide["url"], "pdf": guide["pdf"], "notified_at": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()}, state_info[1] if isinstance(state_info, tuple) else None)
    print("Telegram notification sent and duplicate guard saved.")

def get_json_post(url, payload):
    r = requests.post(url, json=payload, timeout=20)
    r.raise_for_status()
    return r.json()

class TextOnly(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []
    def handle_data(self, data):
        self.parts.append(data)

def LinksText(html):
    p = TextOnly()
    p.feed(html)
    return " ".join(p.parts)

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
