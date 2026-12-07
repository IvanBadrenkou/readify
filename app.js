import { analyze, verdict, fmtDur, simpleVad, CFG } from "./logic.js";

const $ = (id) => document.getElementById(id);
const TRANSFORMERS = "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2";
const TESSERACT = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";

// ---------- хранилище в телефоне (чтобы перезагрузка страницы ничего не стирала) ----------
const idb = {
  db: null,
  async open() {
    if (this.db) return this.db;
    this.db = await new Promise((res, rej) => {
      const r = indexedDB.open("readify", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    return this.db;
  },
  async get(k) { try { const db = await this.open(); return await new Promise((res) => { const q = db.transaction("kv").objectStore("kv").get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); } catch { return undefined; } },
  async set(k, v) { try { const db = await this.open(); await new Promise((res) => { const t = db.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = res; t.onerror = res; }); } catch {} },
  async del(k) { try { const db = await this.open(); await new Promise((res) => { const t = db.transaction("kv", "readwrite"); t.objectStore("kv").delete(k); t.oncomplete = res; t.onerror = res; }); } catch {} },
};

const state = { photos: [], audio: null /* Float32Array 16k */, audioSec: 0, asr: null, asrName: "", rec: null };

// ---------- запоминание настроек ----------
try {
  $("child").value = localStorage.getItem("rf_child") || "";
  $("target").value = localStorage.getItem("rf_target") || "10";
  $("model").value = "Xenova/whisper-base"; try { const m = localStorage.getItem("rf_model"); if (m) $("model").value = m; } catch {}
} catch {}
const save = () => { try {
  localStorage.setItem("rf_child", $("child").value);
  localStorage.setItem("rf_target", $("target").value);
  localStorage.setItem("rf_model", $("model").value);
} catch {} };
["child", "target", "model"].forEach((i) => $(i).addEventListener("change", save));

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = src; s.onload = res; s.onerror = () => rej(new Error("Nie udało się pobrać biblioteki. Sprawdź internet."));
    document.head.appendChild(s);
  });
}

// ---------- 2. фото и OCR ----------
$("addPhoto").onclick = () => $("photos").click();
$("photos").onchange = (e) => {
  for (const f of e.target.files) state.photos.push(f);
  e.target.value = "";
  const box = $("thumbs"); box.innerHTML = "";
  state.photos.forEach((f) => { const im = new Image(); im.src = URL.createObjectURL(f); box.appendChild(im); });
  $("runOcr").disabled = !state.photos.length;
};

async function prepCanvas(file) {
  const bmp = await createImageBitmap(file);
  const maxSide = 2200;
  const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  const g = c.getContext("2d");
  g.drawImage(bmp, 0, 0, c.width, c.height);
  // серый + мягкая нормализация контраста
  const d = g.getImageData(0, 0, c.width, c.height), p = d.data;
  let lo = 255, hi = 0;
  for (let i = 0; i < p.length; i += 4) {
    const v = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
    p[i] = p[i + 1] = p[i + 2] = v; if (v < lo) lo = v; if (v > hi) hi = v;
  }
  const span = Math.max(1, hi - lo);
  for (let i = 0; i < p.length; i += 4) { const v = ((p[i] - lo) / span) * 255; p[i] = p[i + 1] = p[i + 2] = v; }
  g.putImageData(d, 0, 0);
  return c;
}

$("runOcr").onclick = async () => {
  $("runOcr").disabled = true;
  const st = $("ocrStatus");
  try {
    st.textContent = "Ładuję rozpoznawanie tekstu…";
    if (!window.Tesseract) await loadScript(TESSERACT);
    const worker = await window.Tesseract.createWorker("pol", 1, {
      logger: (m) => { if (m.status === "recognizing text") st.textContent = `Czytam stronę ${cur}/${state.photos.length}: ${Math.round(m.progress * 100)}%`; },
    });
    let cur = 0, text = "";
    for (const f of state.photos) {
      cur++;
      const c = await prepCanvas(f);
      const r = await worker.recognize(c);
      text += r.data.text + "\n";
    }
    await worker.terminate();
    $("pageText").value = text.trim();
    idb.set("pageText", $("pageText").value);
    $("ocrBox").hidden = false; $("ocrBox").open = true;
    const n = text.split(/\s+/).filter(Boolean).length;
    st.textContent = `Rozpoznano ok. ${n} słów. Jeśli tekst jest bardzo zniekształcony, zrób zdjęcia ponownie.`;
    $("rec").disabled = false; $("s-run").hidden = false;
  } catch (e) { st.textContent = "Błąd: " + e.message; }
  $("runOcr").disabled = false;
};

$("pageText").addEventListener("input", () => idb.set("pageText", $("pageText").value));

// ---------- 3. запись ----------
let tmr = null, t0 = 0;
function tick() { const s = Math.floor((Date.now() - t0) / 1000); $("timer").textContent = String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0"); }

async function decodeTo16k(arrayBuf) {
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  const buf = await ac.decodeAudioData(arrayBuf.slice(0));
  ac.close();
  const off = new OfflineAudioContext(1, Math.ceil(buf.duration * 16000), 16000);
  const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
  const out = await off.startRendering();
  return out.getChannelData(0);
}

$("rec").onclick = async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
    const chunks = [];
    const mr = new MediaRecorder(stream);
    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    mr.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      clearInterval(tmr);
      $("recStatus").textContent = "Przetwarzam nagranie…";
      try {
        const blob = new Blob(chunks, { type: mr.mimeType });
        state.audio = await decodeTo16k(await blob.arrayBuffer());
        state.audioSec = state.audio.length / 16000;
        idb.set("audio", state.audio); idb.del("partial");
        $("recStatus").textContent = `Nagranie gotowe: ${fmtDur(state.audioSec)}. Przejdź do sprawdzenia.`;
        $("s-run").hidden = false;
      } catch (e) { $("recStatus").textContent = "Nie udało się odczytać nagrania: " + e.message; }
    };
    mr.start(); state.rec = mr; t0 = Date.now(); tmr = setInterval(tick, 500);
    $("rec").hidden = true; $("stop").hidden = false; $("recStatus").textContent = "Nagrywam. Czytaj na głos z książki.";
  } catch (e) { $("recStatus").textContent = "Brak dostępu do mikrofonu: " + e.message; }
};
$("stop").onclick = () => { state.rec && state.rec.state !== "inactive" && state.rec.stop(); $("stop").hidden = true; $("rec").hidden = false; };

