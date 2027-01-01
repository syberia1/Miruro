// Side-subtitle helpers for anime soft-subs (Miruro).
// This player (Arkiv/Kino) only positions carteles correctly with native ASS.
// Tagged SRT and VTT line/position settings are ignored → everything stacks in the center.
// Policy: keep ASS as format "ass"; convert VTT/SRT into an ASS script so the same renderer is used.

import { logger } from "../core/logger.js";

export const MAX_TEXT_BYTES = 2000000;
const FETCH_TIMEOUT_MS = 6000;
const BAND_RANK = { top: 0, middle: 1, bottom: 2 };
const TOP_ROW_SLOTS = [6, 14, 22, 30];

function utf8Length(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

/** "vtt" | "srt" | "ass" | null, from the file's own text. */
export function sniffSubtitle(text) {
  const head = String(text || "").replace(/^\uFEFF/, "").slice(0, 4096);
  if (/^\s*WEBVTT/.test(head)) return "vtt";
  if (/\[Script Info\]/i.test(head) || /\[Events\]/i.test(text) || /^Dialogue:/m.test(head)) return "ass";
  if (/^\s*\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/m.test(head)) return "srt";
  return null;
}

function assTime(t) {
  const m = /^\s*(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?\s*$/.exec(t);
  if (!m) return null;
  const frac = (m[4] || "0").padEnd(3, "0").slice(0, 3);
  return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +frac;
}

function srtTime(t) {
  const m = /^\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*$/.exec(t);
  if (!m) return null;
  const frac = (m[4] || "0").padEnd(3, "0").slice(0, 3);
  return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +frac;
}

function vttTime(ms) {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  const p = (n, w) => String(n).padStart(w, "0");
  return `${p(h, 2)}:${p(m, 2)}:${p(s, 2)}.${p(r, 3)}`;
}

// Legacy SSA alignment (1-3 bottom, 5-7 top, 9-11 middle) -> ASS numpad alignment (1-9).
function ssaToNumpadAlignment(a) {
  switch (a) {
    case 1:
    case 2:
    case 3:
      return a;
    case 5:
    case 6:
    case 7:
      return a + 2; // 5->7, 6->8, 7->9 (top)
    case 9:
    case 10:
    case 11:
      return a - 5; // 9->4, 10->5, 11->6 (middle)
    default:
      return 2;
  }
}

/**
 * Cleans ASS text while properly skipping only vector drawing segments (`{\p1}...{\p0}`)
 * rather than leaving literal braces or dropping unrelated non-drawing fragments.
 */
function cleanAssText(raw) {
  const src = String(raw || "");
  let out = "";
  let pos = 0;
  let drawing = false;

  while (pos < src.length) {
    const open = src.indexOf("{", pos);
    if (open === -1) {
      if (!drawing) out += src.slice(pos);
      break;
    }
    if (!drawing && open > pos) {
      out += src.slice(pos, open);
    }
    const close = src.indexOf("}", open + 1);
    if (close === -1) {
      if (!drawing) out += src.slice(open);
      break;
    }
    const tagBlock = src.slice(open + 1, close);
    const pMatch = /\\p(\d+)/.exec(tagBlock);
    if (pMatch) {
      drawing = Number(pMatch[1]) > 0;
    }
    pos = close + 1;
  }

  let t = out
    .replace(/\\N/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\h/g, " ");
  t = t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return t
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join("\n");
}

function extractTagPlacement(raw) {
  const src = String(raw || "");
  let an = null;
  let pos = null;

  const blockRe = /\{([^}]*)\}/g;
  let m;
  while ((m = blockRe.exec(src)) !== null) {
    const block = m[1];
    if (an === null) {
      const anMatch = /\\an([1-9])/.exec(block);
      if (anMatch) {
        an = Number(anMatch[1]);
      } else {
        const aMatch = /(?:^|[^a-zA-Z])\\a(\d{1,2})(?!\d)/.exec(block);
        if (aMatch) {
          an = ssaToNumpadAlignment(Number(aMatch[1]));
        }
      }
    }
    if (pos === null) {
      const posMatch = /\\(?:pos|move)\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)/.exec(block);
      if (posMatch) {
        pos = { x: Number(posMatch[1]), y: Number(posMatch[2]) };
      }
    }
  }

  return { an, pos };
}

