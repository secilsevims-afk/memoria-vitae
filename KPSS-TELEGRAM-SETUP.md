# KPSS-2026/2 Telegram alert

This workflow checks the official ÖSYM homepage every 15 minutes for the KPSS-2026/2 preference guide. It sends one Telegram message when the official guide page appears and stores a duplicate-prevention marker in this repository.

## One-time setup

Add a GitHub Actions repository secret named `KPSS_TELEGRAM_BOT_TOKEN` containing the token from BotFather.

Path: **Settings → Secrets and variables → Actions → New repository secret**.

Never put the bot token in a source file, issue, commit, or chat message.

The bot must have received `/start` from the recipient. The workflow discovers the chat ID from Telegram's pending updates; if it cannot find the start update, send `/start` to the bot again.

The workflow uses only official `osym.gov.tr` pages and sends the guide page, PDF link when present, and AİS link. It does not send a message merely because the preference dates are listed in the exam calendar.
