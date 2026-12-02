# Tracker email and Telegram alerts

The `tracker-notify` Edge Function is deployed in Supabase project `dqipvphsetrglhvqplgz` at:

```text
https://dqipvphsetrglhvqplgz.supabase.co/functions/v1/tracker-notify
```

The function accepts authenticated-by-device JSON POSTs only. It does not store coordinates in a database; it forwards each accepted notification to Resend and, when a Telegram bot token is configured, to Telegram. The ESP32 sends location notices no more often than once every 15 minutes. Confirmed accident and SOS notices are sent after their five-second cancellation window.

## Configure Supabase secrets

In the Supabase Dashboard, open **Edge Functions → Secrets** for the connected project and add:

| Secret name | Value |
|---|---|
| `DEVICE_INGEST_KEY` | A long random key generated for the ESP32. Put the same value in the device's private `secrets.h`; never commit it. |
| `TRACKER_DEVICE_ID` | `bag-tracker-01` (or the ID used by the ESP32) |
| `ALERT_EMAIL` | Your alert recipient address |
| `EMAIL_FROM` | A verified sender address in your Resend domain |
| `RESEND_API_KEY` | A Resend API key with sending access only |
| `TELEGRAM_BOT_TOKEN` | A newly rotated token from BotFather; do not use the token pasted in chat |
| `TELEGRAM_CHAT_ID` | Your Telegram recipient chat ID |

Supabase Edge Functions read secrets through `Deno.env.get(...)`; dashboard-managed secrets are available to deployed functions. See [Supabase function secrets documentation](https://supabase.com/docs/guides/functions/secrets).

## Set up email delivery

1. Create a Resend account at [resend.com](https://resend.com/).
2. Add a domain you control and publish the DNS records Resend gives you until it reports the domain as verified.
3. Create an API key limited to sending, preferably restricted to that verified domain.
4. Set `EMAIL_FROM` to an address using that verified domain and save the key as `RESEND_API_KEY` in Supabase secrets.

Use your own recipient, sender, and device values in Supabase secrets. Resend requires a verified sender domain for routine delivery. See [Resend domain setup](https://resend.com/changelog/domain-claim) and [sending-only API key permissions](https://resend.com/changelog/new-api-key-permissions).

## Set up Telegram

1. In Telegram, message `@BotFather`, revoke the token previously pasted in chat, and create a replacement token.
2. Open a private conversation with the bot and press **Start** (or send `/start`). A bot cannot start a private chat until the user contacts it first. See [Telegram bot introduction](https://core.telegram.org/bots).
3. Add the replacement as `TELEGRAM_BOT_TOKEN` and your recipient as `TELEGRAM_CHAT_ID` in Supabase secrets. Until the new token is set, email delivery can operate and the function response reports Telegram as unconfigured.

## ESP32 request format

Send an HTTPS POST to the function URL with `Content-Type: application/json` and an `x-device-key` header containing `DEVICE_INGEST_KEY`.

Location update body:

```json
{
  "type": "location",
  "deviceId": "bag-tracker-01",
  "lat": 22.802993,
  "lng": 86.204853,
  "satellites": 4,
  "timestamp": "2026-12-02T12:30:00Z"
}
```

Accident body:

```json
{
  "type": "accident",
  "deviceId": "bag-tracker-01",
  "lat": 22.802993,
  "lng": 86.204853,
  "satellites": 4,
  "accelG": 4.2,
  "gyroDps": 320,
  "timestamp": "2026-12-02T12:31:00Z"
}
```

SOS body:

```json
{
  "type": "sos",
  "deviceId": "bag-tracker-01",
  "lat": 22.802993,
  "lng": 86.204853,
  "satellites": 4,
  "timestamp": "2026-12-02T12:32:00Z"
}
```

The function's JWT verification is disabled because the ESP32 does not have a Supabase user JWT. The function checks `x-device-key` itself and rejects requests if the key is missing or incorrect. Keep that key out of the web page, source control, and chat. The firmware in `../../firmware/tracker/` posts location, confirmed accident, and confirmed SOS notifications over verified HTTPS.