function resolveCuePlacement(rawText, styleInfo, eventMarginV, resX, resY, styleName) {
  const { an: tagAn, pos } = extractTagPlacement(rawText);
  let an = tagAn !== null ? tagAn : styleInfo?.alignment ?? 2;
  const marginV = Number.isFinite(eventMarginV) && eventMarginV > 0 ? eventMarginV : styleInfo?.marginV ?? 0;

  // Anime style-name hints (common in fansub ASS)
  const sn = String(styleName || "").toLowerCase();
  if (tagAn === null && !pos) {
    if (/(^|[^a-z])(sign|signs|caption|captions|title|titles|top|nota|cartel|screen|op|ed|song|karaoke|credits?)([^a-z]|$)/i.test(sn)) {
      an = 8; // top-center
    } else if (/(^|[^a-z])(middle|centertext|note)([^a-z]|$)/i.test(sn)) {
      an = 5;
    }
  }

  const col = ((an - 1) % 3) + 1; // 1=left, 2=center, 3=right
  let hAlign = col === 1 ? "start" : col === 3 ? "end" : "center";
  let posPct = col === 1 ? 10 : col === 3 ? 90 : 50;
  let band = "bottom";
  // Prefer integer snap-to-lines for ExoPlayer / Android WebVTT (percentages are often ignored).
  // line:0 = top row, higher = lower on screen; negative = from bottom.
  let line = null;
  let customPos = false;

  if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
    const effX = pos.x > resX ? (pos.x > 1280 ? 1920 : pos.x > 640 ? 1280 : Math.ceil(pos.x)) : Math.max(resX, 1);
    const effY = pos.y > resY ? (pos.y > 720 ? 1080 : pos.y > 480 ? 720 : Math.ceil(pos.y)) : Math.max(resY, 1);
    const xRatio = pos.x / effX;
    const yRatio = pos.y / effY;

    posPct = clamp(Math.round(xRatio * 100), 5, 95);
    customPos = true;

    if (yRatio <= 0.35) {
      band = "top";
      // Map y to rows 0..3 at the top
      line = clamp(Math.round(yRatio * 10), 0, 3);
    } else if (yRatio < 0.62) {
      band = "middle";
      line = clamp(Math.round(yRatio * 12), 4, 8);
    } else {
      band = "bottom";
      // Keep near-bottom \pos as bottom unless clearly off-center horizontally
      line = null;
      if (Math.abs(posPct - 50) <= 12 && hAlign === "center") {
        customPos = false;
      }
    }
  } else if (an >= 7 && an <= 9) {
    band = "top";
    line = 0;
  } else if (an >= 4 && an <= 6) {
    band = "middle";
    line = 6;
  } else if (resY > 0 && marginV >= resY * 0.50) {
    const yRatio = clamp(1 - marginV / resY, 0.05, 0.62);
    if (yRatio <= 0.38) {
      band = "top";
      line = clamp(Math.round(yRatio * 10), 0, 3);
    } else {
      band = "middle";
      line = clamp(Math.round(yRatio * 12), 4, 8);
    }
  } else {
    band = "bottom";
    line = null; // player default = bottom
  }

  // Force left/right top alignments to stay top even without \pos
  if (an >= 7 && an <= 9) {
    band = "top";
    if (line === null) line = 0;
  }

  return { band, line, hAlign, posPct, customPos };
}

