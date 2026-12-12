import { Mp3Buffer, SectionStream } from './tts-media-buffer';
import { playbackRate as normalizeRate } from '../../models/tts';
import type { TtsSynthesizedAudio } from './tts-providers';

export interface MediaClock {
    seconds: number;
    duration: number;
    advancing: boolean;
}

export interface TtsPlaybackHandle {
    bufferedSections?: boolean;
    clock?(): MediaClock;
    seekSection?(index: number): boolean;
    seek?(seconds: number): void;
    onClock?(listener: () => void): () => void;
    actualRate?(): number;
    pause(): void;
    resume(): Promise<void>;
    stop(): void;
    setRate(rate: number): void;
    finished: Promise<'ended' | 'stopped'>;
}

export interface TtsAudioSink {
    playChunk(audio: TtsSynthesizedAudio, playbackRate: number, paused?: boolean, stream?: SectionStream): TtsPlaybackHandle;
    destroy(): void;
}

/**
 * Browser HTMLAudioElement playback sink supporting MP3 & WAV with variable playbackRate
 * and deterministic Blob URL cleanup.
 */
export class HtmlAudioTtsSink implements TtsAudioSink {
    private activeStop: (() => void) | null = null;

    playChunk(audio: TtsSynthesizedAudio, playbackRate: number, paused = false, stream?: SectionStream): TtsPlaybackHandle {
        this.activeStop?.();

        if (typeof Audio === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
            return {
                pause: () => undefined,
                resume: () => Promise.resolve(),
                stop: () => undefined,
                setRate: () => undefined,
                finished: Promise.resolve('stopped'),
            };
        }

        const mime = audio.format === 'wav' ? 'audio/wav' : 'audio/mpeg';
        const source = stream && stream.first + 1 < stream.count && audio.format === 'mp3' &&
            typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/mpeg')
            ? new MediaSource() : undefined;
        const objectUrl = URL.createObjectURL(source ?? new Blob([audio.data], { type: mime }));
        let buffer: Mp3Buffer | undefined;
        const element = new Audio(objectUrl);
        const setRate = (value: number) => {
            try { element.playbackRate = normalizeRate(value); }
            catch { element.playbackRate = 1; }
            buffer?.tick();
        };
        setRate(playbackRate);
        const listeners = new Set<() => void>();
        const events = ['play', 'playing', 'waiting', 'pause', 'seeking', 'seeked', 'loadedmetadata', 'durationchange', 'timeupdate'];
        const notify = () => {
            buffer?.tick();
            for (const listener of Array.from(listeners)) listener();
        };
        events.forEach(event => element.addEventListener(event, notify));
        if ('preservesPitch' in element) {
            (element as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
        }

        let settled = false;
        let resolveFinished!: (reason: 'ended' | 'stopped') => void;
        let rejectFinished!: (err: Error) => void;
        const finished = new Promise<'ended' | 'stopped'>((resolve, reject) => {
            resolveFinished = resolve;
            rejectFinished = reject;
        });

        const cleanup = () => {
            buffer?.destroy();
            listeners.clear();
            events.forEach(event => element.removeEventListener(event, notify));
            element.removeEventListener('ended', onEnded);
            element.removeEventListener('error', onError);
            try {
                element.pause();
                element.removeAttribute('src');
                element.load();
            } catch {
                // Ignore DOM teardown edge cases
            }
            try {
                URL.revokeObjectURL(objectUrl);
            } catch {
                // Ignore revoke errors
            }
            if (this.activeStop === stop) {
                this.activeStop = null;
            }
        };

        const onEnded = () => {
            if (settled) return;
            buffer?.tick();
            settled = true;
            cleanup();
            resolveFinished('ended');
        };

        const onError = () => {
            if (settled) return;
            settled = true;
            const code = element.error?.code ?? 0;
            cleanup();
            rejectFinished(new Error(`Audio playback error (media code ${code})`));
        };

        const stop = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolveFinished('stopped');
        };

        if (source && stream) buffer = new Mp3Buffer(source, element, audio, stream, notify, onError);
        this.activeStop = stop;
        element.addEventListener('ended', onEnded);
        element.addEventListener('error', onError);

        if (!paused) void element.play().catch((err: unknown) => {
            if (settled || (err instanceof Error && err.name === 'AbortError')) return;
            settled = true;
            cleanup();
            rejectFinished(err instanceof Error ? err : new Error(String(err)));
        });

        return {
            pause: () => {
                if (!settled) element.pause();
            },
            resume: async () => {
                if (!settled) {
                    await element.play();
                }
            },
            stop,
            setRate,
            actualRate: () => element.playbackRate,
            bufferedSections: !!buffer,
            clock: () => ({ ...(buffer?.clock() ?? { seconds: element.currentTime, duration: element.duration }),
                advancing: !element.paused && !element.seeking && element.readyState >= 3 }),
            seekSection: index => buffer?.seekSection(index) ?? false,
            seek: seconds => {
                if (settled || !Number.isFinite(seconds)) return;
                if (buffer) buffer.seek(seconds);
                else if (Number.isFinite(element.duration)) {
                    element.currentTime = Math.max(0, Math.min(element.duration, seconds));
                }
            },
            onClock: listener => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            finished,
        };
    }

    destroy(): void {
        this.activeStop?.();
        this.activeStop = null;
    }
}
