#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <MPU6500_WE.h>
#include <TinyGPSPlus.h>
#include <math.h>
#include <string.h>
#include <time.h>

#include "secrets.h"
#include "emqxcloud_ca.h"

// ESP32 DevKit pins and the known EMQX Cloud deployment.
#define GPS_SERIAL Serial2
#define MPU6500_ADDR 0x68

static const int GPS_RX_PIN = 16; // ESP32 RX2 <- GPS TX
static const int GPS_TX_PIN = 17; // ESP32 TX2 -> GPS RX (optional)
static const int I2C_SDA_PIN = 21;
static const int I2C_SCL_PIN = 22;
static const int SOS_BUTTON_PIN = 25; // momentary button from GPIO to GND
static const char SUPABASE_FUNCTION_URL[] = "https://dqipvphsetrglhvqplgz.supabase.co/functions/v1/tracker-notify";

static const unsigned long SAMPLE_INTERVAL_MS = 50;
static const unsigned long LOCATION_INTERVAL_MS = 2000;
static const unsigned long EMAIL_LOCATION_INTERVAL_MS = 15UL * 60UL * 1000UL;
static const unsigned long WIFI_RETRY_INTERVAL_MS = 10000;
static const unsigned long MQTT_RETRY_INTERVAL_MS = 5000;
static const unsigned long FREE_FALL_WINDOW_MS = 1000;
static const unsigned long ALERT_COOLDOWN_MS = 10000;
static const unsigned long ALERT_CONFIRM_WINDOW_MS = 5000;
static const unsigned long SOS_BUTTON_DEBOUNCE_MS = 40;
static const float FREE_FALL_G = 0.5f;
static const float IMPACT_G = 2.5f;
static const float STRONG_IMPACT_G = 4.0f;
static const float ROTATION_DPS = 200.0f;

TinyGPSPlus gps;
MPU6500_WE mpu(MPU6500_ADDR);
WiFiClientSecure tlsClient;

// ESP32 Arduino core 3.x includes a built-in CA bundle but does not expose a
// public convenience method for enabling it. This small adapter enables the
// core's existing certificate-bundle callback without disabling verification.
class BuiltinBundleWiFiClientSecure : public WiFiClientSecure {
public:
  void useBuiltinCACertBundle() {
    attach_ssl_certificate_bundle(sslclient.get(), true);
    _use_ca_bundle = true;
  }
};

BuiltinBundleWiFiClientSecure notificationTlsClient;
PubSubClient mqtt(tlsClient);

unsigned long lastSampleMs = 0;
unsigned long lastLocationMs = 0;
unsigned long lastWiFiAttemptMs = 0;
unsigned long lastMqttAttemptMs = 0;
unsigned long lastAlertMs = 0;
unsigned long lastEmailLocationMs = 0;
unsigned long freeFallMs = 0;

float latestAccelG = 1.0f;
float latestGyroDps = 0.0f;
bool mpuReady = false;

enum class PendingAlertType : uint8_t { NONE, ACCIDENT, SOS };
PendingAlertType pendingAlertType = PendingAlertType::NONE;
unsigned long pendingAlertStartedMs = 0;
uint8_t pendingCancelPresses = 0;
float pendingAccelG = 0.0f;
float pendingGyroDps = 0.0f;
bool lastRawButtonState = HIGH;
bool stableButtonState = HIGH;
unsigned long buttonStateChangedMs = 0;

String utcTimestamp() {
  const time_t now = time(nullptr);
  if (now < 1700000000) return String("uptime-") + String(millis());
  struct tm utc;
  gmtime_r(&now, &utc);
  char timestamp[25];
  strftime(timestamp, sizeof(timestamp), "%Y-%m-%dT%H:%M:%SZ", &utc);
  return String(timestamp);
}

void feedGps() {
  while (GPS_SERIAL.available() > 0) gps.encode(GPS_SERIAL.read());
}