function finalizeCuesToVtt(rawCues) {
  if (!rawCues.length) return "";

  rawCues.sort(
    (a, b) =>
      a.start - b.start ||
      BAND_RANK[a.band] - BAND_RANK[b.band] ||
      (a.layer || 0) - (b.layer || 0) ||
      a.end - b.end ||
      a.n - b.n,
  );

  // Pass 1: Collapse duplicate layers (border/shadow clones, per-frame animated signs)
  // only when same text + same band + same align within 60ms.
  const deduped = [];
  for (const cue of rawCues) {
    let merged = false;
    for (let i = deduped.length - 1; i >= 0; i--) {
      const prev = deduped[i];
      if (prev.end < cue.start - 60) break;
      if (
        prev.band === cue.band &&
        prev.text === cue.text &&
        prev.hAlign === cue.hAlign &&
        prev.line === cue.line
      ) {
        prev.end = Math.max(prev.end, cue.end);
        merged = true;
        break;
      }
    }
    if (!merged) deduped.push({ ...cue });
  }

  // Pass 2: Merge simultaneous cues ONLY in the same band + align + line + near-identical window.
  // Never merge top signs into bottom dialogue.
  const grouped = [];
  for (const cue of deduped) {
    let combined = false;
    for (let i = grouped.length - 1; i >= 0; i--) {
      const prev = grouped[i];
      if (prev.start < cue.start - 40) break;
      if (
        prev.band === cue.band &&
        prev.hAlign === cue.hAlign &&
        prev.line === cue.line &&
        Math.abs(prev.start - cue.start) <= 40 &&
        Math.abs(prev.end - cue.end) <= 40
      ) {
        const existingLines = prev.text.split("\n");
        const incomingLines = cue.text.split("\n");
        const missing = incomingLines.filter((line) => !existingLines.includes(line));
        if (missing.length > 0) {
          prev.text = `${prev.text}\n${missing.join("\n")}`;
        }
        prev.end = Math.max(prev.end, cue.end);
        combined = true;
        break;
      }
    }
    if (!combined) grouped.push({ ...cue });
  }

  // Pass 3: Stack concurrent top signs on distinct rows (0,1,2,3) so they do not overlap.
  const TOP_ROWS = [0, 1, 2, 3];
  const activeTop = [];
  for (const cue of grouped) {
    if (cue.band !== "top") continue;
    for (let i = activeTop.length - 1; i >= 0; i--) {
      if (activeTop[i].end <= cue.start) activeTop.splice(i, 1);
    }
    const desired = cue.line ?? 0;
    const taken = new Set(activeTop.map((t) => t.line));
    if (taken.has(desired)) {
      const free = TOP_ROWS.find((row) => !taken.has(row));
      if (free !== undefined) cue.line = free;
    } else {
      cue.line = desired;
    }
    activeTop.push({ end: cue.end, line: cue.line ?? 0 });
  }

  // Pass 4: Stack concurrent middle-band cues
  const MID_ROWS = [5, 6, 7, 8];
  const activeMid = [];
  for (const cue of grouped) {
    if (cue.band !== "middle") continue;
    for (let i = activeMid.length - 1; i >= 0; i--) {
      if (activeMid[i].end <= cue.start) activeMid.splice(i, 1);
    }
    const desired = cue.line ?? 6;
    const taken = new Set(activeMid.map((t) => t.line));
    if (taken.has(desired)) {
      const free = MID_ROWS.find((row) => !taken.has(row));
      if (free !== undefined) cue.line = free;
    } else {
      cue.line = desired;
    }
    activeMid.push({ end: cue.end, line: cue.line ?? 6 });
  }

  const out = ["WEBVTT", "Kind: captions", ""];
  for (const c of grouped) {
    const settings = [];
    // Integer line values: widely respected by ExoPlayer (percent line: often ignored → everything at bottom).
    if (c.band === "top") {
      settings.push(`line:${c.line ?? 0}`);
      settings.push(`position:${c.posPct ?? 50}%`);
      settings.push(`align:${c.hAlign || "center"}`);
    } else if (c.band === "middle") {
      settings.push(`line:${c.line ?? 6}`);
      settings.push(`position:${c.posPct ?? 50}%`);
      settings.push(`align:${c.hAlign || "center"}`);
    } else {
      // bottom dialogue: only emit horizontal placement when off-center
      if (c.customPos || (c.hAlign && c.hAlign !== "center")) {
        settings.push(`position:${c.posPct ?? 50}%`);
        settings.push(`align:${c.hAlign || "center"}`);
      }
    }
    const timing = `${vttTime(c.start)} --> ${vttTime(c.end)}${settings.length ? ` ${settings.join(" ")}` : ""}`;
    out.push(timing, c.text, "");
  }
  return grouped.length ? out.join("\n") : "";
}

