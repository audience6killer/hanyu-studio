/* DeepSeek speech-to-text proxy.
 *
 * The app records a short answer, converts it to 16 kHz mono WAV, and sends it
 * base64-encoded. The key stays server-side; audio is forwarded to DeepSeek and
 * not stored by this function.
 */
const ENDPOINT = "https://api.deepseek.com/v1/tools/asr";
const MAX_BODY = 6_000_000;      // base64 JSON request body
const MAX_AUDIO = 8 * 1024 * 1024; // DeepSeek's limit

function reply(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    },
    body: JSON.stringify(body)
  };
}

export const handler = async (event) => {
  if (event.httpMethod !== "POST") return reply(405, { error: "Use POST." });
  if (!event.body) return reply(400, { error: "Missing request body." });
  if (event.body.length > MAX_BODY) return reply(413, { error: "The recording is too large. Keep it under 30 seconds." });

  let data;
  try {
    data = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body);
  } catch (e) {
    return reply(400, { error: "The request body is not valid JSON." });
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return reply(400, { error: "The request body must be a JSON object." });
  }

  const audio = Buffer.from(String(data.audio || ""), "base64");
  if (!audio.length) return reply(400, { error: "No audio was received." });
  if (audio.length > MAX_AUDIO) return reply(413, { error: "The recording is too large." });

  const apiKey = (process.env.DEEPSEEK_API_KEY || "").trim();
  if (!apiKey) {
    return reply(503, { error: "DeepSeek speech recognition is not configured. Add DEEPSEEK_API_KEY in Netlify → Project configuration → Environment variables, then redeploy." });
  }

  const form = new FormData();
  form.append("file", new Blob([audio], { type: "audio/wav" }), "speech.wav");

  const controller = new AbortController();
  /* Netlify's free synchronous function limit is 10 seconds. */
  const timer = setTimeout(() => controller.abort(), 9000);
  let response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: controller.signal
    });
  } catch (e) {
    const timedOut = e && e.name === "AbortError";
    return reply(504, { error: timedOut ? "DeepSeek recognition took too long. Try a shorter answer." : "Could not reach DeepSeek recognition." });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    let detail = "";
    try {
      const err = await response.json();
      detail = err && err.error && err.error.message ? String(err.error.message) : "";
    } catch (e) { /* not JSON */ }
    let message = "DeepSeek recognition failed.";
    if (response.status === 400) message = detail || "The audio format was not accepted.";
    else if (response.status === 403 || response.status === 401) message = "DeepSeek rejected the API key.";
    else if (response.status === 402) message = "The DeepSeek account has no balance.";
    else if (response.status === 408) message = "The audio upload timed out.";
    else if (response.status === 413) message = "The recording is too large.";
    else if (response.status === 429) message = "DeepSeek recognition rate limit reached. Wait a moment.";
    else if (response.status === 503) message = "DeepSeek recognition is busy. Try again.";
    else if (response.status === 504) message = "DeepSeek recognition timed out.";
    return reply(502, { error: message });
  }

  let result;
  try {
    result = await response.json();
  } catch (e) {
    return reply(502, { error: "DeepSeek returned an unreadable transcript." });
  }
  const text = String(result && result.text || "").trim();
  if (!text) return reply(502, { error: "DeepSeek returned an empty transcript. Try again." });
  return reply(200, {
    text,
    durationMs: Number(result.duration_ms) || 0,
    requestId: result.request_id || ""
  });
};
