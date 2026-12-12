import { Menu, setIcon } from 'obsidian';
import {
    audioTimeline, Mode, readingUnits, ReadingUnit, recognitionPoint,
    silentTimeline, SILENT_BASE_WPM, unitIndex, validTimings,
} from '../services/tts/focus-timeline';
import { matchesTrack, ReadingTrack, TtsPlayerService, TtsPlayerSnapshot } from '../services/tts/tts-player-service';
import { FocusTransport, paceMenu, TtsPlayerBar } from './tts-player-bar';

/** A presentation of one captured track. Audio always belongs to the shared player. */
export class FocusReader implements FocusTransport {
    readonly root: HTMLElement;
    private readonly stage: HTMLElement;
    private readonly line: HTMLElement;
    private readonly location: HTMLElement;
    private readonly status: HTMLElement;
    private readonly mode: HTMLSelectElement;
    private readonly alternate: HTMLButtonElement;
    private readonly orp: HTMLButtonElement;
    private win: Window;
    private doc: Document;
    private observer?: ResizeObserver;
    private readonly unsubscribe: () => void;
    private unwatch?: () => void;
    private frame = 0;
    private timer?: number;
    private index = 0;
    private unit = -1;
    private painted?: { text: string; start?: number; end?: number; mode: Mode; orp: boolean };
    private units: ReadingUnit[] = [];
    private duration = 0;
    private position = 0;
    private lastTick = 0;
    private silent = false;
    private audioStart?: { index: number; offset: number };
    private ignorePaused = false;
    private running = false;
    private completed = false;
    private attached = false;
    private quality = '';
    private destroyed = false;

    constructor(host: HTMLElement, public track: ReadingTrack, private player: TtsPlayerService,
        private bar: TtsPlayerBar, private close: () => void) {
        const root = this.root = host.createDiv('sf-focus');
        this.doc = root.ownerDocument;
        this.win = this.doc?.defaultView ?? window;
        root.tabIndex = 0;
        root.setAttribute('role', 'region');
        root.setAttribute('aria-label', 'Focus reading');
        root.setAttribute('data-tooltip-classes', 'sf-strip-quiet');
        const header = root.createDiv('sf-focus-head');
        this.location = header.createDiv('sf-focus-location');
        this.mode = header.createEl('select', { cls: 'dropdown', attr: { 'aria-label': 'Reading mode', 'data-tooltip-classes': 'sf-strip-quiet' } });
        for (const mode of ['Word', 'Phrase', 'Sentence']) this.mode.createEl('option', { text: mode, value: mode });
        this.mode.value = this.settings.focusMode;
        this.mode.addEventListener('change', () => {
            this.settings.focusMode = this.mode.value as Mode;
            player.savePreferences();
            this.rebuild();
        });
        this.orp = this.button(header, 'ORP', 'Highlight one recognition letter', () => {
            this.settings.focusOrp = !this.settings.focusOrp;
            player.savePreferences();
            this.rebuild();
        });
        this.button(header, 'ellipsis', 'Reading options', e => this.menu(e));
        this.button(header, 'x', 'Close Focus', close);

        this.stage = root.createDiv('sf-focus-stage');
        this.line = this.stage.createDiv('sf-focus-line');
        this.line.setAttribute('dir', 'auto');
        this.status = root.createDiv('sf-focus-status');
        this.status.setAttribute('role', 'status');
        const nav = root.createDiv('sf-focus-nav');
        bar.present(nav, this);
        this.alternate = nav.createEl('button', { cls: 'sf-focus-switch', attr: { type: 'button' } });
        this.alternate.addEventListener('click', () => {
            if (this.useSilent) this.listen();
            else this.startSilent();
        });
        root.addEventListener('keydown', this.keydown);
        this.bindHost();
        this.ignorePaused = this.settings.focusSilent;
        this.unsubscribe = player.subscribe(snapshot => this.sync(snapshot));
        root.focus({ preventScroll: true });
    }

    private bindHost(): void {
        this.doc?.addEventListener('visibilitychange', this.visibility);
        const Observer = this.doc?.defaultView?.ResizeObserver;
        if (Observer) {
            this.observer = new Observer(() => this.align());
            this.observer.observe(this.stage);
            this.observer.observe(this.line);
        }
        this.doc?.fonts?.addEventListener('loadingdone', this.align);
    }

