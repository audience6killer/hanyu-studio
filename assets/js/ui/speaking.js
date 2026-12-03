/* Speaking practice: record a short answer, transcribe it with DeepSeek ASR,
 * then ask DeepSeek to review grammar, vocabulary and task coverage.
 *
 * The transcript is what ASR heard; this is not a pronunciation score.
 */
(function () {
  const HY = window.HY;
  const U = HY.util;
  const C = HY.ui;
  const el = U.el;
  const S = (HY.speaking = {});
  const MAX_SECONDS = 30;
  const MAX_UPLOAD = 4.5 * 1024 * 1024;

  function supported() {
    return !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  }

  function fmtTime(sec) {
    return sec.toFixed(1) + "s / " + MAX_SECONDS + "s";
  }

  function toBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function decodeAudio(ctx, buffer) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ok = (b) => { if (!settled) { settled = true; resolve(b); } };
      const bad = (e) => { if (!settled) { settled = true; reject(e || new Error("Could not decode the recording.")); } };
      try {
        const p = ctx.decodeAudioData(buffer, ok, bad);
        if (p && typeof p.then === "function") p.then(ok, bad);
      } catch (e) { bad(e); }
    });
  }

  async function blobToWav(blob) {
    const bytes = await blob.arrayBuffer();
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error("This browser cannot convert the recording.");
    const ctx = new AC();
    try {
      let audio;
      try { audio = await decodeAudio(ctx, bytes.slice(0)); }
      catch (e) { throw new Error("This browser cannot read the recording format. Try Safari or Chrome, or update iOS."); }
      if (!audio || !audio.length) throw new Error("The recording was empty.");

      const rate = 16000;
      const frames = Math.min(audio.length, Math.round(audio.sampleRate * MAX_SECONDS));
      const outLength = Math.max(1, Math.ceil(frames * rate / audio.sampleRate));
      const pcm = new Int16Array(outLength);
      const channels = audio.numberOfChannels;
      const data = [];
      for (let c = 0; c < channels; c++) data.push(audio.getChannelData(c));

      for (let i = 0; i < outLength; i++) {
        const pos = i * audio.sampleRate / rate;
        const i0 = Math.floor(pos);
        const i1 = Math.min(i0 + 1, audio.length - 1);
        const t = pos - i0;
        let sample = 0;
        for (let c = 0; c < channels; c++) {
          const ch = data[c];
          sample += ch[i0] * (1 - t) + ch[i1] * t;
        }
        sample = sample / channels;
        sample = Math.max(-1, Math.min(1, sample));
        pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      }

      const wav = new ArrayBuffer(44 + pcm.length * 2);
      const view = new DataView(wav);
      const write = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
      write(0, "RIFF");
      view.setUint32(4, 36 + pcm.length * 2, true);
      write(8, "WAVE");
      write(12, "fmt ");
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, rate, true);
      view.setUint32(28, rate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      write(36, "data");
      view.setUint32(40, pcm.length * 2, true);
      for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i], true);
      return new Blob([wav], { type: "audio/wav" });
    } finally {
      try { await ctx.close(); } catch (e) { /* noop */ }
    }
  }

  async function postJson(path, payload) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      const message = data && data.error ? data.error : "Request failed (" + res.status + ").";
      throw new Error(message);
    }
    if (!data) throw new Error("The server returned an empty response.");
    return data;
  }

  function pickMime() {
    const types = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
    for (const type of types) {
      try { if (window.MediaRecorder.isTypeSupported(type)) return type; } catch (e) { /* next */ }
    }
    return "";
  }

  S.open = function (opts) {
    opts = opts || {};
    if (!supported()) {
      C.toast(window.isSecureContext
        ? "This browser does not support recording. Use Safari or Chrome on iOS 14.3 or newer."
        : "Recording needs the deployed HTTPS site (or localhost), not a local file.", "warn");
      return;
    }

    let modal = null;
    let stream = null;
    let recorder = null;
    let chunks = [];
    let timer = null;
    let startedAt = 0;
    let closed = false;
    let busy = false;

    const status = el("div", { class: "speaking-status" }, "Ready when you are.");
    const time = el("div", { class: "speaking-time" }, "0.0s / " + MAX_SECONDS + "s");
    const transcript = el("div", { class: "speaking-transcript hidden" });
    const feedback = el("div", { class: "ai-feedback hidden", "aria-live": "polite" });
    const recordBtn = C.btn("Start recording", { kind: "primary", icon: "mic", onClick: () => start() });
    const stopBtn = C.btn("Stop", { kind: "soft", icon: "stop", onClick: () => stop() });
    stopBtn.classList.add("hidden");
    const retryBtn = C.btn("Record again", { kind: "soft", icon: "refresh", onClick: () => start() });
    retryBtn.classList.add("hidden");

    function setStatus(text, tone) {
      status.textContent = text;
      status.classList.toggle("bad", tone === "bad");
      status.classList.toggle("ok", tone === "ok");
    }

    function cleanup() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = null;
      if (recorder) {
        recorder.onstop = null;
        recorder.onerror = null;
        if (recorder.state !== "inactive") {
          try { recorder.stop(); } catch (e) { /* noop */ }
        }
      }
      recorder = null;
      if (stream) {
        stream.getTracks().forEach((track) => { try { track.stop(); } catch (e) { /* noop */ } });
      }
      stream = null;
      chunks = [];
    }

    function stopTracks() {
      if (stream) {
        stream.getTracks().forEach((track) => { try { track.stop(); } catch (e) { /* noop */ } });
      }
      stream = null;
    }

    function start() {
      if (busy) return;
      if (closed) return;
      if (recorder && recorder.state === "recording") return;
      retryBtn.classList.add("hidden");
      transcript.classList.add("hidden");
      feedback.classList.add("hidden");
      transcript.textContent = "";
      feedback.textContent = "";
      setStatus("Requesting the microphone…");
      startRecording();
    }

    async function startRecording() {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true }
        });
        if (closed) { stopTracks(); return; }
        const mime = pickMime();
        recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
        chunks = [];
        recorder.ondataavailable = (event) => { if (event.data && event.data.size) chunks.push(event.data); };
        recorder.onstop = () => { stopTracks(); processChunks(); };
        recorder.onerror = () => { setStatus("The recorder stopped unexpectedly. Try again.", "bad"); stopTracks(); busy = false; };
        recorder.start(250);
        startedAt = Date.now();
        busy = false;
        recordBtn.classList.add("hidden");
        stopBtn.classList.remove("hidden");
        setStatus("Recording — speak naturally, then press Stop.", "ok");
        tick();
        timer = setInterval(tick, 200);
      } catch (e) {
        busy = false;
        stopTracks();
        recordBtn.classList.remove("hidden");
        stopBtn.classList.add("hidden");
        const name = e && e.name;
        const message = name === "NotAllowedError" || name === "SecurityError"
          ? "Microphone permission was denied. Allow it in Settings → Safari → Microphone, then try again."
          : name === "NotFoundError"
            ? "No microphone was found on this device."
            : "Could not start recording: " + (e && e.message ? e.message : "unknown error");
        setStatus(message, "bad");
      }
    }

    function tick() {
      if (closed) return;
      const seconds = Math.min(MAX_SECONDS, (Date.now() - startedAt) / 1000);
      time.textContent = fmtTime(seconds);
      if (seconds >= MAX_SECONDS) stop();
    }

    function stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (recorder && recorder.state === "recording") {
        setStatus("Stopping and preparing audio…");
        stopBtn.classList.add("hidden");
        recordBtn.classList.add("hidden");
        try { recorder.stop(); } catch (e) { stopTracks(); busy = false; }
      }
    }

    async function processChunks() {
      const blob = new Blob(chunks, { type: (recorder && recorder.mimeType) || "audio/mp4" });
      chunks = [];
      if (!blob.size) {
        busy = false;
        recordBtn.classList.remove("hidden");
        setStatus("No audio was recorded. Try again.", "bad");
        return;
      }
      busy = true;
      try {
        setStatus("Converting the recording…");
        const wav = await blobToWav(blob);
        if (wav.size > MAX_UPLOAD) throw new Error("The recording is too long. Keep it under 30 seconds.");
        if (closed) return;
        setStatus("Transcribing with DeepSeek…");
        const bytes = new Uint8Array(await wav.arrayBuffer());
        const asr = await postJson("/.netlify/functions/asr", { audio: toBase64(bytes), mime: "audio/wav" });
        if (closed) return;
        transcript.textContent = asr.text;
        transcript.classList.remove("hidden");
        setStatus("Checking grammar, vocabulary and task coverage…");
        const review = await postJson("/.netlify/functions/speak-review", {
          transcript: asr.text,
          prompt: opts.prompt || "",
          requiredWords: opts.required || [],
          targetLanguage: "Chinese",
          level: "HSK5",
          l1: "English",
          feedbackLanguage: "en"
        });
        if (closed) return;
        feedback.textContent = review.feedback;
        feedback.classList.remove("hidden");
        setStatus("Done. This is practice feedback, not a pronunciation score.", "ok");
        recordBtn.classList.add("hidden");
        retryBtn.classList.remove("hidden");
        const s = HY.store.state;
        s.speaking = s.speaking || [];
        s.speaking.push({
          lesson: opts.lesson || 0,
          date: U.today(),
          at: Date.now(),
          seconds: Math.round((Date.now() - startedAt) / 1000),
          transcript: asr.text,
          feedback: review.feedback
        });
        if (s.speaking.length > 200) s.speaking.shift();
        HY.store.save();
      } catch (e) {
        setStatus(e && e.message ? e.message : "Speaking practice failed. Try again.", "bad");
        recordBtn.classList.remove("hidden");
        retryBtn.classList.remove("hidden");
      } finally {
        busy = false;
      }
    }

    const body = el("div", { class: "speaking" },
      el("p", { class: "write-prompt" }, opts.prompt || "Answer the task aloud."),
      opts.required && opts.required.length ? el("div", { class: "required-row" },
        el("span", { class: "muted small" }, "Try to use:"),
        opts.required.map((w) => el("span", { class: "chip chip-jade" }, w, el("span", { class: "chip-pinyin" }, (HY.data.lookup(w) || {}).py || "")))) : null,
      C.notice("info", el("div", {}, el("strong", {}, "Speak, then read the transcript. "),
        "DeepSeek transcribes the audio and reviews grammar and vocabulary. It cannot score pronunciation or tones; a garbled transcript may be an ASR error, so record again if it looks wrong.")),
      opts.note ? C.notice("info", opts.note) : null,
      el("div", { class: "speaking-controls" }, recordBtn, stopBtn, retryBtn, time),
      status,
      transcript,
      feedback,
      el("p", { class: "muted tiny" }, "The app does not keep the recording. It sends the audio to DeepSeek for transcription and saves only the transcript and feedback locally. Keep the Netlify site private."));

    modal = C.modal({
      title: "Speaking practice",
      wide: true,
      body,
      actions: el("div", { class: "row gap" }, C.btn("Close", { kind: "ghost", onClick: () => modal.close() })),
      onClose: cleanup
    });
  };
})();