/**
 * Converts an ASS/SSA script to WebVTT text while preserving top/middle/bottom placement
 * (`\an8`, `\pos`, `[V4+ Styles]` Alignment/MarginV), deduplicating animated/layered frames,
 * and maintaining strict cue order and separation.
 */
export function assToVtt(ass) {
  const lines = String(ass || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  let section = "";
  let playResX = 384;
  let playResY = 288;
  let styleFields = [
    "name", "fontname", "fontsize", "primarycolour", "secondarycolour", "outlinecolour", "backcolour",
    "bold", "italic", "underline", "strikeout", "scalex", "scaley", "spacing", "angle", "borderstyle",
    "outline", "shadow", "alignment", "marginl", "marginr", "marginv", "encoding",
  ];
  let eventFields = ["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"];
  const styles = new Map();
  const cues = [];

  for (const line of lines) {
    const sec = /^\s*\[(.+)\]\s*$/.exec(line);
    if (sec) {
      section = sec[1].trim().toLowerCase();
      continue;
    }

    if (section === "script info") {
      const mX = /^PlayResX\s*:\s*(\d+(?:\.\d+)?)/i.exec(line);
      if (mX && Number(mX[1]) > 0) playResX = Number(mX[1]);
      const mY = /^PlayResY\s*:\s*(\d+(?:\.\d+)?)/i.exec(line);
      if (mY && Number(mY[1]) > 0) playResY = Number(mY[1]);
      continue;
    }

    if (section === "v4+ styles" || section === "v4 styles") {
      if (/^Format:/i.test(line)) {
        styleFields = line.slice(line.indexOf(":") + 1).split(",").map((f) => f.trim().toLowerCase());
        continue;
      }
      if (/^Style:/i.test(line)) {
        const parts = line.slice(line.indexOf(":") + 1).split(",");
        if (parts.length < styleFields.length) continue;
        const getS = (name) => {
          const idx = styleFields.indexOf(name);
          return idx >= 0 ? (parts[idx] || "").trim() : "";
        };
        const rawName = getS("name").toLowerCase();
        if (!rawName) continue;
        const rawAlign = Number(getS("alignment"));
        const alignment = section === "v4 styles"
          ? ssaToNumpadAlignment(rawAlign || 2)
          : rawAlign >= 1 && rawAlign <= 9 ? rawAlign : 2;
        const marginV = Number(getS("marginv")) || 0;
        const info = { alignment, marginV };
        styles.set(rawName, info);
        if (rawName.startsWith("*")) styles.set(rawName.slice(1), info);
      }
      continue;
    }

    if (section !== "events") continue;
    if (/^Format:/i.test(line)) {
      eventFields = line.slice(line.indexOf(":") + 1).split(",").map((f) => f.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue:/i.test(line)) continue;
    const body = line.slice(line.indexOf(":") + 1);
    const parts = [];
    let rest = body;
    for (let i = 0; i < eventFields.length - 1; i++) {
      const c = rest.indexOf(",");
      if (c === -1) break;
      parts.push(rest.slice(0, c));
      rest = rest.slice(c + 1);
    }
    parts.push(rest);
    if (parts.length !== eventFields.length) continue;
    const get = (name) => {
      const idx = eventFields.indexOf(name);
      return idx >= 0 ? parts[idx] : "";
    };

    const start = assTime(get("start") || "");
    const end = assTime(get("end") || "");
    if (start === null || end === null || end <= start) continue;

    const rawText = get("text") || "";
    const text = cleanAssText(rawText);
    if (!text) continue;

    const styleKey = (get("style") || "default").trim().toLowerCase();
    const styleInfo = styles.get(styleKey) || styles.get(styleKey.replace(/^\*/, "")) || null;
    const eventMarginV = Number(get("marginv")) || 0;
    const layer = Number(get("layer")) || 0;
    const placement = resolveCuePlacement(rawText, styleInfo, eventMarginV, playResX, playResY, styleKey);

    cues.push({
      start,
      end,
      text,
      layer,
      n: cues.length,
      ...placement,
    });
  }

  return finalizeCuesToVtt(cues);
}

/**
 * Converts an SRT containing inline ASS override tags (`{\an8}`, `{\pos(...)}`, `\N`) into
 * clean, properly positioned WebVTT so top captions do not print literal tags or fall to bottom.
 */
function convertTaggedSrtToVtt(srt) {
  const blocks = String(srt || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split("\n");
    if (lines.length < 2) continue;
    let tIdx = 0;
    if (/^\s*\d+\s*$/.test(lines[0])) tIdx = 1;
    const timeLine = lines[tIdx] || "";
    const m = /^\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.]\d{1,3})/.exec(timeLine);
    if (!m) continue;
    const start = srtTime(m[1]);
    const end = srtTime(m[2]);
    if (start === null || end === null || end <= start) continue;
    const rawText = lines.slice(tIdx + 1).join("\n");
    const text = cleanAssText(rawText);
    if (!text) continue;
    const placement = resolveCuePlacement(rawText, null, 0, 1920, 1080);
    cues.push({
      start,
      end,
      text,
      layer: 0,
      n: cues.length,
      ...placement,
    });
  }

  return finalizeCuesToVtt(cues);
}

