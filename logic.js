// Readify: логика проверки чтения (порт из reading_check.py, режим «задание N минут»)

export const CFG = {
  bridgeGap: 5,        // сек: паузы короче этого не разрывают чтение
  minBlock: 2,         // мин. слов подряд, совпавших с текстом
  minOfftextWords: 8,  // сколько слов подряд не по тексту считаем посторонней речью
  maxPause: 20,        // сек
  maxVadBridge: 60,    // сек: макс. провал распознавания, который закрываем по звуку речи
  maxWpm: 180,
  minPrecision: 0.6,
  maxOfftextSec: 20,
  targetGreen: 0.95,
  targetYellow: 0.5,
};

export function normalizeWords(text) {
  return (text || "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

export const softKey = (w) => w.slice(0, 5);

// расстояние Левенштейна
function lev(a, b) {
  const n = a.length, m = b.length;
  if (!n) return m; if (!m) return n;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur = [i];
    for (let j = 1; j <= m; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[m];
}

// «похожие» слова: тот же ключ из 5 букв, либо схожесть ≥ 0.7 (для слов от 4 букв)
export function similar(a, b) {
  if (a === b) return true;
  if (a.length >= 5 && b.length >= 5 && softKey(a) === softKey(b)) return true;
  if (a.length < 4 || b.length < 4) return false;
  return 1 - lev(a, b) / Math.max(a.length, b.length) >= 0.7;
}

// убираем зацикливание распознавания (одно и то же слово 4+ раза подряд)
function dropLoops(toks) {
  const out = [];
  let i = 0;
  while (i < toks.length) {
    let e = i;
    while (e + 1 < toks.length && toks[e + 1].w === toks[i].w) e++;
    if (e - i + 1 < 4) for (let q = i; q <= e; q++) out.push(toks[q]);
    i = e + 1;
  }
  return out;
}

// Наибольшая общая подпоследовательность по «мягким» ключам.
// Возвращает массив пар [индекс_в_тексте, индекс_в_речи].
function lcsPairs(a, b, eq = (x, y) => x === y) {
  const n = a.length, m = b.length;
  const w = m + 1;
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = eq(a[i], b[j])
        ? dp[(i + 1) * w + j + 1] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const pairs = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (eq(a[i], b[j])) { pairs.push([i, j]); i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
    else j++;
  }
  return pairs;
}

// spoken: [{text, start, end}] (секунды)
// pageText: строка с текстом страниц (в порядке чтения)
export function analyze(pageText, spoken, cfg = CFG, vad = null) {
  const pageWords = normalizeWords(pageText);
  let toks = [];
  for (const s of spoken) {
    for (const w of normalizeWords(s.text)) toks.push({ w, start: s.start, end: s.end });
  }
  toks = dropLoops(toks);
  const pageKeys = pageWords.map(softKey);
  const spKeys = toks.map((t) => softKey(t.w));

  const spWords = toks.map((t) => t.w);
  const pairs = pageWords.length && toks.length ? lcsPairs(pageWords, spWords, similar) : [];

  // блоки из ≥ minBlock подряд идущих совпадений (и в тексте, и в речи)
  const read = new Array(toks.length).fill(false);
  let k = 0;
  while (k < pairs.length) {
    let e = k;
    while (e + 1 < pairs.length && pairs[e + 1][0] === pairs[e][0] + 1 && pairs[e + 1][1] === pairs[e][1] + 1) e++;
    if (e - k + 1 >= cfg.minBlock) for (let q = k; q <= e; q++) read[pairs[q][1]] = true;
    k = e + 1;
  }

  // доля сказанных слов, которые вообще есть в тексте страниц
  const vocab = new Set(pageKeys);
  const pageSet = new Set(pageWords);
  const inText = spWords.filter((w, q) => pageSet.has(w) || vocab.has(spKeys[q])).length;
  const precision = toks.length ? inText / toks.length : 0;

  // активные интервалы чтения
  const intervals = [];
  let words = 0;
  for (let i = 0; i < toks.length; i++) {
    if (!read[i]) continue;
    words++;
    const t = toks[i];
    const last = intervals[intervals.length - 1];
    const gap = last ? t.start - last.end : 0;
    if (last && gap <= cfg.bridgeGap) last.end = Math.max(last.end, t.end);
    else if (last && vad && gap <= cfg.maxVadBridge && speechShare(vad, last.end, t.start) >= 0.6) {
      // распознавание «провалилось», но звук речи непрерывный, а до и после идёт чтение по тексту
      last.end = Math.max(last.end, t.end);
    } else intervals.push({ start: t.start, end: t.end });
  }
  const activeSec = intervals.reduce((s, x) => s + (x.end - x.start), 0);

  // речь не по тексту: серии слов, не вошедших в чтение
  let offSec = 0;
  let i = 0;
  while (i < toks.length) {
    if (read[i]) { i++; continue; }
    let e = i;
    while (e + 1 < toks.length && !read[e + 1]) e++;
    if (e - i + 1 >= cfg.minOfftextWords) {
      // если слова этой серии в основном есть в тексте — это плохо распознанное чтение, а не посторонняя речь
      let ov = 0;
      for (let q = i; q <= e; q++) if (vocab.has(spKeys[q])) ov++;
      if (ov / (e - i + 1) < 0.65) offSec += toks[e].end - toks[i].start;
    }
    i = e + 1;
  }

  // самая долгая пауза между словами
  let longestPause = 0;
  for (let q = 1; q < toks.length; q++) {
    const g = toks[q].start - toks[q - 1].end;
    if (g > cfg.bridgeGap && vad && speechShare(vad, toks[q - 1].end, toks[q].start) >= 0.6) continue; // речь была, просто не распознана
    longestPause = Math.max(longestPause, g);
  }

  const speed = activeSec >= 20 ? words / (activeSec / 60) : null;
  return { pageWords: pageWords.length, spokenWords: toks.length, readWords: words,
           precision, activeSec, offSec, longestPause, speed, intervals };
}

// доля кадров с речью в промежутке [a, b] сек; vad = {frameSec, flags:[bool]}
function speechShare(vad, a, b) {
  const i0 = Math.floor(a / vad.frameSec), i1 = Math.min(vad.flags.length - 1, Math.floor(b / vad.frameSec));
  let n = 0, k = 0;
  for (let i = i0; i <= i1; i++) { n++; if (vad.flags[i]) k++; }
  return n ? k / n : 0;
}

// простая «детекция речи» по громкости: кадры по 0.5 с
export function simpleVad(samples, rate = 16000, frameSec = 0.5) {
  const fl = Math.floor(rate * frameSec), n = Math.floor(samples.length / fl), rms = new Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0; for (let j = i * fl; j < (i + 1) * fl; j++) sum += samples[j] * samples[j];
    rms[i] = Math.sqrt(sum / fl);
  }
  const sorted = [...rms].sort((x, y) => x - y);
  const floor = sorted[Math.floor(n * 0.1)] || 0, loud = sorted[Math.floor(n * 0.9)] || 0;
  const thr = Math.max(floor * 2.5, loud * 0.2, 0.003);
  return { frameSec, flags: rms.map((r) => r > thr) };
}

export function fmtDur(sec) {
  sec = Math.round(sec);
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? `${m} min ${s} s` : `${s} s`;
}

// Вердикт по заданию
export function verdict(res, targetMin, cfg = CFG) {
  const ratio = res.activeSec / 60 / targetMin;
  let code = ratio >= cfg.targetGreen ? "green" : ratio >= cfg.targetYellow ? "yellow" : "red";
  const reasons = [];
  if (res.precision < cfg.minPrecision) reasons.push(`mało słów z tekstu stron (${Math.round(res.precision * 100)}%)`);
  if (res.speed && res.speed > cfg.maxWpm) reasons.push("podejrzanie wysokie tempo, warto odsłuchać nagranie");
  if (res.offSec >= cfg.maxOfftextSec) reasons.push(`ok. ${Math.round(res.offSec)} s mowy spoza tekstu (niezaliczone)`);
  if (res.longestPause > cfg.maxPause) reasons.push(`najdłuższa przerwa ${Math.round(res.longestPause)} s (niezaliczona)`);
  if (reasons.length && code === "green") code = "yellow";
  return { code, ratio, reasons };
}
