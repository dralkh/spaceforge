import { validTimings, WordTiming } from './focus-timeline';
import { Notice, normalizePath } from 'obsidian';
import type SpaceforgePlugin from '../../main';
import {
    playbackRate,
    AloudImportPreview,
    detectAloudSettingsPreview,
    parseAloudTtsSettings,
    TtsProviderId,
    TtsSettings,
    TtsTargetSource,
    TTS_EXPORT_DIR,
    TTS_HIDDEN_DIR,
} from '../../models/tts';
import {
    chunkTextWithOffsets,
    hashTtsCacheKey,
    maskSpeechImages,
    resolveAutomaticNoteRange,
} from '../../utils/tts-text';
import type { AloudSegment } from './study-aloud-converter';
import { HtmlAudioTtsSink, TtsAudioSink, TtsPlaybackHandle } from './tts-audio-sink';
import {
    AloudSharedTtsCache,
    IndexedDBTtsCache,
    MemoryTtsCache,
    TtsCacheAdapter,
    VaultAdapterLike,
    VaultTtsCache,
} from './tts-cache';
import {
    defaultTtsTransport,
    describeActiveTtsModel,
    listTtsVoices,
    synthesizeSpeech,
    TtsAudioFormat,
    TtsHttpTransport,
    TtsProviderError,
    TtsSynthesizedAudio,
    TtsVoiceOption,
} from './tts-providers';

export type TtsPlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error';

export interface TtsPlayerSnapshot {
    status: TtsPlaybackStatus;
    completed?: boolean;
    sourceId?: string;
    title: string;
    notePath: string | null;
    sourceSurface: AloudSegment['targetSurface'] | null;
    sourceMode: TtsTargetSource;
    segments: AloudSegment[];
    currentIndex: number;
    currentSegment: AloudSegment | null;
    playbackRate: number;
    autoScroll: boolean;
    autoScrollPausedByUser: boolean;
    errorMessage: string | null;
    provider: TtsProviderId;
}

export interface TtsPlayerDeps {
    getSettings: () => TtsSettings;
    saveSettings?: () => Promise<void>;
    vaultConfigDir?: string;
    vaultAdapter?: VaultAdapterLike | null;
    transport?: TtsHttpTransport;
    sink?: TtsAudioSink;
    cache?: TtsCacheAdapter;
}

export class TtsPlayerService {
    private deps: TtsPlayerDeps;
    private sink: TtsAudioSink;
    private transport: TtsHttpTransport;
    private memoryCache = new MemoryTtsCache();
    private idbCache: AloudSharedTtsCache | null = null;
    private vaultCache: VaultTtsCache | null = null;

    private listeners = new Set<(snapshot: TtsPlayerSnapshot) => void>();
    private activeHandle: TtsPlaybackHandle | null = null;
    private inflightAudio = new Map<string, Promise<TtsSynthesizedAudio>>();
    private runToken = 0;
    private synthesisChain: Promise<void> = Promise.resolve();

    private completed = false;
    private sourceId = '';
    private timings?: WordTiming[];

    clock() {
        const clock = this.activeHandle?.clock?.();
        return clock && { ...clock, marks: this.timings };
    }

    watchClock(listener: () => void): () => void {
        return this.activeHandle?.onClock?.(listener) ?? (() => undefined);
    }

    seek(seconds: number): void {
        this.activeHandle?.seek?.(seconds);
    }

    savePreferences(): void {
        void this.deps.saveSettings?.();
    }

    private status: TtsPlaybackStatus = 'idle';
    private title = '';
    private notePath: string | null = null;
    private sourceSurface: AloudSegment['targetSurface'] | null = null;
    private sourceMode: TtsTargetSource = 'auto';
    private segments: AloudSegment[] = [];
    private currentIndex = -1;
    private autoScrollPausedByUser = false;
    private errorMessage: string | null = null;

    constructor(deps: TtsPlayerDeps) {
        this.deps = deps;
        this.sink = deps.sink ?? new HtmlAudioTtsSink();
        this.transport = deps.transport ?? defaultTtsTransport;
    }

    static fromPlugin(plugin: SpaceforgePlugin): TtsPlayerService {
        const adapter = plugin.app?.vault?.adapter as unknown as VaultAdapterLike | undefined;
        return new TtsPlayerService({
            getSettings: () => plugin.settings.tts,
            saveSettings: async () => { await plugin.savePluginData(); },
            vaultConfigDir: plugin.app?.vault?.configDir,
            vaultAdapter: adapter ?? null,
        });
    }

