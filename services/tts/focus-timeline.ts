/// <reference lib="es2022.intl" />
/*! Adapted from Obsidian Aloud, d4fd2a1.
Copyright (c) 2023 Adrian Lyjak

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/

/** Half-open UTF-16 offsets into the synthesis input, relative media seconds. */
export interface WordTiming {
  readonly start: number;
  readonly end: number;
  readonly seconds: number;
}

export function validTimings(
  text: string,
  marks: unknown,
  duration = Infinity,
): marks is WordTiming[] {
  if (!(duration > 0) || !Array.isArray(marks) || !marks.length) return false;
  let end = 0,
    seconds = -1;
  const meaningful = /[\p{L}\p{N}]/u;
  for (const mark of marks as unknown[]) {
    if (
      !mark ||
      typeof mark !== "object" ||
      !("start" in mark) ||
      typeof mark.start !== "number" ||
      !("end" in mark) ||
      typeof mark.end !== "number" ||
      !("seconds" in mark) ||
      typeof mark.seconds !== "number" ||
      !Number.isInteger(mark.start) ||
      !Number.isInteger(mark.end) ||
      mark.start < end ||
      mark.end <= mark.start ||
      mark.end > text.length ||
      /[\uDC00-\uDFFF\p{M}]/u.test(text.charAt(mark.start)) ||
      /[\uDC00-\uDFFF\p{M}]/u.test(text.charAt(mark.end)) ||
      !meaningful.test(text.slice(mark.start, mark.end)) ||
      // A phrase or sentence timestamp cannot identify the current word.
      /[\p{L}\p{N}]\S*\s+\S*[\p{L}\p{N}]/u.test(text.slice(mark.start, mark.end)) ||
      !Number.isFinite(mark.seconds) ||
      mark.seconds < 0 ||
      mark.seconds <= seconds ||
      mark.seconds >= duration ||
      meaningful.test(text.slice(end, mark.start))
    )
      return false;
    end = mark.end;
    seconds = mark.seconds;
  }
  return !meaningful.test(text.slice(end));
}


