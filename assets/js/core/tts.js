/* Text-to-speech: device voices by default, optional DeepSeek audio.
 *
 * Device voices come from the OS and work offline. DeepSeek audio is fetched
 * through a Netlify Function with the server-side key, cached in Cache Storage,
 * and played with an HTMLAudioElement so playbackRate preserves pitch on iOS.
 */
(function () {
  const HY = window.HY;
  const U = HY.util;
  const T = (HY.tts = {});
  const supported = typeof window.speechSynthesis !== "undefined" && typeof window.SpeechSynthesisUtterance !== "undefined";
  let voices = [];
  let ready = false;
  const waiters = [];

  const CLOUD = [
    { id: "stella", name: "Stella · female" },
    { id: "tide", name: "Tide · male" }
  ];
  const TTS_CACHE = "hanyu-tts-v1";
  const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA=";
  let audioUnlocked = false;
  let currentAudio = null;
  let cancelPlayback = null;
  let speakGeneration = 0;

  T.supported = supported;
  T.ready = () => ready;
  T.cloudVoices = () => CLOUD.slice();

  function settings() {
    return (HY.store && HY.store.state && HY.store.state.settings) || {};
  }

  T.provider = () => settings().ttsProvider || "browser";

  function refresh() {
    if (!supported) return;
    const all = window.speechSynthesis.getVoices() || [];
    if (all.length) voices = all;
    if (voices.length && !ready) { ready = true; waiters.splice(0).forEach((fn) => fn(voices)); }
  }

  function withVoices(fn) {
    if (!supported) return fn([]);
    if (ready) return fn(voices);
    waiters.push(fn);
    setTimeout(() => { refresh(); if (!ready) { ready = true; waiters.splice(0).forEach((f) => f(voices)); } }, 800);
  }

  T.init = function () {
    if (!supported) return;
    refresh();
    try {
      window.speechSynthesis.addEventListener("voiceschanged", refresh);
    } catch (e) {
      window.speechSynthesis.onvoiceschanged = refresh;
    }
  };

  T.list = function () { refresh(); return voices.slice(); };
  T.zhVoices = function () { return T.list().filter((v) => /^zh/i.test(v.lang || "") || /chinese|中文|普通话|國語/i.test(v.name || "")); };

  const PREF = [/xiaoxiao/i, /yunxi/i, /xiaoyi/i, /huihui/i, /yaoyao/i, /kangkang/i, /ting-ting/i, /mei-jia/i, /li-mu/i, /google.*(普通话|中文)/i, /microsoft.*chinese/i];

  T.pickVoice = function (uri) {
    const zh = T.zhVoices();
    if (uri) {
      const byUri = zh.find((v) => v.voiceURI === uri);
      if (byUri) return byUri;
    }
    for (const re of PREF) {
      const v = zh.find((x) => re.test(x.name || ""));
      if (v) return v;
    }
    const cn = zh.find((v) => /zh[-_]CN/i.test(v.lang || ""));
    return cn || zh[0] || null;
  };

  T.current = function (uri) { return T.pickVoice(uri); };
  T.hasChinese = () => T.zhVoices().length > 0;

  T.clearCache = async function () {
    if (typeof caches === "undefined") return;
    try { await caches.delete(TTS_CACHE); } catch (e) { /* noop */ }
  };

  T.cancel = function () {
    speakGeneration++;
    if (supported) {
      try { window.speechSynthesis.cancel(); } catch (e) { /* noop */ }
    }
    if (cancelPlayback) { const cancel = cancelPlayback; cancelPlayback = null; cancel(); }
    if (currentAudio) {
      try { currentAudio.pause(); currentAudio.currentTime = 0; } catch (e) { /* noop */ }
      currentAudio = null;
    }
  };

  function notify(message) {
    if (HY.ui && HY.ui.toast) HY.ui.toast(message, "warn");
    else console.warn(message);
  }

  function speakOne(text, opts) {
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      const v = T.pickVoice(opts.voiceURI);
      if (v) { u.voice = v; u.lang = v.lang; } else { u.lang = "zh-CN"; }
      u.rate = U.clamp(opts.rate == null ? 0.9 : opts.rate, 0.5, 1.4);
      u.pitch = 1;
      u.volume = 1;
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      u.onend = finish;
      u.onerror = finish;
      try { window.speechSynthesis.speak(u); } catch (e) { finish(); }
      setTimeout(finish, Math.max(6000, Array.from(text).length * 800));
    });
  }

  async function browserSpeak(text, opts) {
    if (!supported) return false;
    T.cancel();
    /* iOS occasionally applies cancel and rate changes to the wrong utterance
     * if the next speak() starts in the same tick. */
    await new Promise((r) => setTimeout(r, 40));
    if (!ready) { await new Promise((r) => withVoices(() => r())); }
    const parts = U.splitSentences(text);
    const list = parts.length ? parts : [text];
    for (const p of list) {
      if (!p.trim()) continue;
      await speakOne(p, opts);
    }
    return true;
  }

  function unlockAudio() {
    if (audioUnlocked) return;
    audioUnlocked = true;
    try {
      const a = new Audio(SILENT_WAV);
      a.muted = true;
      a.playsInline = true;
      const p = a.play();
      if (p && p.catch) p.catch(() => { /* first interaction may still be enough */ });
    } catch (e) { /* audio policy varies */ }
  }

  function cacheKey(text, voice) {
    return location.origin + "/__tts/" + encodeURIComponent(voice) + "/" + U.hash(text) + "-" + text.length;
  }

  async function fetchCloudAudio(text, voice) {
    if (typeof fetch !== "function" || !/^https?:$/.test(location.protocol)) {
      throw new Error("DeepSeek speech needs the deployed Netlify site.");
    }
    const key = cacheKey(text, voice);
    let cache = null;
    if (typeof caches !== "undefined") {
      try {
        cache = await caches.open(TTS_CACHE);
        const hit = await cache.match(key);
        if (hit) return await hit.arrayBuffer();
      } catch (e) { cache = null; }
    }
    const res = await fetch("/.netlify/functions/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice })
    });
    if (!res.ok) {
      let detail = "";
      try { const data = await res.json(); detail = data && data.error ? data.error : ""; } catch (e) { /* not JSON */ }
      throw new Error(detail || (res.status === 404 ? "DeepSeek speech is only available on the deployed Netlify site." : "DeepSeek speech failed (" + res.status + ")."));
    }
    const buffer = await res.arrayBuffer();
    if (!buffer.byteLength) throw new Error("DeepSeek returned empty audio.");
    if (cache) {
      try { await cache.put(key, new Response(buffer.slice(0), { headers: { "Content-Type": "audio/wav" } })); } catch (e) { /* cache is optional */ }
    }
    return buffer;
  }

  function playBuffer(buffer, rate) {
    return new Promise((resolve, reject) => {
      const blob = new Blob([buffer], { type: "audio/wav" });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.playsInline = true;
      try { audio.preservesPitch = true; } catch (e) { /* older iOS */ }
      audio.playbackRate = U.clamp(rate == null ? 0.9 : rate, 0.5, 1.4);
      currentAudio = audio;
      let settled = false;
      let timer = null;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (cancelPlayback === cancel) cancelPlayback = null;
        if (currentAudio === audio) currentAudio = null;
        URL.revokeObjectURL(url);
        if (error) reject(error); else resolve(true);
      };
      const cancel = () => finish(new Error("Speech cancelled."));
      cancelPlayback = cancel;
      audio.onended = () => finish(null);
      audio.onerror = () => finish(new Error("Could not play DeepSeek audio."));
      timer = setTimeout(() => {
        try { audio.pause(); } catch (e) { /* noop */ }
        finish(new Error("DeepSeek audio playback timed out."));
      }, Math.max(8000, Math.round((buffer.byteLength / 48000 + 4) * 1000)));
      const p = audio.play();
      if (p && p.catch) p.catch(() => finish(new Error("The browser blocked audio playback. Tap the audio button again.")));
    });
  }

  async function cloudSpeak(text, opts, current) {
    if (typeof fetch !== "function" || !/^https?:$/.test(location.protocol)) {
      throw new Error("DeepSeek speech needs the deployed Netlify site.");
    }
    T.cancel();
    const run = speakGeneration;
    unlockAudio();
    const voice = opts.cloudVoice || current.cloudVoice || "stella";
    const parts = U.splitSentences(text);
    const base = parts.length ? parts : [text];
    const list = [];
    for (const part of base) {
      /* The TTS function caps one request at 300 characters. */
      if (part.length <= 280) { list.push(part); continue; }
      for (let i = 0; i < part.length; i += 280) list.push(part.slice(i, i + 280));
    }
    for (const part of list) {
      if (!part.trim()) continue;
      const buffer = await fetchCloudAudio(part, voice);
      if (run !== speakGeneration) return false;
      await playBuffer(buffer, opts.rate);
    }
    return true;
  }

  /** Speak text. opts: rate, voiceURI, provider?, cloudVoice? */
  T.speak = async function (text, opts) {
    opts = opts || {};
    const current = settings();
    if (opts.rate == null && current.rate != null) opts.rate = current.rate;
    if (opts.voiceURI === undefined) opts.voiceURI = current.voiceURI || "";
    const provider = opts.provider || current.ttsProvider || "browser";
    if (provider === "deepseek") {
      try {
        return await cloudSpeak(text, opts, current);
      } catch (e) {
        if (/cancelled/i.test(String(e && e.message || ""))) return false;
        notify(e && e.message ? e.message : "DeepSeek speech failed.");
        if (supported && T.zhVoices().length) return browserSpeak(text, opts);
        return false;
      }
    }
    return browserSpeak(text, opts);
  };

  T.speakOnce = function (text, opts) { return T.speak(text, Object.assign({}, opts, { single: true })); };

  T.test = async function (opts) {
    const ok = await T.speak("你好，欢迎回来。我们今天开始学习第五级的中文。", opts);
    return ok;
  };

  T.init();
})();