    private clearTimer(): void {
        if (this.timer !== undefined) this.win.clearTimeout(this.timer);
        this.timer = undefined;
    }

    private releaseHost(): void {
        this.clearTimer();
        if (this.frame) this.win.cancelAnimationFrame(this.frame);
        this.frame = 0;
        this.observer?.disconnect();
        this.doc?.fonts?.removeEventListener('loadingdone', this.align);
        this.doc?.removeEventListener('visibilitychange', this.visibility);
    }

    moved(): void {
        if (this.doc !== this.root.ownerDocument) {
            this.releaseHost();
            this.doc = this.root.ownerDocument;
            this.win = this.doc.defaultView ?? window;
            this.lastTick = this.win.performance.now();
            this.bindHost();
            this.sample();
        }
        this.align();
    }

    private get settings() { return this.player.getSettings(); }
    private get text() {
        const segment = this.track.segments[this.index];
        // Preview the content, without the spoken introduction ("Summary:", "Tutor:", ...).
        if (this.idle && segment?.summaryTarget?.kind === 'title') return segment.label;
        if (this.idle && segment?.targetSurface === 'tutor') return segment.text.replace(/^(Tutor|You):\s*/, '');
        return segment?.text ?? '';
    }
    private get idle() { return !this.silent && !this.attached && !this.completed; }

    private get useSilent() { return this.idle ? this.settings.focusSilent : this.silent; }

    private remember(silent: boolean): void {
        if (this.settings.focusSilent === silent) return;
        this.settings.focusSilent = silent;
        this.player.savePreferences();
    }

    /** Follow review navigation without starting either transport. */
    replaceTrack(track: ReadingTrack): void {
        this.track = track;
        this.silent = this.running = this.completed = this.attached = false;
        this.ignorePaused = this.settings.focusSilent;
        this.index = this.position = 0;
        this.audioStart = undefined;
        this.painted = undefined;
        this.units = [];
        this.sync(this.player.getSnapshot());
    }

    private button(parent: HTMLElement, icon: string, label: string, action: (e: MouseEvent) => void) {
        const button = parent.createEl('button', { cls: 'clickable-icon', attr: { type: 'button', 'data-tooltip-classes': 'sf-strip-quiet', 'aria-label': label } });
        if (icon === 'ORP') button.setText(icon);
        else setIcon(button, icon);
        button.addEventListener('click', action);
        return button;
    }

    private sync(snapshot: TtsPlayerSnapshot): void {
        if (this.destroyed) return;
        const playing = snapshot.status === 'playing' || snapshot.status === 'loading';
        const same = matchesTrack(this.track, snapshot);
        if (this.silent && !playing) return;
        if (same && playing) this.ignorePaused = false;
        if (same && snapshot.status === 'error' && this.audioStart) {
            const { index, offset } = this.audioStart;
            this.audioStart = undefined;
            this.index = index;
            this.silent = true;
            this.remember(true);
            this.attached = this.running = this.completed = false;
            this.position = this.silentSeconds(offset);
            this.rebuild();
            this.status.setText(snapshot.errorMessage || 'Audio unavailable');
            return;
        }
        if (!same && this.idle && this.units.length) {
            this.controls();
            return;
        }
        if (playing) this.silent = false;
        this.unwatch?.();
        this.attached = same && (playing || (!this.ignorePaused && snapshot.status === 'paused'));
        this.running = this.attached && playing;
        this.completed = same && !!snapshot.completed;
        this.index = (this.attached || this.completed) ? Math.max(0, snapshot.currentIndex) : 0;
        this.position = 0;
        if (this.attached) this.unwatch = this.player.watchClock(this.sample);
        this.rebuild();
        if (same && snapshot.status === 'error') this.status.setText(snapshot.errorMessage || 'Audio unavailable');
    }