$("file").onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  $("recStatus").textContent = "Przetwarzam plik…";
  try {
    state.audio = await decodeTo16k(await f.arrayBuffer());
    state.audioSec = state.audio.length / 16000;
    idb.set("audio", state.audio); idb.del("partial");
    $("recStatus").textContent = `Plik gotowy: ${fmtDur(state.audioSec)}.`;
    $("s-run").hidden = false;
  } catch (er) { $("recStatus").textContent = "Nie udało się odczytać pliku: " + er.message + " (spróbuj nagrać w aplikacji)"; }
};

// ---------- 4. проверка ----------
async function getAsr(modelName, onProg) {
  if (state.asr && state.asrName === modelName) return state.asr;
  const T = await import(TRANSFORMERS);
  T.env.allowLocalModels = false;
  state.asr = await T.pipeline("automatic-speech-recognition", modelName, {
    progress_callback: (p) => { if (p.status === "progress") onProg(p); },
  });
  state.asrName = modelName;
  return state.asr;
}

$("check").onclick = async () => {
  const st = $("chkStatus"), bar = $("pbar");
  const pageText = $("pageText").value.trim();
  if (!pageText) { st.textContent = "Najpierw rozpoznaj tekst stron (krok 2)."; return; }
  if (!state.audio) { st.textContent = "Najpierw nagraj czytanie (krok 3)."; return; }
  $("check").disabled = true;
  await idb.set("autorun", true);
  try {
    st.textContent = "Pobieram model rozpoznawania mowy (tylko za pierwszym razem)…";
    const asr = await getAsr($("model").value, (p) => { bar.style.width = Math.round(p.progress) + "%"; st.textContent = `Pobieram model: ${Math.round(p.progress)}%`; });
    bar.style.width = "0%";
    st.textContent = "Rozpoznaję mowę… To może potrwać kilka minut. Nie zamykaj strony.";
    const t1 = Date.now();
    // кусками по 30 с; после каждого куска результат сохраняется, поэтому после сбоя можно продолжить
    const CH = 30 * 16000;
    const total = Math.ceil(state.audio.length / CH);
    let part = (await idb.get("partial")) || { done: 0, spoken: [], text: "" };
    if (part.done >= total) part = { done: 0, spoken: [], text: "" };
    for (let c = part.done; c < total; c++) {
      st.textContent = `Rozpoznaję mowę: fragment ${c + 1} z ${total}. Nie zamykaj strony.`;
      bar.style.width = Math.round((c / total) * 100) + "%";
      const slice = state.audio.slice(c * CH, Math.min((c + 1) * CH, state.audio.length));
      const out = await asr(slice, { language: "polish", task: "transcribe", return_timestamps: "word", no_repeat_ngram_size: 4 });
      const off = c * 30;
      for (const w of out.chunks || []) {
        const a = w.timestamp[0] ?? 0, b = w.timestamp[1] ?? a;
        part.spoken.push({ text: w.text, start: a + off, end: b + off });
      }
      part.text += " " + (out.text || "");
      part.done = c + 1;
      await idb.set("partial", part);
      if (part.done < total && (part.done % 2 === 0 || /small/.test($("model").value))) {
        // освобождаем память Safari: перезагружаем страницу, обработка продолжится сама
        await idb.set("autorun", true);
        st.textContent = "Odświeżam stronę, by zwolnić pamięć… Za chwilę obróbka ruszy sama.";
        location.reload();
        return;
      }
    }
    bar.style.width = "100%";
    st.textContent = `Gotowe (${Math.round((Date.now() - t1) / 1000)} s).`;
    idb.del("autorun");
    show(pageText, part.spoken, part.text);
    idb.del("partial");
  } catch (e) { idb.del("autorun"); st.textContent = "Błąd: " + e.message; }
  $("check").disabled = false;
};

