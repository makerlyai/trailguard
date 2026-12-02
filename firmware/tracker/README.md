# ESP32 bag tracker firmware

This sketch connects the ESP32 DevKit to the EMQX Cloud broker over MQTT/TLS and publishes GPS telemetry and possible-accident events for the local Trailguard dashboard.

## Before uploading

1. Open `tracker.ino` in Arduino IDE.
2. Install these libraries through Library Manager: **PubSubClient** by Nick O'Leary, **TinyGPSPlus**, and **MPU6500_WE** by Wolfgang Ewald. The ESP32 board package supplies `WiFi`, `WiFiClientSecure`, and `Wire`.
3. Copy `secrets.example.h` to `secrets.h` and enter your Wi-Fi, broker, and device-ingest credentials locally. `secrets.h` is ignored by Git. Do not commit or share it.
4. Select **ESP32 Dev Module**, then upload. Open Serial Monitor at **115200 baud**.

## Wiring

| Module | ESP32 DevKit |
|---|---|
| GPS TX | GPIO 16 (ESP32 RX2) |
| GPS RX | GPIO 17 (optional) |
| GPS GND / VCC | GND / module-supported supply |
| MPU6500 SDA / SCL | GPIO 21 / GPIO 22 |
| MPU6500 GND / VCC | GND / module-supported supply |
| Momentary SOS button | GPIO 25 to GND |

The MPU is expected at I2C address `0x68`. Wire a momentary push button between GPIO 25 and GND; firmware uses the ESP32 internal pull-up. Power the GPS and MPU according to the breakout-board labels and use a common ground.

## MQTT topics

- Broker: your EMQX Cloud deployment hostname
- Device MQTT/TLS port: `8883`
- Dashboard WSS URL: `wss://YOUR_EMQX_HOST:8084/mqtt`
- Telemetry: `trailguard/bag-tracker-01/telemetry`
- Events: `trailguard/bag-tracker-01/events`

The sketch publishes a location message every 2 seconds when GPS has a recent valid fix. The dashboard should then show coordinates and satellites. Press the SOS button once to begin a 5-second countdown; press it three times total within that window to cancel a false start. Accident detection uses the same 5-second window, during which three button presses cancel the pending accident alert. Confirmed SOS and accident events publish to MQTT and send notifications through Supabase. Location emails are limited to once every 15 minutes. EMQX TLS uses the CA certificate in `emqxcloud_ca.h`; the Supabase HTTPS client validates certificates using the ESP32 built-in CA bundle.

## Notification status

Email delivery is configured for the verified `makerlyai.in` sender. Telegram requires a newly rotated bot token in Supabase; the token previously pasted in chat must not be reused. The firmware sends to the Supabase function using the private device-ingest key.

The accident thresholds are prototype values. The MPU6500 cannot confirm that a real accident occurred; tune these thresholds and test with safe, controlled movements before relying on alerts.
