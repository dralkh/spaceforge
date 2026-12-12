import test from 'node:test';
import assert from 'node:assert/strict';
import { Mp3Buffer, SectionStream } from '../services/tts/tts-media-buffer';
import type { TtsSynthesizedAudio } from '../services/tts/tts-providers';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const clip: TtsSynthesizedAudio = { data: new ArrayBuffer(8), format: 'mp3' };

class Frames extends EventTarget {
    timestampOffset = 0;
    updating = false;
    offsets: number[] = [];
    end = 0;
    start = 0;
    auto = true;
    get buffered() {
        return { length: this.end ? 1 : 0, start: () => this.start, end: () => this.end };
    }
    appendBuffer() {
        assert.equal(this.updating, false);
        this.updating = true;
        this.offsets.push(this.timestampOffset);
        if (this.auto) queueMicrotask(() => this.complete());
    }
    complete() {
        this.end = this.timestampOffset + 1;
        this.updating = false;
        this.dispatchEvent(new Event('updateend'));
    }
    abort() {
        this.updating = false;
        this.dispatchEvent(new Event('abort'));
    }
    remove(_from: number, to: number) {
        assert.equal(this.updating, false);
        this.start = to;
        this.dispatchEvent(new Event('updateend'));
    }
}

function fixture(count: number, auto = true) {
    const frames = new Frames();
    frames.auto = auto;
    const element = { currentTime: 0, duration: 0.93, paused: false, seeking: false, readyState: 4, playbackRate: 5 };
    const source = Object.assign(new EventTarget(), {
        readyState: 'open',
        addSourceBuffer: () => frames,
        endOfStream: () => { source.readyState = 'ended'; },
    });
    const changes: number[] = [];
    const loads: number[] = [];
    const stream: SectionStream = {
        first: 0, count,
        load: async index => { loads.push(index); return clip; },
        select: index => changes.push(index),
    };
    let failures = 0;
    const buffer = new Mp3Buffer(source as unknown as MediaSource, element as HTMLAudioElement,
        clip, stream, () => buffer.tick(), () => failures++);
    source.dispatchEvent(new Event('sourceopen'));
    return { source, frames, element, changes, loads, buffer, failures: () => failures };
}

test('100 buffered MP3 sections follow media ranges despite different clip durations and changing speed', async () => {
    const { buffer, frames, element, changes, loads, source } = fixture(100);
    try {
        for (let i = 0; i < 100; i++) {
            await flush();
            if (i === 50) {
                element.playbackRate = 2;
                element.duration = 1.07;
            }
            element.currentTime = i + 0.25;
            buffer.tick();
            assert.deepEqual(buffer.clock(), { seconds: 0.25, duration: 1 });
            assert.equal(changes.length, i);
        }
        assert.deepEqual(frames.offsets, Array.from({ length: 100 }, (_, i) => i));
        assert.deepEqual(changes, loads);
        assert.equal(source.readyState, 'ended');
        assert.ok(frames.start > 0);
        assert.equal(buffer.seekSection(0), false);
    } finally { buffer.destroy(); }
});

test('a stalled media clock holds the section until its boundary and seeks relative to that section', async () => {
    const { buffer, changes, element, loads } = fixture(3);
    try {
        await flush();
        element.currentTime = 0.94;
        buffer.tick();
        await new Promise(resolve => setTimeout(resolve, 65));
        assert.deepEqual(changes, []);
        element.currentTime = 1;
        buffer.tick();
        assert.deepEqual(changes, [1]);
        element.paused = true;
        buffer.seek(0.4);
        assert.equal(element.currentTime, 1.4);
        assert.equal(buffer.seekSection(0), true);
        assert.equal(element.currentTime, 0);
        assert.equal(buffer.seekSection(2), true);
        assert.deepEqual(changes, [1, 0, 2]);
        assert.deepEqual(loads, [1, 2]);
    } finally { buffer.destroy(); }
});

test('pause and resume during an append never duplicate it and cancellation ignores late updateend', async () => {
    const { buffer, element, frames, changes, failures } = fixture(4, false);
    element.paused = true;
    buffer.tick();
    element.paused = false;
    buffer.tick();
    frames.complete();
    await flush();
    assert.deepEqual(frames.offsets, [0, 1]);
    element.paused = true;
    buffer.tick();
    frames.complete();
    await flush();
    assert.deepEqual(frames.offsets, [0, 1]);
    element.paused = false;
    buffer.tick();
    await flush();
    assert.deepEqual(frames.offsets, [0, 1, 2]);
    buffer.destroy();
    assert.equal(frames.updating, false);
    frames.complete();
    await flush();
    assert.deepEqual(changes, []);
    assert.equal(failures(), 0);
});