const EMO = { green: "✅", yellow: "🟡", red: "❌" };
const TITLE = { green: "Zadanie wykonane", yellow: "Zadanie wykonane częściowo", red: "Zadanie niewykonane" };
let lastRow = null;

function show(pageText, spoken, fullText) {
  const target = Math.max(1, Number($("target").value) || 10);
  const child = $("child").value.trim() || "Dziecko";
  const res = analyze(pageText, spoken, CFG, state.audio ? simpleVad(state.audio) : null);
  const v = verdict(res, target);
  const counted = res.activeSec;
  const lines = [`Zadanie: ${target} min czytania. Zaliczono: ${fmtDur(counted)} (${Math.round(v.ratio * 100)}%).`];
  if (v.reasons.length) lines.push("Uwagi: " + v.reasons.join("; ") + ".");
  if (v.code === "green") lines.push("Można odblokować dostęp.");
  const left = Math.max(0, target - counted / 60);
  const kid = v.code === "green" ? `Brawo! Przeczytał(a)ś ${fmtDur(counted)}, zadanie wykonane.`
    : v.code === "yellow" && v.ratio >= 0.95 ? "Czas się zgadza, ale w nagraniu były przerwy lub dźwięki spoza tekstu. Spróbuj czytać bez rozpraszania."
    : v.code === "yellow" ? `Zaliczono ${fmtDur(counted)} z ${target} min. Zostało ok. ${left.toFixed(1)} min.`
    : "Na razie prawie nic nie zaliczono. Czytaj głośno i wyraźnie, dokładnie z tekstu strony.";
  $("vTitle").textContent = `${EMO[v.code]} ${child}: ${TITLE[v.code]}`;
  $("vTitle").className = "verdict " + v.code;
  $("vBody").textContent = lines.join("\n");
  $("kid").textContent = kid;
  $("tech").textContent = [
    `Słów na stronach: ${res.pageWords}, w nagraniu: ${res.spokenWords}`,
    `Słów przeczytanych zgodnie z tekstem: ${res.readWords}`,
    `Udział słów z tekstu: ${Math.round(res.precision * 100)}%`,
    `Czas czytania: ${fmtDur(res.activeSec)} z ${fmtDur(state.audioSec)} nagrania`,
    `Mowa spoza tekstu: ${Math.round(res.offSec)} s, najdłuższa przerwa: ${Math.round(res.longestPause)} s`,
    res.speed ? `Tempo: ok. ${Math.round(res.speed)} słów/min (informacyjnie)` : "Tempo: za mało danych",
    "", "Rozpoznana mowa:", fullText.trim(),
  ].join("\n");
  $("s-res").hidden = false; $("s-res").scrollIntoView({ behavior: "smooth" });

  lastRow = [new Date().toISOString(), child, target, state.audioSec.toFixed(0), res.pageWords, res.spokenWords, res.readWords,
    res.precision.toFixed(2), res.activeSec.toFixed(0), res.offSec.toFixed(0), res.longestPause.toFixed(0), v.code, Math.round(v.ratio * 100), $("model").value];
  try {
    const log = JSON.parse(localStorage.getItem("rf_log") || "[]"); log.push(lastRow);
    localStorage.setItem("rf_log", JSON.stringify(log));
  } catch {}
}

