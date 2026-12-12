/*! Adapted from Obsidian Aloud, f08fe51.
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
import type { TtsSynthesizedAudio } from './tts-providers';

export interface SectionStream {
    first: number;
    count: number;
    load(index: number): Promise<TtsSynthesizedAudio>;
    select(index: number, marks: TtsSynthesizedAudio['wordTimings']): void;
}

interface SectionRange {
    start: number;
    end: number;
    index: number;
    marks: TtsSynthesizedAudio['wordTimings'];
}

/** One writer per MediaSource. Pausing, seeking and rate changes only move
 * the read cursor. Neither cached durations nor decoded samples drive it. */
export class Mp3Buffer {
    private buffer?: SourceBuffer;
    private ranges: SectionRange[] = [];
    private current?: SectionRange;
    private writing = false;
    private closed = false;
    private sealed = false;
    private timer?: ReturnType<typeof setTimeout>;
    private cancelWrite?: () => void;

    constructor(private source: MediaSource, private element: HTMLAudioElement,
        private first: TtsSynthesizedAudio, private stream: SectionStream,
        private notify: () => void, private fail: () => void) {
        source.addEventListener('sourceopen', this.open, { once: true });
    }

    private open = () => {
        try {
            this.buffer = this.source.addSourceBuffer('audio/mpeg');
            this.fill();
        } catch { this.fail(); }
    };

    private write(action: (buffer: SourceBuffer) => void): Promise<void> {
        const buffer = this.buffer!;
        return new Promise((resolve, reject) => {
            const finish = () => {
                buffer.removeEventListener('updateend', done);
                buffer.removeEventListener('abort', interrupted);
                buffer.removeEventListener('error', interrupted);
                this.cancelWrite = undefined;
            };
            const done = () => { finish(); resolve(); };
            const interrupted = () => { finish(); reject(new Error('Interrupted media write')); };
            this.cancelWrite = interrupted;
            buffer.addEventListener('updateend', done);
            buffer.addEventListener('abort', interrupted);
            buffer.addEventListener('error', interrupted);
            try { action(buffer); } catch { interrupted(); }
        });
    }

    private fill(): void {
        if (!this.buffer || this.closed || this.writing || this.sealed) return;
        const last = this.ranges[this.ranges.length - 1];
        if (last && (this.element.paused || last.index >= this.current!.index + 2)) return;
        this.writing = true;
        void this.append(last ? last.index + 1 : this.stream.first).then(() => {
            this.writing = false;
            if (this.closed) return;
            this.notify();
        }, () => {
            // Finish already published sections before falling back to the
            // player's ordinary per-clip path on a failed lookahead.
            if (this.closed) return;
            if (this.current && this.source.readyState === 'open' && !this.buffer?.updating) {
                try { this.seal(); return; } catch { /* media source failed */ }
            }
            this.fail();
        });
    }

    private seal(): void {
        this.sealed = true;
        this.source.endOfStream();
    }

    private async append(index: number): Promise<void> {
        const audio = index === this.stream.first ? this.first : await this.stream.load(index);
        if (this.closed) return;
        if (audio.format !== 'mp3') { this.seal(); return; }
        const buffer = this.buffer!;
        const before = buffer.buffered;
        const offset = before.length ? before.end(before.length - 1) : 0;
        await this.write(target => {
            target.timestampOffset = offset;
            target.appendBuffer(audio.data);
        });
        if (this.closed) return;
        const after = buffer.buffered;
        const last = after.length - 1;
        const start = Math.max(offset, after.start(last));
        const end = after.end(last);
        if (!(end > start)) throw new Error('No playable frames');
        const range = { start, end, index, marks: audio.wordTimings };
        this.ranges.push(range);
        this.current ??= range;

        // Keep the whole current section seekable, even for long paragraphs.
        const cutoff = this.current.start - 60;
        if (cutoff > after.start(0) + 10) {
            await this.write(target => target.remove(0, cutoff));
            if (this.closed) return;
            this.ranges = this.ranges.filter(item => item.start >= cutoff);
        }
        if (index + 1 === this.stream.count) this.seal();
    }

    tick(): void {
        clearTimeout(this.timer);
        if (this.closed || !this.current) return;
        const { currentTime, paused, seeking, readyState } = this.element;
        let i = this.ranges.length - 1;
        while (i >= 0 && this.ranges[i].start > currentTime) i--;
        const next = this.ranges[i];
        if (next && this.current !== next) {
            this.current = next;
            this.stream.select(next.index, next.marks);
            clearTimeout(this.timer); // a subscriber may have changed the rate
        }
        this.fill();
        // A timeout only wakes the clock. A stall can leave currentTime
        // short of the boundary indefinitely, even at high playback rates.
        const remaining = this.current.end - currentTime;
        if (!this.closed && !paused && !seeking && readyState >= 3 && remaining > 0) {
            this.timer = setTimeout(() => this.tick(), Math.max(10, remaining * 1000 / this.element.playbackRate));
        }
    }

    clock() {
        const range = this.current;
        const duration = range ? range.end - range.start : 0;
        const seconds = range ? Math.max(0, Math.min(duration, this.element.currentTime - range.start)) : 0;
        return { seconds, duration };
    }

    seekSection(index: number): boolean {
        const range = this.ranges.find(item => item.index === index);
        if (!range || this.closed || !this.buffer) return false;
        const buffered = this.buffer.buffered;
        for (let i = 0; i < buffered.length; i++) {
            if (buffered.start(i) <= range.start && range.start < buffered.end(i)) {
                this.element.currentTime = range.start;
                this.tick();
                return true;
            }
        }
        return false;
    }

    seek(seconds: number): void {
        if (this.current) this.element.currentTime = Math.max(this.current.start,
            Math.min(this.current.end, this.current.start + seconds));
    }

    destroy(): void {
        this.closed = true;
        clearTimeout(this.timer);
        this.source.removeEventListener('sourceopen', this.open);
        this.cancelWrite?.();
        if (this.buffer?.updating && this.source.readyState === 'open') {
            try { this.buffer.abort(); } catch { /* already detached */ }
        }
    }
}