/** Whether this Kino plays a subtitle given as inline `text` (apiVersion 25, from our enhancements). */
export function inlineSubtitlesSupported() {
  try {
    if (typeof kino === "undefined") return false;
    if (typeof kino.pluginApiVersion === "number") return kino.pluginApiVersion >= 25;
    return typeof kino.apiVersion === "number" && kino.apiVersion >= 25;
  } catch {
    return false;
  }
}

function declaredFormat(sub) {
  const f = String(sub?.format || "").toLowerCase();
  const ext = String(sub?.url || "").split("?")[0].split("#")[0].toLowerCase();
  if (f === "ass" || f === "ssa" || ext.endsWith(".ass") || ext.endsWith(".ssa")) return "ass";
  if ((f === "srt" || f === "") && ext.endsWith(".srt")) return "srt";
  if ((f === "vtt" || f === "") && ext.endsWith(".vtt")) return "vtt";
  return null;
}

function srtTimeFromMs(ms) {
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  const p = (n, w) => String(n).padStart(w, "0");
  return `${p(h, 2)}:${p(m, 2)}:${p(s, 2)},${p(r, 3)}`;
}

/**
 * ASS → SRT keeping placement/style overrides inside the cue text:
 *   {\an8}, {\pos(x,y)}, {\fs}, {\c&H...&}, bold/italic, etc.
 * Many anime players (libass-based) still honour those tags in "SRT" lines.
 * Style Alignment / MarginV is re-applied as {\an} when the line has no override.
 */