void beginWiFiIfNeeded() {
  if (WiFi.status() == WL_CONNECTED) return;
  if (millis() - lastWiFiAttemptMs < WIFI_RETRY_INTERVAL_MS) return;
  lastWiFiAttemptMs = millis();
  Serial.printf("[WiFi] Connecting to %s\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void beginMqttIfNeeded() {
  if (WiFi.status() != WL_CONNECTED || mqtt.connected()) return;
  if (millis() - lastMqttAttemptMs < MQTT_RETRY_INTERVAL_MS) return;
  lastMqttAttemptMs = millis();

  String clientId = String("bag-tracker-") + String((uint32_t)ESP.getEfuseMac(), HEX);
  Serial.printf("[MQTT] Connecting to %s:%u...\n", MQTT_HOST, MQTT_TLS_PORT);
  if (mqtt.connect(clientId.c_str(), MQTT_USERNAME, MQTT_PASSWORD)) {
    Serial.println("[MQTT] Connected securely to EMQX Cloud.");
  } else {
    Serial.printf("[MQTT] Connect failed, state=%d. Retrying.\n", mqtt.state());
  }
}

void publishLocation() {
  if (!mqtt.connected() || !gps.location.isValid() || gps.location.age() >= 60000) return;
  char payload[256];
  const String timestamp = utcTimestamp();
  const double lat = gps.location.lat();
  const double lng = gps.location.lng();
  const uint32_t sats = gps.satellites.isValid() ? gps.satellites.value() : 0;
  const double hdop = gps.hdop.isValid() ? gps.hdop.hdop() : 0.0;
  snprintf(payload, sizeof(payload),
    "{\"deviceId\":\"%s\",\"lat\":%.6f,\"lng\":%.6f,\"satellites\":%lu,\"hdop\":%.1f,\"timestamp\":\"%s\"}",
    DEVICE_ID, lat, lng, (unsigned long)sats, hdop, timestamp.c_str());
  if (mqtt.publish(STATUS_TOPIC, payload, false)) {
    Serial.printf("[MQTT] Location published: %.6f, %.6f (%lu satellites)\n", lat, lng, (unsigned long)sats);
  } else {
    Serial.println("[MQTT] Location publish failed.");
  }
}

bool postNotification(const char *type, bool hasFix, float accelG = 0.0f, float gyroDps = 0.0f) {
  if (WiFi.status() != WL_CONNECTED || !DEVICE_INGEST_KEY[0]) {
    Serial.println("[Notify] Wi-Fi or device key is missing; notification not sent.");
    return false;
  }

  char payload[384];
  const String timestamp = utcTimestamp();
  const double lat = hasFix ? gps.location.lat() : 0.0;
  const double lng = hasFix ? gps.location.lng() : 0.0;
  const uint32_t sats = gps.satellites.isValid() ? gps.satellites.value() : 0;
  if (strcmp(type, "accident") == 0 && hasFix) {
    snprintf(payload, sizeof(payload),
      "{\"type\":\"accident\",\"deviceId\":\"%s\",\"lat\":%.6f,\"lng\":%.6f,\"satellites\":%lu,\"accelG\":%.2f,\"gyroDps\":%.1f,\"timestamp\":\"%s\"}",
      DEVICE_ID, lat, lng, (unsigned long)sats, accelG, gyroDps, timestamp.c_str());
  } else if (strcmp(type, "accident") == 0) {
    snprintf(payload, sizeof(payload),
      "{\"type\":\"accident\",\"deviceId\":\"%s\",\"accelG\":%.2f,\"gyroDps\":%.1f,\"timestamp\":\"%s\"}",
      DEVICE_ID, accelG, gyroDps, timestamp.c_str());
  } else if (strcmp(type, "sos") == 0 && hasFix) {
    snprintf(payload, sizeof(payload),
      "{\"type\":\"sos\",\"event\":\"sos_alert\",\"deviceId\":\"%s\",\"lat\":%.6f,\"lng\":%.6f,\"satellites\":%lu,\"timestamp\":\"%s\"}",
      DEVICE_ID, lat, lng, (unsigned long)sats, timestamp.c_str());
  } else if (strcmp(type, "sos") == 0) {
    snprintf(payload, sizeof(payload),
      "{\"type\":\"sos\",\"event\":\"sos_alert\",\"deviceId\":\"%s\",\"timestamp\":\"%s\"}",
      DEVICE_ID, timestamp.c_str());
  } else {
    snprintf(payload, sizeof(payload),
      "{\"type\":\"location\",\"deviceId\":\"%s\",\"lat\":%.6f,\"lng\":%.6f,\"satellites\":%lu,\"timestamp\":\"%s\"}",
      DEVICE_ID, lat, lng, (unsigned long)sats, timestamp.c_str());
  }

  HTTPClient http;
  http.setTimeout(12000);
  if (!http.begin(notificationTlsClient, SUPABASE_FUNCTION_URL)) {
    Serial.println("[Notify] Could not start HTTPS request.");
    return false;
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-key", DEVICE_INGEST_KEY);
  const int responseCode = http.POST(reinterpret_cast<uint8_t *>(payload), strlen(payload));
  http.end();
  Serial.printf("[Notify] %s request returned HTTP %d.\n", type, responseCode);
  return responseCode >= 200 && responseCode < 300;
}

void publishAccident(float accelG, float gyroDps) {
  char payload[320];
  const String timestamp = utcTimestamp();
  const bool hasFix = gps.location.isValid() && gps.location.age() < 60000;
  const double lat = hasFix ? gps.location.lat() : 0.0;
  const double lng = hasFix ? gps.location.lng() : 0.0;
  const uint32_t sats = gps.satellites.isValid() ? gps.satellites.value() : 0;
  if (hasFix) {
    snprintf(payload, sizeof(payload),
      "{\"deviceId\":\"%s\",\"event\":\"possible_accident\",\"lat\":%.6f,\"lng\":%.6f,\"satellites\":%lu,\"accelG\":%.2f,\"gyroDps\":%.1f,\"timestamp\":\"%s\"}",
      DEVICE_ID, lat, lng, (unsigned long)sats, accelG, gyroDps, timestamp.c_str());
  } else {
    snprintf(payload, sizeof(payload),
      "{\"deviceId\":\"%s\",\"event\":\"possible_accident\",\"accelG\":%.2f,\"gyroDps\":%.1f,\"timestamp\":\"%s\"}",
      DEVICE_ID, accelG, gyroDps, timestamp.c_str());
  }
  if (mqtt.connected()) {
    if (mqtt.publish(EVENT_TOPIC, payload, false)) {
      Serial.println("[ALERT] Confirmed accident event published to MQTT.");
    } else {
      Serial.println("[ALERT] MQTT event publish failed.");
    }
  }
  const bool hasRecentFix = gps.location.isValid() && gps.location.age() < 60000;
  postNotification("accident", hasRecentFix, accelG, gyroDps);
}

void publishSos() {
  char payload[256];
  const String timestamp = utcTimestamp();
  const bool hasFix = gps.location.isValid() && gps.location.age() < 60000;
  const double lat = hasFix ? gps.location.lat() : 0.0;
  const double lng = hasFix ? gps.location.lng() : 0.0;
  const uint32_t sats = gps.satellites.isValid() ? gps.satellites.value() : 0;
  if (hasFix) {
    snprintf(payload, sizeof(payload),
      "{\"deviceId\":\"%s\",\"event\":\"sos_alert\",\"type\":\"sos\",\"lat\":%.6f,\"lng\":%.6f,\"satellites\":%lu,\"timestamp\":\"%s\"}",
      DEVICE_ID, lat, lng, (unsigned long)sats, timestamp.c_str());
  } else {
    snprintf(payload, sizeof(payload),
      "{\"deviceId\":\"%s\",\"event\":\"sos_alert\",\"type\":\"sos\",\"timestamp\":\"%s\"}",
      DEVICE_ID, timestamp.c_str());
  }

  if (mqtt.connected()) {
    if (mqtt.publish(EVENT_TOPIC, payload, false)) {
      Serial.println("[ALERT] Confirmed SOS event published to MQTT.");
    } else {
      Serial.println("[ALERT] SOS MQTT event publish failed.");
    }
  }
  postNotification("sos", hasFix);
}

void startPendingAlert(PendingAlertType type, float accelG = 0.0f, float gyroDps = 0.0f) {
  pendingAlertType = type;
  pendingAlertStartedMs = millis();
  pendingCancelPresses = (type == PendingAlertType::SOS) ? 1 : 0;
  pendingAccelG = accelG;
  pendingGyroDps = gyroDps;
  if (type == PendingAlertType::SOS) {
    Serial.println("[SOS] Pending. Press the button 3 times total within 5 seconds to cancel.");
  } else {
    Serial.println("[ALERT] Accident pending. Press the SOS button 3 times within 5 seconds to cancel.");
  }
}

void cancelPendingAlert() {
  if (pendingAlertType == PendingAlertType::SOS) {
    Serial.println("[SOS] Cancelled by three button presses.");
  } else if (pendingAlertType == PendingAlertType::ACCIDENT) {
    Serial.println("[ALERT] Accident alert cancelled by three button presses.");
  }
  pendingAlertType = PendingAlertType::NONE;
  pendingAlertStartedMs = 0;
  pendingCancelPresses = 0;
}

void confirmPendingAlert() {
  const PendingAlertType confirmedType = pendingAlertType;
  const float accelG = pendingAccelG;
  const float gyroDps = pendingGyroDps;
  pendingAlertType = PendingAlertType::NONE;
  pendingAlertStartedMs = 0;
  pendingCancelPresses = 0;

  if (confirmedType == PendingAlertType::SOS) {
    Serial.println("[SOS] Confirmed after the 5-second cancellation window.");
    publishSos();
  } else if (confirmedType == PendingAlertType::ACCIDENT) {
    Serial.println("[ALERT] Accident confirmed after the 5-second cancellation window.");
    publishAccident(accelG, gyroDps);
  }
}

void handleSosButtonPress() {
  if (pendingAlertType != PendingAlertType::NONE &&
      millis() - pendingAlertStartedMs > ALERT_CONFIRM_WINDOW_MS) {
    confirmPendingAlert();
  }

  if (pendingAlertType == PendingAlertType::NONE) {
    startPendingAlert(PendingAlertType::SOS);
    return;
  }

  pendingCancelPresses++;
  Serial.printf("[ALERT] Cancel press %u of 3.\n", pendingCancelPresses);
  if (pendingCancelPresses >= 3) cancelPendingAlert();
}

void readSosButton() {
  const bool rawState = digitalRead(SOS_BUTTON_PIN);
  if (rawState != lastRawButtonState) {
    lastRawButtonState = rawState;
    buttonStateChangedMs = millis();
  }

  if (millis() - buttonStateChangedMs >= SOS_BUTTON_DEBOUNCE_MS &&
      rawState != stableButtonState) {
    stableButtonState = rawState;
    if (stableButtonState == LOW) handleSosButtonPress();
  }
}

void processPendingAlert() {
  if (pendingAlertType != PendingAlertType::NONE &&
      millis() - pendingAlertStartedMs >= ALERT_CONFIRM_WINDOW_MS) {
    confirmPendingAlert();
  }
}

void readMotionAndDetect() {
  if (!mpuReady || millis() - lastSampleMs < SAMPLE_INTERVAL_MS) return;
  lastSampleMs = millis();

  // MPU6500_WE returns acceleration in g and angular velocity in degrees/second.
  const xyzFloat accel = mpu.getGValues();
  const xyzFloat gyro = mpu.getGyrValues();
  latestAccelG = sqrtf(accel.x * accel.x + accel.y * accel.y + accel.z * accel.z);
  latestGyroDps = sqrtf(gyro.x * gyro.x + gyro.y * gyro.y + gyro.z * gyro.z);

  if (latestAccelG < FREE_FALL_G) freeFallMs = millis();
  const bool afterFreeFall = freeFallMs != 0 && millis() - freeFallMs <= FREE_FALL_WINDOW_MS;
  const bool impactAfterFreeFall = afterFreeFall && latestAccelG > IMPACT_G;
  const bool strongImpactWithRotation = latestAccelG > STRONG_IMPACT_G && latestGyroDps > ROTATION_DPS;
  const bool cooldownDone = lastAlertMs == 0 || millis() - lastAlertMs >= ALERT_COOLDOWN_MS;

  if ((impactAfterFreeFall || strongImpactWithRotation) && cooldownDone &&
      pendingAlertType == PendingAlertType::NONE) {
    lastAlertMs = millis();
    freeFallMs = 0;
    Serial.printf("[ALERT] Possible accident: %.2f g, %.1f deg/s\n", latestAccelG, latestGyroDps);
    startPendingAlert(PendingAlertType::ACCIDENT, latestAccelG, latestGyroDps);
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(SOS_BUTTON_PIN, INPUT_PULLUP);
  lastRawButtonState = digitalRead(SOS_BUTTON_PIN);
  stableButtonState = lastRawButtonState;
  buttonStateChangedMs = millis();
  GPS_SERIAL.begin(9600, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);
  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);

  tlsClient.setCACert(EMQX_CLOUD_ROOT_CA);
  notificationTlsClient.useBuiltinCACertBundle();
  mqtt.setServer(MQTT_HOST, MQTT_TLS_PORT);
  mqtt.setKeepAlive(30);
  mqtt.setSocketTimeout(5);
  mqtt.setBufferSize(512);

  mpuReady = mpu.init();
  if (mpuReady) {
    mpu.setAccRange(MPU6500_ACC_RANGE_16G);
    mpu.setGyrRange(MPU6500_GYRO_RANGE_2000);
    Serial.println("[MPU] MPU6500 initialized.");
  } else {
    Serial.println("[MPU] Initialization failed. Check I2C address 0x68 and wiring.");
  }

  configTime(0, 0, "pool.ntp.org", "time.google.com");
  WiFi.setAutoReconnect(true);
  beginWiFiIfNeeded();
  Serial.println("Tracker starting. Waiting for Wi-Fi, EMQX, and a valid GPS fix...");
}

void loop() {
  feedGps();
  beginWiFiIfNeeded();
  if (WiFi.status() == WL_CONNECTED) {
    beginMqttIfNeeded();
    if (mqtt.connected()) mqtt.loop();
  }

  readMotionAndDetect();
  readSosButton();
  processPendingAlert();

  if (millis() - lastLocationMs >= LOCATION_INTERVAL_MS) {
    lastLocationMs = millis();
    if (WiFi.status() == WL_CONNECTED && mqtt.connected()) publishLocation();
    if (gps.location.isValid() && gps.location.age() < 60000 &&
        (lastEmailLocationMs == 0 || millis() - lastEmailLocationMs >= EMAIL_LOCATION_INTERVAL_MS)) {
      lastEmailLocationMs = millis();
      postNotification("location", true);
    }
    if (gps.location.isValid()) {
      Serial.printf("[GPS] %.6f, %.6f | %lu satellites | age %lu ms\n",
        gps.location.lat(), gps.location.lng(),
        (unsigned long)gps.satellites.value(), (unsigned long)gps.location.age());
    } else {
      Serial.printf("[GPS] Waiting for fix; characters parsed: %lu\n", (unsigned long)gps.charsProcessed());
    }
  }
  delay(2);
}