    getSettings(): TtsSettings {
        return this.deps.getSettings();
    }

    subscribe(listener: (snapshot: TtsPlayerSnapshot) => void): () => void {
        this.listeners.add(listener);
        listener(this.getSnapshot());
        return () => {
            this.listeners.delete(listener);
        };
    }

    getSnapshot(): TtsPlayerSnapshot {
        const settings = this.deps.getSettings();
        const currentSegment =
            this.currentIndex >= 0 && this.currentIndex < this.segments.length
                ? this.segments[this.currentIndex]
                : null;
        return {
            status: this.status,
            completed: this.completed,
            sourceId: this.sourceId,
            title: this.title,
            notePath: this.notePath,
            sourceSurface: this.sourceSurface,
            sourceMode: this.sourceMode,
            segments: this.segments,
            currentIndex: this.currentIndex,
            currentSegment,
            playbackRate: settings.playbackSpeed,
            autoScroll: settings.autoScroll && !this.autoScrollPausedByUser,
            autoScrollPausedByUser: this.autoScrollPausedByUser,
            errorMessage: this.errorMessage,
            provider: settings.provider,
        };
    }

    private emit(): void {
        const snap = this.getSnapshot();
        for (const listener of this.listeners) {
            try {
                listener(snap);
            } catch {
                // Keep UI subscribers isolated
            }
        }
    }

    private resolveCache(): TtsCacheAdapter {
        if (this.deps.cache) return this.deps.cache;
        const settings = this.deps.getSettings();
        if (settings.cacheType === 'vault' && this.deps.vaultAdapter) {
            // The same hidden folder Obsidian Aloud caches into: one place for
            // both plugins' audio, out of the way of the reader's notes.
            if (!this.vaultCache) {
                this.vaultCache = new VaultTtsCache(this.deps.vaultAdapter, TTS_HIDDEN_DIR);
            }
            return this.vaultCache;
        }
        if (typeof indexedDB !== 'undefined') {
            // On this device: inside Obsidian Aloud's own "Local" cache database.
            if (!this.idbCache) {
                this.idbCache = new AloudSharedTtsCache(new IndexedDBTtsCache());
            }
            return this.idbCache;
        }
        return this.memoryCache;
    }

    async expireCache(): Promise<void> {
        const settings = this.deps.getSettings();
        if (settings.cacheDurationMillis <= 0) return;
        try {
            await this.resolveCache().expire(settings.cacheDurationMillis);
        } catch {
            // Non-fatal
        }
    }

    async getCacheSize(): Promise<number> {
        try {
            return await this.resolveCache().getStorageSize();
        } catch {
            return 0;
        }
    }

    async clearCache(): Promise<void> {
        try {
            await this.resolveCache().clear();
        } catch {
            // Non-fatal
        }
    }

    /**
     * Play an ordered sequence of educational / note segments starting at `startIndex`.
     */
    async playSegments(options: {
        title: string;
        notePath: string | null;
        sourceSurface: AloudSegment['targetSurface'];
        segments: AloudSegment[];
        startIndex?: number;
        sourceId?: string;
        sourceMode?: TtsTargetSource;
    }): Promise<void> {
        const filtered = options.segments.filter(s => s.text.trim().length > 0);
        if (filtered.length === 0) {
            this.stopInternal(true);
            this.errorMessage = 'Nothing readable found in this section.';
            this.emit();
            return;
        }

        this.stopInternal(false, false);
        this.sourceId = options.sourceId ?? '';
        this.title = options.title;
        this.notePath = options.notePath;
        this.sourceSurface = options.sourceSurface;
        this.sourceMode = options.sourceMode ?? this.deps.getSettings().defaultSource;
        this.segments = filtered;
        this.currentIndex = Math.max(0, Math.min(options.startIndex ?? 0, filtered.length - 1));
        this.autoScrollPausedByUser = false;
        this.errorMessage = null;

        void this.expireCache();
        await this.playIndex(this.currentIndex);
    }

    /**
     * Automatic note reader modeled after Aloud's ObsidianBridge:
     * uses active selection if substantial, otherwise extends from cursor to end of note (or full note).
     */
    async playNoteContent(options: {
        title: string;
        notePath: string;
        markdown: string;
        selectionFrom?: number;
        selectionTo?: number;
    }): Promise<void> {
        await this.playSegments({ ...buildNoteTrack(options, this.getSettings().chunkType), sourceMode: 'note' });
    }