export function assToSrt(ass) {
  const lines = String(ass || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  let section = "";
  let eventFields = [];
  let styleFields = [];
  const styles = new Map();
  const cues = [];

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^\[/.test(t)) {
      section = t.replace(/[\[\]]/g, "").toLowerCase();
      continue;
    }
    if (section === "v4+ styles" || section === "v4 styles") {
      if (/^Format:/i.test(t)) {
        styleFields = t.slice(t.indexOf(":") + 1).split(",").map((f) => f.trim().toLowerCase());
        continue;
      }
      if (/^Style:/i.test(t)) {
        const parts = t.slice(t.indexOf(":") + 1).split(",");
        const getS = (name) => {
          const idx = styleFields.indexOf(name);
          return idx >= 0 ? (parts[idx] || "").trim() : "";
        };
        const rawName = getS("name").toLowerCase();
        if (!rawName) continue;
        const rawAlign = Number(getS("alignment"));
        const alignment =
          section === "v4 styles"
            ? ssaToNumpadAlignment(rawAlign || 2)
            : rawAlign >= 1 && rawAlign <= 9
              ? rawAlign
              : 2;
        const info = {
          alignment,
          marginV: Number(getS("marginv")) || 0,
          font: getS("fontname") || "",
          size: getS("fontsize") || "",
          primary: getS("primarycolour") || "",
          outline: getS("outlinecolour") || "",
          bold: getS("bold") === "-1" || getS("bold") === "1",
          italic: getS("italic") === "-1" || getS("italic") === "1",
        };
        styles.set(rawName, info);
        if (rawName.startsWith("*")) styles.set(rawName.slice(1), info);
      }
      continue;
    }
    if (section !== "events") continue;
    if (/^Format:/i.test(t)) {
      eventFields = t.slice(t.indexOf(":") + 1).split(",").map((f) => f.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue:/i.test(t)) continue;

    const body = t.slice(t.indexOf(":") + 1);
    const parts = [];
    let rest = body;
    for (let i = 0; i < eventFields.length - 1; i++) {
      const c = rest.indexOf(",");
      if (c === -1) break;
      parts.push(rest.slice(0, c));
      rest = rest.slice(c + 1);
    }
    parts.push(rest);
    if (parts.length !== eventFields.length) continue;
    const get = (name) => {
      const idx = eventFields.indexOf(name);
      return idx >= 0 ? parts[idx] : "";
    };

    const start = assTime(get("start") || "");
    const end = assTime(get("end") || "");
    if (start === null || end === null || end <= start) continue;

    const rawText = get("text") || "";
    // Readable body without drawings; keep override blocks for the SRT line.
    const visible = cleanAssText(rawText);
    if (!visible) continue;

    const styleKey = (get("style") || "default").trim().toLowerCase();
    const styleInfo = styles.get(styleKey) || styles.get(styleKey.replace(/^\*/, "")) || null;

    // Rebuild cue text: preserve original {...} overrides; if none for alignment, inject from style.
    let cueBody = rawText
      .replace(/\{[^}]*\\p[1-9][^}]*\}[\s\S]*?\{[^}]*\\p0[^}]*\}/gi, "") // drop drawing spans
      .replace(/\\N/g, "\n")
      .replace(/\\n/g, "\n")
      .replace(/\\h/g, " ");

    // Strip empty override blocks and drawing leftovers
    cueBody = cueBody.replace(/\{\}/g, "").trim();
    // If clean visible text is empty after strip, skip
    const plainCheck = cueBody.replace(/\{[^}]*\}/g, "").trim();
    if (!plainCheck) continue;

    const hasAn = /\\an[1-9]/.test(cueBody) || /(?:^|[^a-zA-Z])\\a\d+/.test(cueBody);
    const hasPos = /\\(?:pos|move)\s*\(/.test(cueBody);
    if (!hasAn && !hasPos && styleInfo && styleInfo.alignment && styleInfo.alignment !== 2) {
      cueBody = `{\\an${styleInfo.alignment}}${cueBody}`;
    }

    // Optional light style tags from Style line when the dialogue has no font/color overrides
    if (styleInfo && !/\\fs\d|\\fn|\\c&|\\1c&|\\b\d|\\i\d/.test(cueBody)) {
      const pre = [];
      if (styleInfo.bold) pre.push("\\b1");
      if (styleInfo.italic) pre.push("\\i1");
      if (styleInfo.size) pre.push(`\\fs${styleInfo.size}`);
      if (pre.length) cueBody = `{${pre.join("")}}${cueBody}`;
    }

    cues.push({ start, end, text: cueBody });
  }

  // Dedupe identical stacked layers (shadow clones) within 50ms
  const deduped = [];
  for (const c of cues) {
    let merged = false;
    for (let i = deduped.length - 1; i >= 0; i--) {
      const p = deduped[i];
      if (p.end < c.start - 50) break;
      if (p.text === c.text && Math.abs(p.start - c.start) <= 50) {
        p.end = Math.max(p.end, c.end);
        merged = true;
        break;
      }
    }
    if (!merged) deduped.push({ ...c });
  }

  const out = [];
  let n = 1;
  for (const c of deduped) {
    out.push(String(n++), `${srtTimeFromMs(c.start)} --> ${srtTimeFromMs(c.end)}`, c.text, "");
  }
  return out.length ? out.join("\n") : "";
}

