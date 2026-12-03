/* DeepSeek text-to-speech proxy.
 *
 * Reuses DEEPSEEK_API_KEY, which is server-side only. Audio is returned as a
 * base64 WAV so the app can cache and play it with an HTMLAudioElement. Short
 * texts only: the app splits passages into sentences before calling this.
 */
const ENDPOINT = "https://api.deepseek.com/v1/tools/tts";
const VOICES = new Set(["stella", "tide"]);
const MAX_BODY = 20000;
const MAX_TEXT = 300;

function reply(statusCode, body, headers) {
  return {
    statusCode,
    headers: Object.assign({ "Cache-Control": "no-store" }, headers || {}),
    body: JSON.stringify(body)
  };
}

function audioReply(buffer) {
  return {
    statusCode: 200,
    headers: {
      "Content-Type": "audio/wav",
      "Cache-Control": "no-store"
    },
    body: buffer.toString("base64"),
    isBase64Encoded: true
  };
}

export const handler = async (event) => {
  if (event.httpMethod !== "POST") return reply(405, { error: "Use POST." }, { "Content-Type": "application/json" });
  if (!event.body) return reply(400, { error: "Missing request body." }, { "Content-Type": "application/json" });
  if (event.body.length > MAX_BODY) return reply(413, { error: "Text is too long for one speech request." }, { "Content-Type": "application/json" });

  let data;
  try {
    data = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body);
  } catch (e) {
    return reply(400, { error: "The request body is not valid JSON." }, { "Content-Type": "application/json" });
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return reply(400, { error: "The request body must be a JSON object." }, { "Content-Type": "application/json" });
  }

  const text = String(data.text || "").trim();
  const voice = String(data.voice || "stella");
  if (!text) return reply(400, { error: "Text is empty." }, { "Content-Type": "application/json" });
  if (text.length > MAX_TEXT) return reply(413, { error: "Keep one speech request under 300 characters." }, { "Content-Type": "application/json" });
  if (!VOICES.has(voice)) return reply(400, { error: "Unknown DeepSeek voice." }, { "Content-Type": "application/json" });

  const apiKey = (process.env.DEEPSEEK_API_KEY || "").trim();
  if (!apiKey) {
    return reply(503, { error: "DeepSeek speech is not configured. Add DEEPSEEK_API_KEY in Netlify → Project configuration → Environment variables, then redeploy." }, { "Content-Type": "application/json" });
  }

  const controller = new AbortController();
  /* Netlify's free synchronous function limit is 10 seconds. */
  const timer = setTimeout(() => controller.abort(), 9000);
  let response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ text, voice_id: voice, format: "wav" }),
      signal: controller.signal
    });
  } catch (e) {
    const timedOut = e && e.name === "AbortError";
    return reply(504, { error: timedOut ? "DeepSeek speech took too long. Try again." : "Could not reach DeepSeek speech." }, { "Content-Type": "application/json" });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    let detail = "";
    try {
      const err = await response.json();
      detail = err && err.error && err.error.message ? String(err.error.message) : "";
    } catch (e) { /* not JSON */ }
    let message = "DeepSeek speech failed.";
    if (response.status === 401 || response.status === 403) message = "DeepSeek rejected the API key.";
    else if (response.status === 402) message = "The DeepSeek account has no balance.";
    else if (response.status === 429) message = "DeepSeek speech rate limit reached. Wait a moment.";
    else if (response.status === 503) message = "DeepSeek speech is busy. Try again.";
    else if (response.status === 504) message = "DeepSeek speech timed out. Try again.";
    else if (response.status === 400) message = detail || "The text could not be synthesized.";
    return reply(502, { error: message }, { "Content-Type": "application/json" });
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) return reply(502, { error: "DeepSeek returned empty audio." }, { "Content-Type": "application/json" });
  return audioReply(buffer);
};