    async togglePlayPause(): Promise<void> {
        if (this.status === 'playing' || this.status === 'loading') {
            this.pause();
            return;
        }
        if (this.status === 'paused') {
            await this.resume();
            return;
        }
        if (this.segments.length > 0) {
            const idx = !this.completed && this.currentIndex >= 0 && this.currentIndex < this.segments.length ? this.currentIndex : 0;
            await this.playIndex(idx);
        }
    }

    pause(): void {
        if (this.status !== 'playing' && this.status !== 'loading') return;
        this.activeHandle?.pause();
        this.status = 'paused';
        this.emit();
    }

    async resume(): Promise<void> {
        if (this.status !== 'paused') return;
        if (this.activeHandle) {
            const handle = this.activeHandle;
            const token = this.runToken;
            this.status = 'playing';
            this.emit();
            try {
                await handle.resume();
            } catch (err) {
                if (token !== this.runToken || handle !== this.activeHandle || this.getSnapshot().status === 'paused') return;
                handle.stop();
                this.activeHandle = null;
                this.status = 'error';
                this.errorMessage = err instanceof Error ? err.message : String(err);
                this.emit();
            }
            return;
        }
        if (this.currentIndex >= 0 && this.currentIndex < this.segments.length) {
            await this.playIndex(this.currentIndex);
        }
    }

    stop(): void {
        this.stopInternal(true);
    }

    private stopInternal(resetTrack: boolean, notify = true): void {
        this.completed = false;
        this.timings = undefined;
        this.runToken += 1;
        this.activeHandle?.stop();
        this.activeHandle = null;
        this.status = 'idle';
        this.errorMessage = null;
        if (resetTrack) {
            this.notePath = null;
            this.title = '';
            this.sourceId = '';
            this.currentIndex = -1;
            this.segments = [];
            this.sourceSurface = null;
            this.autoScrollPausedByUser = false;
        }
        if (notify) this.emit();
    }

    async next(): Promise<void> {
        if (this.segments.length === 0) return;
        const nextIdx = Math.min(this.segments.length - 1, this.currentIndex + 1);
        if (nextIdx === this.currentIndex && this.status === 'playing') return;
        await this.playIndex(nextIdx);
    }

    async previous(): Promise<void> {
        if (this.segments.length === 0) return;
        const prevIdx = Math.max(0, this.currentIndex - 1);
        await this.playIndex(prevIdx);
    }

    async jumpTo(index: number): Promise<void> {
        if (index < 0 || index >= this.segments.length) return;
        if (this.activeHandle?.seekSection?.(index)) return;
        await this.playIndex(index, this.status === 'paused');
    }

    setPlaybackRate(rate: number): void {
        const clamped = playbackRate(rate);
        const settings = this.deps.getSettings();
        settings.playbackSpeed = clamped;
        this.activeHandle?.setRate(clamped);
        this.checkRate();
        void this.deps.saveSettings?.();
        this.emit();
    }

    private checkRate(): void {
        const actual = this.activeHandle?.actualRate?.();
        if (actual && actual !== this.getSettings().playbackSpeed) {
            this.getSettings().playbackSpeed = actual;
            new Notice(`Device limited playback to ${actual}×.`);
        }
    }

    setAutoScroll(enabled: boolean): void {
        const settings = this.deps.getSettings();
        settings.autoScroll = enabled;
        if (enabled) {
            this.autoScrollPausedByUser = false;
        }
        void this.deps.saveSettings?.();
        this.emit();
    }

    pauseAutoScrollByUser(): void {
        if (this.status !== 'playing' && this.status !== 'loading') return;
        if (!this.deps.getSettings().autoScroll || this.autoScrollPausedByUser) return;
        this.autoScrollPausedByUser = true;
        this.emit();
    }

    resumeAutoScroll(): void {
        this.autoScrollPausedByUser = false;
        const settings = this.deps.getSettings();
        if (!settings.autoScroll) {
            settings.autoScroll = true;
            void this.deps.saveSettings?.();
        }
        this.emit();
    }

    private runSerializedSynthesis<T>(task: () => Promise<T>): Promise<T> {
        const next = this.synthesisChain.then(task, task);
        this.synthesisChain = next.then(
            () => undefined,
            () => undefined,
        );
        return next;
    }

