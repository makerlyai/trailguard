const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-device-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function safeEqual(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  let diff = aBytes.length ^ bBytes.length;
  const length = Math.max(aBytes.length, bBytes.length);
  for (let i = 0; i < length; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char] ?? char));
}

function messageText(payload: Record<string, unknown>, type: string): string {
  const lat = Number(payload.lat);
  const lng = Number(payload.lng);
  const coords = Number.isFinite(lat) && Number.isFinite(lng)
    ? `https://maps.google.com/?q=${lat},${lng}`
    : "GPS fix unavailable";
  const lines = [
    type === "sos" ? "SOS PANIC ALERT" : type === "accident" ? "POSSIBLE ACCIDENT ALERT" : "Tracker location update",
    `Device: ${String(payload.deviceId ?? "bag-tracker")}`,
    `Latitude: ${Number.isFinite(lat) ? lat.toFixed(6) : "unavailable"}`,
    `Longitude: ${Number.isFinite(lng) ? lng.toFixed(6) : "unavailable"}`,
    `Map: ${coords}`,
  ];
  if (payload.satellites !== undefined) lines.push(`Satellites: ${payload.satellites}`);
  if (payload.accelG !== undefined) lines.push(`Impact: ${payload.accelG} g`);
  if (payload.gyroDps !== undefined) lines.push(`Rotation: ${payload.gyroDps} degrees/s`);
  if (payload.timestamp !== undefined) lines.push(`Time: ${String(payload.timestamp)}`);
  if (type !== "location" && payload.message) lines.push(`Details: ${String(payload.message)}`);
  return lines.join("\n");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);

  const expectedKey = Deno.env.get("DEVICE_INGEST_KEY") ?? "";
  const providedKey = req.headers.get("x-device-key") ?? "";
  if (!expectedKey || !providedKey || !safeEqual(providedKey, expectedKey)) {
    return json({ error: "Unauthorized device" }, 401);
  }

  const requiredSecrets = [
    "TRACKER_DEVICE_ID",
    "ALERT_EMAIL",
    "EMAIL_FROM",
    "RESEND_API_KEY",
  ];
  const missing = requiredSecrets.filter((name) => !Deno.env.get(name));
  if (missing.length) return json({ error: "Notification service is not fully configured" }, 503);

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (contentLength > 4096) return json({ error: "Payload too large" }, 413);

  let payload: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return json({ error: "Expected a JSON object" }, 400);
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const expectedDevice = Deno.env.get("TRACKER_DEVICE_ID")!;
  if (payload.deviceId !== expectedDevice) return json({ error: "Unknown device" }, 403);
  const type = payload.type === "accident" || payload.type === "sos"
    ? payload.type
    : payload.type === "location" ? "location" : "";
  if (!type) return json({ error: "type must be location, accident, or sos" }, 400);

  const lat = Number(payload.lat);
  const lng = Number(payload.lng);
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  if (type === "location" && !hasCoords) return json({ error: "Location update requires valid coordinates" }, 400);
  if ((payload.lat !== undefined || payload.lng !== undefined) && !hasCoords) {
    return json({ error: "Invalid coordinates" }, 400);
  }

  const text = messageText(payload, type);
  const title = type === "sos"
    ? "SOS panic alert"
    : type === "accident" ? "Possible accident detected" : "Tracker location update";
  const mapLink = hasCoords ? `https://maps.google.com/?q=${lat},${lng}` : "";
  const html = `<h2>${escapeHtml(title)}</h2><pre style="font:14px/1.6 sans-serif;white-space:pre-wrap">${escapeHtml(text)}</pre>${mapLink ? `<p><a href="${escapeHtml(mapLink)}">Open location in Google Maps</a></p>` : ""}`;

  const telegramToken = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
  const telegramChatId = Deno.env.get("TELEGRAM_CHAT_ID") ?? "";
  const telegramConfigured = Boolean(telegramToken && telegramChatId);

  const emailPromise = fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${Deno.env.get("RESEND_API_KEY")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: Deno.env.get("EMAIL_FROM"),
        to: [Deno.env.get("ALERT_EMAIL")],
        subject: title,
        text,
        html,
      }),
    });
  const telegramPromise = telegramConfigured
    ? fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: telegramChatId,
        text,
        disable_web_page_preview: false,
      }),
    })
    : Promise.resolve(null);

  const [emailResult, telegramResult] = await Promise.allSettled([emailPromise, telegramPromise]);
  const deliveryStatus = async (result: PromiseSettledResult<Response | null>) => {
    if (result.status === "rejected") return { ok: false };
    if (result.value === null) return { ok: false };
    try {
      const response = result.value;
      return { ok: response.ok };
    } catch {
      return { ok: false };
    }
  };
  const email = await deliveryStatus(emailResult);
  const telegram = telegramConfigured ? await deliveryStatus(telegramResult) : { ok: false };
  if (!email.ok || (telegramConfigured && !telegram.ok)) {
    console.error("Notification delivery failed", { email: email.ok, telegram: telegram.ok, telegramConfigured });
    return json({ ok: false, email: email.ok, telegram: telegram.ok, telegramConfigured }, 502);
  }

  return json({ ok: true, email: true, telegram: telegram.ok, telegramConfigured });
});