    private rebuild(): void {
        const clock = this.attached ? this.player.clock() : undefined;
        const local = this.attached ? undefined : silentTimeline(this.text);
        this.duration = local?.duration ?? (clock?.duration || 0);
        const words = local?.words ?? audioTimeline(this.text, clock?.marks, this.duration, true);
        this.quality = this.silent ? 'Silent' : !this.attached ? '' : !words.length ? 'Section'
            : validTimings(this.text, clock?.marks, this.duration) ? 'Timed' : 'Estimated';
        // Until metadata arrives, use lexical boundaries for a static preview only.
        const boundaries = words.length ? words : silentTimeline(this.text).words;
        this.units = readingUnits(this.text, boundaries, this.settings.focusMode);
        if (this.attached && this.audioStart?.index === this.index && words.length) {
            const offset = this.audioStart.offset;
            this.audioStart = undefined;
            const word = words.find(w => w.end > offset);
            if (word) this.player.seek(word.seconds);
        }
        this.unit = -2;
        this.controls();
        this.sample();
    }

    private controls(): void {
        const count = this.track.segments.length;
        this.root.toggleClass('is-start', this.idle);
        this.root.toggleClass('is-complete', this.completed);
        this.root.toggleClass('is-sentence', this.settings.focusMode === 'Sentence');
        this.root.toggleClass('is-empty', !count);
        this.location.empty();
        const source = this.location.createSpan('sf-focus-crumb');
        source.setText(`${this.track.location === 'from Cursor' ? 'Cursor' : this.track.location} · ${this.track.title}`);
        for (const heading of this.track.headings?.[this.index] ?? []) {
            const crumb = this.location.createSpan('sf-focus-crumb');
            crumb.createSpan({ cls: 'sf-focus-level', text: 'H' + heading.level });
            crumb.createSpan({ text: heading.text }).setAttribute('dir', 'auto');
        }
        this.orp.setAttribute('aria-pressed', String(this.settings.focusOrp));
        const state = this.completed ? 'Finished' : this.running ? 'Reading' : this.idle ? '' : 'Paused';
        const status = count ? [state, this.quality, `${this.index + 1} / ${count}`].filter(Boolean).join(' · ') : '';
        if (this.status.textContent !== status) this.status.setText(status);
        const audio = `Play ${this.track.location}`;
        const primary = this.useSilent ? 'Read Silently' : audio;
        const label = this.completed ? 'Read Again' : this.running ? 'Pause' : this.idle ? primary : 'Resume';
        this.alternate.setText(this.useSilent ? (this.idle ? audio : 'Listen') : 'Read Silently');
        this.bar.updateFocus(label, this.running, this.useSilent ? `${this.settings.focusWpm} WPM` : `${this.settings.playbackSpeed}×`, this.index, count);
    }

    private visibility = () => {
        if (this.doc.hidden && this.silent) this.pauseSilent();
        this.sample();
    };

    private sample = () => {
        if (this.destroyed) return;
        this.clearTimer();
        const clock = this.attached ? this.player.clock() : undefined;
        if (clock && (clock.duration || 0) !== this.duration) {
            this.rebuild();
            return;
        }
        if (clock) this.position = clock.seconds;
        if (this.silent && this.running) {
            this.advanceTime();
            if (this.position >= this.duration) {
                if (this.index + 1 < this.track.segments.length) {
                    this.part(1);
                    return;
                }
                this.completed = true;
                this.running = false;
                this.controls();
            }
        }
        // Keep the passage visible during the provider's initial silence, with no early active cue.
        const preview = this.quality === 'Section';
        const next = this.completed ? Math.max(0, this.units.length - 1)
            : preview ? Math.max(0, this.units.findIndex(u => u.end > (this.audioStart?.offset ?? 0)))
            : unitIndex(this.units, this.position);
        if (this.unit !== next) {
            this.unit = next;
            this.paint(this.units[next]);
        }
        if (this.frame && (!this.running || this.doc?.hidden || !clock?.advancing)) {
            this.win.cancelAnimationFrame(this.frame);
            this.frame = 0;
        }
        if (!this.running || this.doc?.hidden) return;
        if (this.silent) {
            // Use the monotonic clock for elapsed time. Wake only when the visible unit changes,
            // even on desktop windows where Chromium suspends animation frames.
            const boundary = this.units[next + 1]?.seconds ?? this.duration;
            const delay = (boundary - this.position) * 1000 * SILENT_BASE_WPM / this.settings.focusWpm;
            this.timer = this.win.setTimeout(this.sample, Math.max(1, Math.ceil(delay)));
        } else if (!preview && !this.frame && clock?.advancing) {
            this.frame = this.win.requestAnimationFrame(() => {
                this.frame = 0;
                this.sample();
            });
        }
    };