    private async loadChunkAudio(text: string, allowMarks = true): Promise<TtsSynthesizedAudio> {
        const settings = { ...this.getSettings() };
        if (!allowMarks) settings.pollyMarks = settings.elevenlabsAlignment = false;
        const checked = (audio: TtsSynthesizedAudio) => validTimings(text, audio.wordTimings)
            ? audio : { data: audio.data, format: audio.format };
        const desc = describeActiveTtsModel(settings);
        const key = hashTtsCacheKey({
            text,
            provider: desc.provider,
            model: desc.model,
            voice: desc.voice,
            instructions: desc.instructions,
            apiUri: desc.apiUri,
            format: desc.format,
            speed: desc.speed,
        });

        const existingInflight = this.inflightAudio.get(key);
        if (existingInflight) return existingInflight;

        const work = (async (): Promise<TtsSynthesizedAudio> => {
            const cache = this.resolveCache();
            try {
                const cached = await cache.getAudio(key);
                if (cached) return checked(cached);
            } catch {
                // Fall through to remote synthesis
            }

            return await this.runSerializedSynthesis(async () => {
                // Re-check cache once our turn in the queue arrives
                try {
                    const cachedAfterWait = await cache.getAudio(key);
                    if (cachedAfterWait) return checked(cachedAfterWait);
                } catch {
                    // Ignore cache read errors
                }

                let lastErr: unknown;
                for (let attempt = 0; attempt < 3; attempt++) {
                    try {
                        const synthesized = checked(await synthesizeSpeech(text, settings, this.transport));
                        try {
                            await cache.saveAudio(key, synthesized);
                        } catch {
                            // Cache write failure is non-fatal
                        }
                        return synthesized;
                    } catch (err) {
                        lastErr = err;
                        const retryable = (err as { retryable?: boolean })?.retryable === true;
                        if (!retryable || attempt === 2) break;
                        await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 500 : 1200));
                    }
                }
                throw lastErr instanceof TtsProviderError ? lastErr : new Error('Speech request failed. Check your connection and provider settings.');
            });
        })();

        this.inflightAudio.set(key, work);
        try {
            return await work;
        } finally {
            this.inflightAudio.delete(key);
        }
    }

    private async prefetchAhead(fromIndex: number, token: number): Promise<void> {
        const limit = Math.min(this.segments.length - 1, fromIndex + 2);
        for (let i = fromIndex + 1; i <= limit; i++) {
            if (token !== this.runToken) return;
            const seg = this.segments[i];
            if (seg?.text) {
                try {
                    await this.loadChunkAudio(seg.text);
                } catch {
                    return;
                }
            }
        }
    }

    private async playIndex(index: number, startPaused = false): Promise<void> {
        this.completed = false;
        this.timings = undefined;
        const token = ++this.runToken;
        this.activeHandle?.stop();
        this.activeHandle = null;

        if (index < 0 || index >= this.segments.length) {
            this.stopInternal(false);
            return;
        }

        this.currentIndex = index;
        this.status = startPaused ? 'paused' : 'loading';
        this.errorMessage = null;
        this.emit();

        try {
            const segment = this.segments[index];
            const audio = await this.loadChunkAudio(segment.text, segment.id !== 'voice-test');
            if (token !== this.runToken) return;

            this.timings = audio.wordTimings;
            const paused = this.getSnapshot().status === 'paused';

            const rate = this.deps.getSettings().playbackSpeed;
            const handle = this.sink.playChunk(audio, rate, paused, {
                first: index,
                count: this.segments.length,
                load: next => this.loadChunkAudio(this.segments[next].text),
                select: (next, marks) => {
                    if (token !== this.runToken) return;
                    this.currentIndex = next;
                    this.timings = marks;
                    this.emit();
                },
            });
            if (token !== this.runToken) {
                handle.stop();
                return;
            }
            this.activeHandle = handle;
            if (!paused && !handle.bufferedSections) void this.prefetchAhead(index, token);
            this.checkRate();
            this.status = paused ? 'paused' : 'playing';
            this.emit();

            void handle.finished.then(
                reason => {
                    if (token !== this.runToken || reason === 'stopped') return;
                    if (this.currentIndex + 1 < this.segments.length) {
                        void this.playIndex(this.currentIndex + 1);
                    } else {
                        this.activeHandle = null;
                        this.status = 'idle';
                        this.completed = true;
                        this.emit();
                    }
                },
                err => {
                    if (token !== this.runToken) return;
                    this.activeHandle = null;
                    this.status = 'error';
                    this.errorMessage = err instanceof Error ? err.message : String(err);
                    this.emit();
                },
            );
        } catch (err) {
            if (token !== this.runToken) return;
            this.activeHandle = null;
            this.status = 'error';
            this.errorMessage = err instanceof Error ? err.message : String(err);
            this.emit();
        }
    }

    /**
     * Synthesize a quick sample clip to test the currently active TTS endpoint in settings.
     */
    async testVoice(sampleText = 'Spaceforge text-to-speech is ready.'): Promise<void> {
        await this.playSegments({
            title: 'Voice check',
            notePath: null,
            sourceSurface: 'summary',
            segments: [
                {
                    id: 'voice-test',
                    text: sampleText,
                    label: 'Voice check',
                    targetSurface: 'summary',
                },
            ],
        });
    }

    async fetchVoices(): Promise<TtsVoiceOption[]> {
        return listTtsVoices({ ...this.deps.getSettings() }, this.transport);
    }

    /**
     * Export the current loaded track segments into one combined audio file (vault or browser download).
     */
    async exportCurrentTrack(): Promise<string | null> {
        if (this.segments.length === 0) {
            new Notice('Load or play something before exporting audio.');
            return null;
        }
        const buffers: ArrayBuffer[] = [];
        let format: TtsAudioFormat = 'mp3';
        for (const seg of this.segments) {
            const audio = await this.loadChunkAudio(seg.text, false);
            buffers.push(audio.data);
            format = audio.format;
        }
        const total = buffers.reduce((sum, b) => sum + b.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const buf of buffers) {
            merged.set(new Uint8Array(buf), offset);
            offset += buf.byteLength;
        }

        const settings = this.deps.getSettings();
        const safeName = (this.title || 'spaceforge-audio')
            .replace(/[^a-zA-Z0-9._ -]+/g, '')
            .trim()
            .replace(/\s+/g, '-') || 'spaceforge-audio';
        const filename = `${safeName}-${Date.now()}.${format}`;

        const destination = settings.audioExportDestination;
        if ((destination === 'cache' || destination === 'vault') && this.deps.vaultAdapter?.writeBinary) {
            const folder = normalizePath(
                destination === 'cache' ? TTS_EXPORT_DIR : (settings.audioFolder || 'spaceforge/tts-audio'),
            );
            if (this.deps.vaultAdapter.mkdir && !(await this.deps.vaultAdapter.exists(folder))) {
                const segs = folder.split('/').filter(Boolean);
                let cur = '';
                for (const s of segs) {
                    cur = cur ? `${cur}/${s}` : s;
                    if (!(await this.deps.vaultAdapter.exists(cur))) {
                        await this.deps.vaultAdapter.mkdir(cur);
                    }
                }
            }
            const dest = `${folder}/${filename}`;
            await this.deps.vaultAdapter.writeBinary(dest, merged.buffer);
            new Notice(`Saved audio to ${dest}`);
            return dest;
        }

        if (typeof Blob !== 'undefined' && typeof document !== 'undefined' && typeof URL !== 'undefined') {
            const blob = new Blob([merged.buffer], { type: format === 'wav' ? 'audio/wav' : 'audio/mpeg' });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = filename;
            document.body.appendChild(anchor);
            anchor.click();
            document.body.removeChild(anchor);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            new Notice(`Downloaded ${filename}`);
            return filename;
        }
        return null;
    }

    /**
     * Resolve candidate paths where obsidian-aloud-tts saves its `data.json`.
     */
    private getAloudCandidatePaths(): string[] {
        const configDir = this.deps.vaultConfigDir?.trim();
        if (!configDir) return [];
        const custom = this.deps.getSettings().useVaultAloudSettingsPath?.trim();
        const candidates = [
            custom ? `${configDir}/${custom.replace(/^\/+/, '')}` : '',
            `${configDir}/plugins/aloud-tts/data.json`,
            `${configDir}/plugins/tts-aloud/data.json`,
        ].filter(Boolean);
        return [...new Set(candidates.map(p => normalizePath(p)))];
    }

    async detectAloudSettings(): Promise<{ path: string; preview: AloudImportPreview; raw: unknown } | null> {
        const adapter = this.deps.vaultAdapter;
        if (!adapter) return null;
        for (const candidate of this.getAloudCandidatePaths()) {
            try {
                if (!(await adapter.exists(candidate))) continue;
                const rawText = await adapter.read(candidate);
                const rawJson = JSON.parse(rawText) as unknown;
                const preview = detectAloudSettingsPreview(rawJson);
                if (preview) {
                    return { path: candidate, preview, raw: rawJson };
                }
            } catch {
                // Keep checking remaining candidates
            }
        }
        return null;
    }

    async importFromAloudSettings(): Promise<{ imported: boolean; sourcePath?: string; provider?: TtsProviderId }> {
        const detected = await this.detectAloudSettings();
        if (!detected) return { imported: false };
        const patch = parseAloudTtsSettings(detected.raw);
        if (!patch) return { imported: false };

        const target = this.deps.getSettings();
        Object.assign(target, patch);
        await this.deps.saveSettings?.();
        this.emit();
        return {
            imported: true,
            sourcePath: detected.path,
            provider: detected.preview.provider,
        };
    }

    destroy(): void {
        this.stopInternal(true);
        this.sink.destroy();
        this.listeners.clear();
    }
}

