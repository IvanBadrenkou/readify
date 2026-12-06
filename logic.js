// Readify: логика проверки чтения (порт из reading_check.py, режим «задание N минут»)

export const CFG = {
  bridgeGap: 5,        // сек: паузы короче этого не разрывают чтение
  minBlock: 3,         // мин. слов подряд, совпавших с текстом
  minOfftextWords: 8,  // сколько слов подряд не по тексту считаем посторонней речью
  maxPause: 20,        // сек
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

// Наибольшая общая подпоследовательность по «мягким» ключам.
// Возвращает массив пар [индекс_в_тексте, индекс_в_речи].
function lcsPairs(a, b) {
  const n = a.length, m = b.length;
  const w = m + 1;
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j]
        ? dp[(i + 1) * w + j + 1] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const pairs = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { pairs.push([i, j]); i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
    else j++;
  }
  return pairs;
}

// spoken: [{text, start, end}] (секунды)
// pageText: строка с текстом страниц (в порядке чтения)
export function analyze(pageText, spoken, cfg = CFG) {
  const pageWords = normalizeWords(pageText);
  const toks = [];
  for (const s of spoken) {
    for (const w of normalizeWords(s.text)) toks.push({ w, start: s.start, end: s.end });
  }
  const pageKeys = pageWords.map(softKey);
  const spKeys = toks.map((t) => softKey(t.w));

  const pairs = pageWords.length && toks.length ? lcsPairs(pageKeys, spKeys) : [];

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
  const inText = spKeys.filter((x) => vocab.has(x)).length;
  const precision = toks.length ? inText / toks.length : 0;

  // активные интервалы чтения
  const intervals = [];
  let words = 0;
  for (let i = 0; i < toks.length; i++) {
    if (!read[i]) continue;
    words++;
    const t = toks[i];
    const last = intervals[intervals.length - 1];
    if (last && t.start - last.end <= cfg.bridgeGap) last.end = Math.max(last.end, t.end);
    else intervals.push({ start: t.start, end: t.end });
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
  for (let q = 1; q < toks.length; q++) longestPause = Math.max(longestPause, toks[q].start - toks[q - 1].end);

  const speed = activeSec >= 20 ? words / (activeSec / 60) : null;
  return { pageWords: pageWords.length, spokenWords: toks.length, readWords: words,
           precision, activeSec, offSec, longestPause, speed, intervals };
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
