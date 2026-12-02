# Trailguard local dashboard

This is a static browser dashboard. It uses Leaflet and OpenStreetMap tiles for the map, and MQTT.js over WebSockets for live messages.

## Run locally

From this directory, run:

```sh
python3 -m http.server 8000
```

Then open [http://localhost:8000](http://localhost:8000). An internet connection is needed for the map tiles and JavaScript libraries loaded from CDNs.

## Connect a device

Select **Connect device** and enter your MQTT broker's WebSocket URL, credentials, device ID, and status/event topics. The browser does not save the credentials. Use a broker WebSocket listener (`ws://` or `wss://`); an ESP32 TCP MQTT port such as 8883 is not a browser WebSocket URL.

The ESP32 firmware is in [firmware/tracker](firmware/tracker/README.md). It publishes GPS JSON on the telemetry topic and confirmed SOS/accident JSON on the event topic. Press the SOS button once to start a five-second window; three presses total in that window cancel it. A detected accident has the same five-second window, and three button presses cancel it. The dashboard displays confirmed SOS and accident events from the event topic.

Example location message:

```json
{
  "deviceId": "bag-tracker-01",
  "lat": 22.802993,
  "lng": 86.204853,
  "satellites": 4,
  "accuracy": 8,
  "timestamp": "2026-12-01T18:10:00Z"
}
```

Example accident message:

```json
{
  "deviceId": "bag-tracker-01",
  "eventId": "evt-001",
  "event": "possible_accident",
  "lat": 22.802993,
  "lng": 86.204853,
  "accelG": 4.2,
  "gyroDps": 320,
  "timestamp": "2026-12-01T18:10:00Z"
}
```

For local prototyping, a browser can connect directly to MQTT over WebSockets. This dashboard has no sign-in or access control. Before sharing it publicly, use a read-only broker account limited to the tracker topics, and add authenticated access or route MQTT through a backend. Credentials entered into a browser are available to that browser session. Do not publish live location data to an unauthenticated audience.

## Email and Telegram notifications

The Supabase Edge Function `tracker-notify` is deployed to the connected project. Setup steps, required secrets, email provider setup, Telegram token rotation, and the ESP32 request format are documented in [supabase/functions/tracker-notify/SETUP.md](supabase/functions/tracker-notify/SETUP.md). The firmware sends location notices every 15 minutes and sends confirmed SOS/accident notifications after the five-second cancellation window. The updated Edge Function source must be redeployed to enable SOS emails and Telegram messages.