export interface ReadingTrack {
    title: string;
    notePath: string;
    sourceSurface: AloudSegment['targetSurface'];
    sourceId: string;
    location: string;
    headings?: { level: number; text: string }[][];
    segments: AloudSegment[];
}

/** Retain source context for display only. Never prepend headings to synthesis. */
function headingPaths(markdown: string, spans: { start: number }[]) {
    const headings: { start: number; level: number; text: string }[] = [];
    let fence = '';
    for (const match of markdown.matchAll(/^ {0,3}(\x60{3,}|~{3,}|#{1,6}(?=[ \t]))(.*)$/gm)) {
        const marker = match[1];
        if (fence) {
            if (marker.startsWith(fence) && !match[2].trim()) fence = '';
        } else if (marker.startsWith('#')) {
            const text = maskSpeechImages(match[2]).replace(/\s+#+\s*$/, '').trim();
            if (text) headings.push({ start: match.index, level: marker.length, text });
        } else fence = marker;
    }
    const path: typeof headings = [];
    let cursor = 0;
    return spans.map(span => {
        while (cursor < headings.length && headings[cursor].start <= span.start) {
            const heading = headings[cursor++];
            while (path.length && path[path.length - 1].level >= heading.level) path.pop();
            path.push(heading);
        }
        return path.slice();
    });
}

export function buildNoteTrack(options: {
    title: string; notePath: string; markdown: string; selectionFrom?: number; selectionTo?: number;
}, chunkType: TtsSettings['chunkType'], explicitSelection = false): ReadingTrack {
    const { title, notePath, markdown, selectionFrom: from = 0, selectionTo: to = 0 } = options;
    const range = explicitSelection
        ? { start: from, end: to, text: markdown.slice(from, to), mode: 'selection' }
        : resolveAutomaticNoteRange(markdown, options.selectionFrom, options.selectionTo);
    const input = range.start || range.end !== markdown.length
        ? maskSpeechImages(markdown).slice(range.start, range.end) : range.text;
    const spans = chunkTextWithOffsets(input, chunkType, range.start);
    return {
        headings: headingPaths(markdown, spans),
        title, notePath, sourceSurface: 'note', sourceId: `${range.mode}:${range.start}:${range.end}`,
        location: range.mode === 'selection' ? 'Selection' : range.mode === 'cursor-to-end' ? 'from Cursor' : 'Note',
        segments: spans.map((span, idx) => ({
            id: `note-${idx}-${span.start}`, text: span.spokenText, label: `${title} · Part ${idx + 1}`,
            targetSurface: 'note', noteRange: { start: span.start, end: span.end },
        })),
    };
}

export function matchesTrack(track: ReadingTrack, snapshot: TtsPlayerSnapshot): boolean {
    return snapshot.notePath === track.notePath && snapshot.sourceSurface === track.sourceSurface &&
        (!snapshot.sourceId || snapshot.sourceId === track.sourceId) &&
        snapshot.segments.length === track.segments.length &&
        track.segments.every((seg, i) => seg.id === snapshot.segments[i].id && seg.text === snapshot.segments[i].text);
}