$("exportCsv").onclick = () => {
  let log = []; try { log = JSON.parse(localStorage.getItem("rf_log") || "[]"); } catch {}
  const head = ["data", "dziecko", "zadanie_min", "nagranie_s", "slow_na_stronach", "slow_w_nagraniu", "slow_przeczytane", "udzial_z_tekstu", "czas_czytania_s", "mowa_spoza_tekstu_s", "najdluzsza_przerwa_s", "wynik", "wykonanie_proc", "model"];
  const csv = "﻿" + [head, ...log].map((r) => r.join(";")).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = "readify_dziennik.csv"; a.click();
};

// ---------- восстановление после перезагрузки страницы ----------
(async () => {
  const [text, audio, partial] = await Promise.all([idb.get("pageText"), idb.get("audio"), idb.get("partial")]);
  if (text) { $("pageText").value = text; $("ocrBox").hidden = false; $("rec").disabled = false; $("s-run").hidden = false; }
  if (audio && audio.length) {
    state.audio = audio; state.audioSec = audio.length / 16000; $("s-run").hidden = false;
    $("recStatus").textContent = `Przywrócono zapisane nagranie: ${fmtDur(state.audioSec)}.`;
    if (partial && partial.done) $("chkStatus").textContent = `Przywrócono postęp: gotowe ${partial.done} fragmentów. Naciśnij „Sprawdź czytanie”, aby kontynuować.`;
    else if (text) $("chkStatus").textContent = "Dane przywrócone. Naciśnij „Sprawdź czytanie”.";
    if (partial && partial.done && (await idb.get("autorun"))) {
      const last = await idb.get("lastDone"), tries = (await idb.get("tries")) || 0;
      if (last === partial.done && tries >= 3) { await idb.del("autorun"); $("chkStatus").textContent = "Obróbka zatrzymała się. Naciśnij „Sprawdź czytanie”."; }
      else { await idb.set("tries", last === partial.done ? tries + 1 : 0); await idb.set("lastDone", partial.done); setTimeout(() => $("check").click(), 800); }
    }
  }
})();
