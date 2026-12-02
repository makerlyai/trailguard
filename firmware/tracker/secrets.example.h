#pragma once

// Copy this file to secrets.h and enter device credentials locally.
// Never commit secrets.h.
static const char WIFI_SSID[] = "YOUR_WIFI_SSID";
static const char WIFI_PASSWORD[] = "YOUR_WIFI_PASSWORD";

static const char MQTT_HOST[] = "YOUR_EMQX_HOST";
static const uint16_t MQTT_TLS_PORT = 8883;
static const char MQTT_WSS_URL[] = "wss://YOUR_EMQX_HOST:8084/mqtt";
static const char MQTT_USERNAME[] = "YOUR_MQTT_USERNAME";
static const char MQTT_PASSWORD[] = "YOUR_MQTT_PASSWORD";
static const char DEVICE_ID[] = "bag-tracker-01";
static const char STATUS_TOPIC[] = "trailguard/bag-tracker-01/telemetry";
static const char EVENT_TOPIC[] = "trailguard/bag-tracker-01/events";

static const char DEVICE_INGEST_KEY[] = "YOUR_DEVICE_INGEST_KEY";