    private advanceTime(): void {
        const now = this.win.performance.now();
        this.position += (now - this.lastTick) / 1000 * this.settings.focusWpm / SILENT_BASE_WPM;
        this.lastTick = now;
    }

    private paint(unit?: ReadingUnit): void {
        const line = this.line;
        const sentence = this.settings.focusMode === 'Sentence';
        const text = this.text;
        // Loading, playing and metadata notifications can describe the same visible unit.
        const { focusMode: mode, focusOrp: orp } = this.settings;
        const previous = this.painted;
        if (previous && previous.text === text && previous.mode === mode && previous.orp === orp &&
            previous.start === unit?.start && previous.end === unit?.end) return;
        this.painted = { text, mode, orp, start: unit?.start, end: unit?.end };
        line.empty();
        if (!unit) {
            const first = this.units[0];
            const end = sentence ? first?.sentenceEnd : first?.end;
            line.setText(text.slice(0, end).trimEnd() || 'Nothing readable here yet.');
        } else {
            if (sentence) line.createSpan({ text: text.slice(unit.sentence, unit.start) });
            const active = sentence ? line.createSpan('sf-focus-active') : line;
            const value = text.slice(unit.start, unit.end).trimEnd();
            const cue = this.settings.focusOrp && recognitionPoint(value);
            if (cue) {
                active.createSpan({ text: value.slice(0, cue.index) });
                active.createSpan({ cls: 'sf-focus-cue', text: cue.segment });
                active.createSpan({ text: value.slice(cue.index + cue.segment.length) });
            } else active.setText(value);
            if (sentence) line.createSpan({ text: text.slice(unit.start + value.length, unit.sentenceEnd) });
        }
        this.align();
        const active = line.querySelector<HTMLElement>('.sf-focus-active');
        if (active && typeof active.getBoundingClientRect === 'function') {
            const box = active.getBoundingClientRect();
            const stage = this.stage.getBoundingClientRect();
            if (box.top < stage.top || box.bottom > stage.bottom) this.stage.scrollTop += box.top - stage.top - stage.height / 2;
        } else this.stage.scrollTop = 0;
    }

    private align = () => {
        const cue = this.settings.focusMode !== 'Sentence' && this.line.querySelector<HTMLElement>('.sf-focus-cue');
        let offset = 0;
        let pinned = false;
        if (cue && typeof cue.getBoundingClientRect === 'function') {
            const glyph = cue.getBoundingClientRect();
            const box = this.line.getBoundingClientRect();
            const shift = box.left + box.width / 2 - glyph.left - glyph.width / 2;
            pinned = this.line.getClientRects().length === 1 && box.height <= glyph.height * 1.75 && box.width + 2 * Math.abs(shift) <= this.stage.clientWidth && cue.getClientRects().length === 1;
            if (pinned) offset = shift;
        }
        this.stage.toggleClass('is-pinned', pinned);
        this.line.setCssProps({ '--sf-cue-shift': `${offset}px` });
    };

    private silentSeconds(offset: number): number {
        return silentTimeline(this.text).words.find(word => word.end > offset)?.seconds ?? 0;
    }

    startSilent(): void {
        if (!this.text) return;
        const offset = this.audioStart?.offset ?? this.units[this.unit]?.start ?? 0;
        const replay = this.completed;
        this.remember(true);
        this.audioStart = undefined;
        this.unwatch?.();
        this.attached = false;
        this.silent = true;
        this.player.pause();
        this.running = true;
        if (replay) this.index = 0;
        this.completed = false;
        this.position = replay ? 0 : this.silentSeconds(offset);
        this.lastTick = this.win.performance.now();
        this.rebuild();
        this.root.focus({ preventScroll: true });
    }

    private pauseSilent(): void {
        if (this.running) this.advanceTime();
        this.running = false;
        this.controls();
        this.sample();
    }