function vttToSrt(vtt) {
  const body = String(vtt || "")
    .replace(/^\uFEFF/, "")
    .replace(/^\s*WEBVTT[^\n]*\n?/i, "")
    .trim();
  const blocks = body.split(/\n\s*\n/);
  const out = [];
  let idx = 1;
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) continue;
    let timeLine = null;
    let textStart = 0;
    for (let i = 0; i < lines.length; i++) {
      if (/\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}/.test(lines[i])) {
        timeLine = lines[i];
        textStart = i + 1;
        break;
      }
    }
    if (!timeLine || textStart >= lines.length) continue;
    const timing = timeLine.replace(/\s+.*$/, "").replace(/\./g, ",");
    let bodyText = lines
      .slice(textStart)
      .join("\n")
      .replace(/<\/?[^>]+>/g, "") // drop residual HTML/VTT tags
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
    if (!bodyText.trim()) continue;

    // Map WebVTT cue settings → ASS override tags so the SRT keeps placement.
    const settings = timeLine.replace(/^.*?-->\s*\S+\s*/, "");
    const tags = vttSettingsToAssTags(settings);
    if (tags && !/\{\\an[1-9]|\{\\pos\(/.test(bodyText)) {
      bodyText = `{${tags}}${bodyText}`;
    }

    out.push(String(idx++), timing, bodyText, "");
  }
  return out.join("\n").trim() + (out.length ? "\n" : "");
}

/**
 * WebVTT line/position/align → ASS \an / \pos-ish alignment tag string (without braces).
 * line:0 or line:0% → top; line:50% / mid integers → middle; default bottom.
 */
function vttSettingsToAssTags(settings) {
  const s = String(settings || "");
  if (!s.trim()) return "";

  const lineM = /line:\s*([-\d.]+)%?/i.exec(s);
  const posM = /position:\s*([-\d.]+)%?/i.exec(s);
  const alignM = /align:\s*(start|left|center|middle|end|right)/i.exec(s);
  const sizeM = /size:\s*([-\d.]+)%?/i.exec(s);

  const align = alignM ? alignM[1].toLowerCase() : "center";
  const col = align === "start" || align === "left" ? 1 : align === "end" || align === "right" ? 3 : 2;

  let an = 2; // bottom-center
  if (lineM) {
    const raw = lineM[1];
    const num = Number(raw);
    const isPct = /line:\s*[-\d.]+%/i.test(s);
    if (isPct) {
      if (num <= 35) an = col === 1 ? 7 : col === 3 ? 9 : 8; // top
      else if (num <= 65) an = col === 1 ? 4 : col === 3 ? 6 : 5; // middle
      else an = col === 1 ? 1 : col === 3 ? 3 : 2; // bottom
    } else {
      // snap-to-lines: 0..3 top, mid, negative from bottom
      if (num >= 0 && num <= 3) an = col === 1 ? 7 : col === 3 ? 9 : 8;
      else if (num >= 4 && num <= 10) an = col === 1 ? 4 : col === 3 ? 6 : 5;
      else if (num < 0) an = col === 1 ? 1 : col === 3 ? 3 : 2;
      else an = col === 1 ? 1 : col === 3 ? 3 : 2;
    }
  } else if (alignM) {
    // only horizontal align known → keep bottom row with that column
    an = col === 1 ? 1 : col === 3 ? 3 : 2;
  } else {
    return ""; // no placement info
  }

  const parts = [`\\an${an}`];
  // Approximate position % as \pos when both axes known (PlayRes 1920x1080)
  if (posM && lineM) {
    const x = Math.round((Number(posM[1]) / 100) * 1920);
    let yPct = 90;
    const lineRaw = Number(lineM[1]);
    const isPct = /line:\s*[-\d.]+%/i.test(s);
    if (isPct) yPct = lineRaw;
    else if (lineRaw >= 0 && lineRaw <= 3) yPct = 8 + lineRaw * 6;
    else if (lineRaw >= 4 && lineRaw <= 10) yPct = 45;
    else yPct = 90;
    const y = Math.round((yPct / 100) * 1080);
    parts.push(`\\pos(${x},${y})`);
  }
  if (sizeM) {
    const fs = Math.max(24, Math.round((Number(sizeM[1]) / 100) * 52));
    parts.push(`\\fs${fs}`);
  }
  return parts.join("");
}

async function toInline(sub, headers, corrId) {
  const resp = await kino.fetch(sub.url, { method: "GET", headers, timeoutMs: FETCH_TIMEOUT_MS });
  if (!resp || !resp.ok) throw new Error(`status ${resp ? resp.status : "?"}`);
  const raw = typeof resp.text === "function" ? resp.text() : String(resp.text || "");
  const kind = sniffSubtitle(raw);
  let text = "";
  let format = "srt";

  if (kind === "ass") {
    // Native ASS — only format that keeps carteles on-screen on this player.
    text = raw.replace(/^\uFEFF/, "");
    format = "ass";
  } else if (kind === "vtt") {
    // Positioned VTT → full ASS (not tagged SRT: this player ignores tags in SRT).
    const asSrt = vttToSrt(raw);
    text = srtPlainToAss(asSrt, raw);
    format = "ass";
  } else if (kind === "srt") {
    const clean = raw.replace(/^\uFEFF/, "");
    if (/\{\\?(?:an[1-9]|a\d+|pos\(|move\()/i.test(clean)) {
      text = taggedSrtToAss(clean);
      format = "ass";
    } else {
      text = srtPlainToAss(clean, null);
      format = "ass";
    }
  } else {
    text = raw.replace(/^\uFEFF/, "");
    format = "srt";
  }

  if (!text || utf8Length(text) > MAX_TEXT_BYTES) throw new Error(`unusable ${kind || "unknown"}`);
  logger.info("resolve", corrId, "subtitle_inline", { lang: sub.lang, kind, format, bytes: text.length });
  return { lang: sub.lang, format, text };
}

function assShell(dialogues) {
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    "PlayResX: 1920",
    "PlayResY: 1080",
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Roboto Medium,52,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2.6,1.2,2,60,60,48,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...dialogues,
    "",
  ].join("\n");
}

/** Plain SRT → ASS dialogue (optional original VTT used only if we need settings later). */
function srtPlainToAss(srt, _vttHint) {
  const blocks = String(srt || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/);
  const dialogues = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    let tIdx = 0;
    if (/^\d+$/.test(lines[0])) tIdx = 1;
    const timeLine = lines[tIdx] || "";
    const m = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(timeLine);
    if (!m) continue;
    const toAss = (h, mi, s, ms) => {
      const cs = Math.round(Number(String(ms).padEnd(3, "0").slice(0, 3)) / 10);
      return `${Number(h)}:${mi}:${s}.${String(cs).padStart(2, "0")}`;
    };
    const start = toAss(m[1], m[2], m[3], m[4]);
    const end = toAss(m[5], m[6], m[7], m[8]);
    // Keep leading {\an}/{\pos} if vttToSrt already injected them
    let body = lines.slice(tIdx + 1).join("\\N");
    if (!body) continue;
    dialogues.push(`Dialogue: 0,${start},${end},Default,,0,0,0,,${body}`);
  }
  if (!dialogues.length) return "";
  return assShell(dialogues);
}

function taggedSrtToAss(srt) {
  return srtPlainToAss(srt, null);
}

/**
 * Materialize tracks for this player:
 * - ASS → format "ass" (native, correct carteles)
 * - VTT/SRT → wrapped as ASS so the same renderer is used
 * Always fetch with stream headers (all languages).
 */
export async function materializeSubtitles(subs, headers, corrId) {
  if (!Array.isArray(subs) || subs.length === 0) return [];
  const canFetch = typeof kino !== "undefined" && typeof kino.fetch === "function";
  const jobs = subs.map(async (s) => {
    if (canFetch) {
      try {
        return await toInline(s, headers, corrId);
      } catch (err) {
        logger.warn("resolve", corrId, "subtitle_inline_failed", {
          lang: s.lang,
          code: String(err?.code || err?.message || "error").slice(0, 60),
        });
      }
    }
    const known = declaredFormat(s);
    if (known === "ass") return { lang: s.lang, url: s.url, format: "ass" };
    if (known === "srt") return { lang: s.lang, url: s.url, format: "srt" };
    if (known === "vtt") return { lang: s.lang, url: s.url, format: "vtt" };
    return { lang: s.lang, url: s.url, format: "ass" };
  });
  return Promise.all(jobs);
}
