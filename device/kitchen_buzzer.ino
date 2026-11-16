// Kitchen order alert — ESP32 (Arduino core)
// Polls the pizzeria server every 3 s. When a new order arrives it beeps the
// buzzer and blinks the LED; the LED stays on while there are unstarted orders.
//
// Wiring: buzzer (active) -> GPIO 25, LED (+220 ohm) -> GPIO 2 (onboard LED on most boards)
// Libraries: ArduinoJson (v7) from the Library Manager. WiFi and HTTPClient ship with the ESP32 core.

#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>

// ---- configure these ----
const char* WIFI_SSID   = "YOUR_WIFI";
const char* WIFI_PASS   = "YOUR_WIFI_PASSWORD";
const char* SERVER_URL  = "http://192.168.1.50:3000/api/device/summary"; // see Admin > Settings
const char* DEVICE_KEY  = "PASTE_DEVICE_KEY_FROM_ADMIN_SETTINGS";
// -------------------------

const int BUZZER_PIN = 25;
const int LED_PIN = 2;
const unsigned long POLL_MS = 3000;

long lastOrderId = -1;   // -1 = not synced yet (don't beep for old orders on boot)
unsigned long lastPoll = 0;

void beep(int times) {
  for (int i = 0; i < times; i++) {
    digitalWrite(BUZZER_PIN, HIGH); digitalWrite(LED_PIN, HIGH); delay(150);
    digitalWrite(BUZZER_PIN, LOW);  digitalWrite(LED_PIN, LOW);  delay(120);
  }
}

void connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("WiFi");
  while (WiFi.status() != WL_CONNECTED) { delay(400); Serial.print('.'); }
  Serial.printf("\nConnected, IP %s\n", WiFi.localIP().toString().c_str());
}

void poll() {
  HTTPClient http;
  http.begin(SERVER_URL);
  http.addHeader("X-Device-Key", DEVICE_KEY);
  http.setTimeout(2500);
  int code = http.GET();
  if (code != 200) {
    Serial.printf("Server error %d\n", code);
    http.end();
    return;
  }
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, http.getStream());
  http.end();
  if (err) { Serial.println("Bad JSON"); return; }

  long latest = doc["latestOrderId"] | 0;
  int newCount = doc["newCount"] | 0;

  if (lastOrderId >= 0 && latest > lastOrderId) {
    Serial.printf("New order! Table: %s, waiting: %d\n", (const char*)(doc["oldestNewTable"] | ""), newCount);
    beep(3);
  }
  lastOrderId = latest;
  digitalWrite(LED_PIN, newCount > 0 ? HIGH : LOW);
}

void setup() {
  Serial.begin(115200);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(LED_PIN, OUTPUT);
  connectWifi();
  beep(1);
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) connectWifi();
  if (millis() - lastPoll >= POLL_MS) { lastPoll = millis(); poll(); }
}