    listen(): void {
        if (!this.text) return;
        const snapshot = this.player.getSnapshot();
        this.remember(false);
        this.ignorePaused = false;
        const startIndex = this.completed ? 0 : this.index;
        if (this.silent && !this.completed) {
            this.audioStart = { index: startIndex, offset: this.units[this.unit]?.start ?? 0 };
        }
        this.clearTimer();
        this.silent = false;
        if (this.attached || (matchesTrack(this.track, snapshot) &&
            startIndex === snapshot.currentIndex && snapshot.status === 'paused')) {
            void this.player.togglePlayPause();
            return;
        }
        void this.player.playSegments({ ...this.track, sourceMode: this.track.sourceSurface, startIndex });
    }

    toggle(): void {
        if (!this.useSilent) this.listen();
        else if (this.idle) this.startSilent();
        else if (this.running) this.pauseSilent();
        else if (this.completed) this.startSilent();
        else {
            this.running = true;
            this.lastTick = this.win.performance.now();
            this.controls();
            this.sample();
        }
    }

    part(delta: number): void {
        const index = this.index + delta;
        if (!this.track.segments[index]) return;
        if (this.attached || (this.completed && !this.silent)) {
            this.audioStart = undefined;
            void this.player.jumpTo(index);
        } else {
            this.index = index;
            this.position = 0;
            this.completed = false;
            this.lastTick = this.win.performance.now();
            this.rebuild();
        }
    }

    private step(delta: number, sentence = false): void {
        if (this.quality === 'Section') return;
        const unit = this.units[this.unit];
        if (!unit) return;
        let index = this.unit;
        if (sentence) {
            while (index > 0 && this.units[index - 1].sentence === unit.sentence) index--;
            if (delta > 0) while (this.units[index]?.sentence === unit.sentence) index++;
            if (delta < 0 && index === 0 && this.index > 0) {
                this.part(-1);
                return;
            }
            if (delta < 0 && index > 0) {
                index--;
                while (index > 0 && this.units[index - 1].sentence === this.units[index].sentence) index--;
            }
        } else index += delta;
        const target = this.units[index];
        if (!target) {
            if (this.track.segments[this.index + delta]) this.part(delta);
            return;
        }
        this.completed = false;
        this.position = target.seconds;
        this.lastTick = this.win.performance.now();
        if (this.attached) this.player.seek(target.seconds);
        this.controls();
        this.sample();
    }

    pace(event: MouseEvent): void {
        const silent = this.useSilent;
        paceMenu(event, silent ? this.settings.focusWpm : this.settings.playbackSpeed, value => {
            if (this.destroyed) return;
            if (silent) {
                if (this.running) this.advanceTime();
                this.settings.focusWpm = Math.min(500, Math.max(100, value));
                this.player.savePreferences();
                this.controls();
                this.sample();
            } else this.player.setPlaybackRate(value);
        }, silent);
    }

    private menu(event: MouseEvent): void {
        const menu = new Menu();
        const add = (title: string, action: () => void) => menu.addItem(item => item.setTitle(title).onClick(action));
        if (this.idle) add(this.useSilent ? 'Reading pace' : 'Playback speed', () => this.pace(event));
        if (!this.idle && !this.completed && this.quality !== 'Section' && this.units.length) {
            add('Previous sentence', () => this.step(-1, true));
            add('Replay sentence', () => this.step(0, true));
            add('Next sentence', () => this.step(1, true));
        }
        if (this.attached || (this.completed && !this.silent)) {
            add('Save this audio', () => { void this.player.exportCurrentTrack(); });
            add('Stop', () => this.player.stop());
        }
        menu.showAtMouseEvent(event);
    }

    private keydown = (event: KeyboardEvent) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
        if (event.key === 'Escape') this.close();
        else if (event.target !== this.root) return;
        else if (event.key === ' ') {
            if (!event.repeat) this.toggle();
        } else if (!this.running && !this.idle && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
            this.step(event.key === 'ArrowRight' ? 1 : -1);
        } else return;
        event.preventDefault();
        event.stopPropagation();
    };

    destroy(): void {
        this.destroyed = true;
        this.running = false;
        this.releaseHost();
        this.unsubscribe();
        this.unwatch?.();
        this.bar.present(null, null);
        this.root.remove();
    }
}