export function wordSpans(text: string): { start: number; end: number }[] {
  if (typeof Intl.Segmenter === "function") {
    return Array.from(
      new Intl.Segmenter(undefined, { granularity: "word" }).segment(text),
    )
      .filter((part) => part.isWordLike)
      .map(({ index, segment }) => ({
        start: index,
        end: index + segment.length,
      }));
  }
  return Array.from(text.matchAll(/\S+/gu), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export function characterTimings(
  text: string,
  alignment: unknown,
): WordTiming[] | undefined {
  if (
    !alignment ||
    typeof alignment !== "object" ||
    !("characters" in alignment) ||
    !("character_start_times_seconds" in alignment)
  )
    return;
  const { characters, character_start_times_seconds: times } = alignment;
  if (
    !Array.isArray(characters) ||
    !Array.isArray(times) ||
    !times.every((time: unknown): time is number => typeof time === "number") ||
    times.length !== characters.length ||
    !characters.every((c) => typeof c === "string") ||
    characters.join("") !== text
  )
    return;
  const offsets = new Map<number, number>();
  let offset = 0;
  characters.forEach((c: string, i: number) => {
    offsets.set(offset, times[i]);
    offset += c.length;
  });
  const marks = wordSpans(text).map((span) => ({
    ...span,
    seconds: offsets.get(span.start) ?? NaN,
  }));
  return validTimings(text, marks) ? marks : undefined;
}

export function pollyTimings(
  text: string,
  lines: string,
): WordTiming[] | undefined {
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const marks: WordTiming[] = [];
  let byte = 0,
    offset = 0;
  for (const line of lines.trim().split("\n")) {
    const mark: unknown = JSON.parse(line);
    if (
      !mark ||
      typeof mark !== "object" ||
      !("type" in mark) ||
      mark.type !== "word" ||
      !("value" in mark) ||
      typeof mark.value !== "string" ||
      !("start" in mark) ||
      typeof mark.start !== "number" ||
      !("end" in mark) ||
      typeof mark.end !== "number" ||
      !("time" in mark) ||
      !Number.isInteger(mark.start) ||
      !Number.isInteger(mark.end) ||
      mark.start < byte ||
      mark.end > bytes.length ||
      typeof mark.time !== "number"
    )
      return;
    const start =
      offset + decoder.decode(bytes.subarray(byte, mark.start)).length;
    const value = decoder.decode(bytes.subarray(mark.start, mark.end));
    if (value !== mark.value) return;
    offset = start + value.length;
    byte = mark.end;
    marks.push({ start, end: offset, seconds: mark.time / 1000 });
  }
  return validTimings(text, marks) ? marks : undefined;
}
export function speechifyTimings(
  text: string,
  root: unknown,
): WordTiming[] | undefined {
  const marks: WordTiming[] = [];
  function visit(node: unknown, depth: number): boolean {
    if (!node || typeof node !== "object" || depth > 5) return false;
    if (Array.isArray(node))
      return node.every((child: unknown) => visit(child, depth + 1));
    if ("chunks" in node && Array.isArray(node.chunks) && node.chunks.length)
      return node.chunks.every((child: unknown) => visit(child, depth + 1));
    if (depth === 0) return false;
    if (
      !(
        "start_time" in node &&
        typeof node.start_time === "number" &&
        "value" in node &&
        typeof node.value === "string"
      )
    )
      return false;
    // Match in reading order even when the provider counts characters differently
    // from UTF-16 or collapses whitespace. validTimings rejects skipped words.
    const value = node.value.trim();
    if (!value) return true;
    const previousEnd = marks[marks.length - 1]?.end ?? 0;
    const start = text.indexOf(value, previousEnd);
    if (start < 0) return false;
    marks.push({
      start,
      end: start + value.length,
      seconds: node.start_time / 1000,
    });
    return true;
  }
  return visit(root, 0) && validTimings(text, marks) ? marks : undefined;
}



export type Mode = "Word" | "Phrase" | "Sentence";
export interface ReadingUnit extends WordTiming {
  sentence: number;
  sentenceEnd: number;
}

export const SILENT_BASE_WPM = 220;

export function silentTimeline(text: string): {
  words: WordTiming[];
  duration: number;
} {
  const spans = wordSpans(text);
  let duration = 0;
  const words = spans.map((span, i) => {
    const seconds = duration;
    const gap = text.slice(span.end, spans[i + 1]?.start);
    duration +=
      (60 / SILENT_BASE_WPM) *
      (1 +
        (/[.!?。！？؟\n]/u.test(gap) ? 0.75 : /[,;:،؛]/u.test(gap) ? 0.35 : 0));
    return { ...span, seconds };
  });
  return { words, duration };
}

export function audioTimeline(
  text: string,
  marks: readonly WordTiming[] | undefined,
  duration: number | undefined,
  allowEstimate: boolean,
): readonly WordTiming[] {
  if (!duration || duration <= 0 || !Number.isFinite(duration)) return [];
  if (validTimings(text, marks, duration)) return marks;
  if (!allowEstimate) return [];

  // Fit punctuation-aware pacing to this section. Never cache estimates as speech marks.
  const timeline = silentTimeline(text);
  return timeline.words.map((word) => ({
    ...word,
    seconds: (word.seconds / timeline.duration) * duration,
  }));
}

export function readingUnits(
  text: string,
  words: readonly WordTiming[],
  mode: Mode,
): ReadingUnit[] {
  const units: ReadingUnit[] = [];
  const boundaries = sentenceEnds(text);
  let first = 0,
    sentence = 0;
  for (const boundary of boundaries) {
    let last = first;
    while (last < words.length && words[last].start < boundary) last++;
    for (let i = first; i < last; ) {
      let next = i + 1;
      if (mode === "Phrase") {
        const startsWithArticle = /^(a|an|the)$/i.test(
          text.slice(words[i].start, words[i].end),
        );
        const limit =
          last - i === 4 || (startsWithArticle && last - i > 4) ? 2 : 3;
        while (
          next < last &&
          next - i < limit &&
          !/[,;:!?،؛؟。！？\n]/u.test(
            text.slice(words[next - 1].start, words[next].start),
          ) &&
          words[next].seconds - words[next - 1].seconds < 0.8
        )
          next++;
      }
      const end = next === last ? boundary : words[next].start;
      units.push({
        start: i === first ? sentence : words[i].start,
        end,
        seconds: words[i].seconds,
        sentence,
        sentenceEnd: boundary,
      });
      i = next;
    }
    if (last > first) sentence = boundary;
    first = last;
  }
  return units;
}

export function unitIndex(
  units: readonly ReadingUnit[],
  seconds: number,
): number {
  let low = 0,
    high = units.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    // Media seeks can round down to the nearest microsecond.
    if (units[middle].seconds <= seconds + 1e-6) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}
const graphemes =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

export function recognitionPoint(text: string): Intl.SegmentData | undefined {
  if (!graphemes) return;
  const parts = Array.from(graphemes.segment(text));
  const middle = (parts.length - 1) / 2;
  let best: Intl.SegmentData | undefined;
  let distance = Infinity;
  let cursor = 0;
  for (const { start, end } of wordSpans(text)) {
    const letters: number[] = [];
    while (cursor < parts.length && parts[cursor].index < end) {
      const { index, segment } = parts[cursor];
      if (index >= start && /\p{L}/u.test(segment)) letters.push(cursor);
      cursor++;
    }
    if (!letters.length) continue;
    // Favor the beginning slightly in Latin words. Use a central cluster elsewhere.
    const latin = letters.every((i) =>
      /\p{Script=Latin}/u.test(parts[i].segment),
    );
    const point =
      letters[Math.round((letters.length - 1) * (latin ? 0.4 : 0.5))];
    // A phrase gets one stable cue, near the middle of the whole unit.
    if (Math.abs(point - middle) < distance) {
      best = parts[point];
      distance = Math.abs(point - middle);
    }
  }
  return best;
}


export function sentenceEnds(text: string): number[] {
  const ends = typeof Intl.Segmenter === 'function'
    ? Array.from(new Intl.Segmenter(undefined, {granularity: 'sentence'}).segment(text),
        p => p.index + p.segment.length)
    : Array.from(text.matchAll(/[.!?。！？؟]+(?:\s+|$)|\n+/gu), m => m.index + m[0].length);
  return [...ends.filter(end => end < text.length &&
    !/\b(?:Dr|Prof|Mr|Ms|Mrs|e\.g|i\.e)\.\s*$/iu.test(text.slice(Math.max(0, end - 16), end))), text.length];
}
