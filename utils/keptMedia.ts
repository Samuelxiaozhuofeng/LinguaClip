// 片段媒体（docs/keep-audio.md §5「回听」）：原片不在时，用这一集的原声片段假扮看剧页的主播放器。
// 对上层只说原片的绝对秒（currentTime 读写、play / pause、paused、seeking、duration、playbackRate 与 timeupdate / play / pause /
// ended / seeking / seeked 事件），里面按清单换 <audio> 的片段文件、换算片段内偏移。换文件、跳到空档先停旧声音；
// 跳到没有片段的地方不出声（不加载整集，也没有整集可加载）。只用 useMarkReplay / WatchPage / 曝光追踪真正读写的那部分。
// 保留了视频画面（§4.1）时 element 是 <video>、fileOf 把片段换成同区间的视频片段（自带声音），其余一样。
import type { KeepAudioRow, KeepSeg } from './keepAudioPure';
import { pickKeptSeg } from './keepAudioCapsPure';

export class KeptMedia extends EventTarget {
  readonly audio: HTMLMediaElement;
  readonly readyState = 4;
  readonly ended = false;
  error: MediaError | null = null;
  private seg: KeepSeg | null = null;   // the file the audio element has (or is loading)
  private ready = false;                // that file's metadata is in: audio.currentTime means something
  private pos = 0;                      // where we are while nothing is loaded / loading
  private want = false;                 // asked to play
  private stopped = true;
  private loading = false;
  private token = 0;
  private rate = 1;
  private gone = false;
  private readonly fileOf: (seg: KeepSeg) => string;
  private readonly broken = new Set<string>();
  /** The element is showing a kept picture clip right now (not a sound piece standing in): 'picturechange' when it flips. */
  picture = false;

  constructor(
    private row: KeepAudioRow, private urlOf: (file: string) => Promise<string>,
    opts: { video?: boolean; fileOf?: (seg: KeepSeg) => string } = {},
  ) {
    super();
    // A kept picture clip that won't load (not on this computer, e.g. after a restore): that stretch falls back to its sound piece.
    const pick = opts.fileOf ?? (seg => seg.file);
    this.fileOf = seg => { const f = pick(seg); return this.broken.has(f) ? seg.file : f; };
    this.audio = document.createElement(opts.video ? 'video' : 'audio');
    this.audio.preload = 'auto';
    this.audio.addEventListener('timeupdate', () => { if (!this.loading) this.emit('timeupdate'); });
    this.audio.addEventListener('playing', () => { if (!this.loading) this.emit('playing'); });
    this.audio.addEventListener('ended', () => { if (!this.loading) this.halt(true); });
    this.audio.addEventListener('error', () => {
      if (this.gone || !this.audio.getAttribute('src')) return;
      const seg = this.seg;
      if (seg && this.fileOf(seg) !== seg.file) { // a picture clip failed: try the sound piece of the same stretch
        if (this.ready && !this.loading) this.pos = seg.from + this.audio.currentTime; // mid-play: go on from here
        this.broken.add(this.fileOf(seg));
        this.setPicture(false);
        this.seg = null;
        this.ready = false;
        this.loading = false;
        this.seekTo(this.pos); // keeps playing once it is in, if it was
        return;
      }
      this.error = this.audio.error;
      this.loading = false;
      this.seg = null; // the next seek loads it again
      this.ready = false;
      this.halt(false);
      this.emit('error');
    });
  }

  private emit(type: string) { if (!this.gone) this.dispatchEvent(new Event(type)); }
  private setPicture(v: boolean) { if (this.picture !== v) { this.picture = v; this.emit('picturechange'); } }
  private halt(ended: boolean) {
    this.want = false;
    this.audio.pause();
    if (!this.stopped) { this.stopped = true; this.emit('pause'); }
    if (ended) this.emit('ended');
  }

  get duration() { return this.row.media.dur; }
  get paused() { return this.stopped; }
  get seeking() { return this.loading; }
  get currentTime() { return this.seg && this.ready && !this.loading ? this.seg.from + this.audio.currentTime : this.pos; }
  set currentTime(t: number) { this.seekTo(Number.isFinite(t) ? Math.max(0, t) : 0); }
  get playbackRate() { return this.rate; }
  set playbackRate(r: number) { this.rate = r; this.audio.playbackRate = r; this.emit('ratechange'); }
  get defaultPlaybackRate() { return this.rate; }
  set defaultPlaybackRate(r: number) { this.audio.defaultPlaybackRate = r; }

  play(): Promise<void> {
    if (this.gone) return Promise.resolve();
    if (!this.seg) this.seekTo(this.pos);
    if (!this.seg) return Promise.resolve(); // a gap: nothing to play here
    this.want = true;
    if (this.stopped) { this.stopped = false; this.emit('play'); }
    if (this.loading) return Promise.resolve(); // starts once the file is in
    const me = this.token;
    // A play cut short by our own switch to another file is not a failure: that file starts when it is in.
    return this.audio.play().catch(e => { if (me === this.token) { this.halt(false); throw e; } });
  }

  pause() {
    this.want = false;
    this.audio.pause();
    if (!this.stopped) { this.stopped = true; this.emit('pause'); }
  }

  private seekTo(t: number) {
    this.pos = t;
    const seg = pickKeptSeg(this.row, t);
    this.emit('seeking');
    if (!seg) { // a gap: silence, never a neighbouring file's sound
      this.token++;
      this.loading = false;
      this.halt(false);
      this.emit('seeked');
      this.emit('timeupdate');
      return;
    }
    if (this.seg && this.fileOf(this.seg) === this.fileOf(seg)) {
      this.seg = seg;
      if (this.loading) return; // same file still loading: it lands on this.pos
      this.audio.currentTime = Math.max(0, t - seg.from);
      this.emit('seeked');
      this.emit('timeupdate');
      return;
    }
    // Another file: the old sound stops first.
    const me = ++this.token;
    this.audio.pause();
    this.seg = seg;
    this.ready = false;
    this.loading = true;
    this.setPicture(this.fileOf(seg) !== seg.file);
    this.urlOf(this.fileOf(seg)).then(url => {
      if (me !== this.token || this.gone) return;
      const onMeta = () => {
        if (me !== this.token || this.gone || !this.seg) return;
        this.ready = true;
        this.loading = false;
        this.audio.currentTime = Math.max(0, this.pos - this.seg.from);
        this.audio.playbackRate = this.rate;
        this.emit('seeked');
        this.emit('timeupdate');
        if (this.want && !this.stopped) this.audio.play().catch(() => { if (me === this.token) this.halt(false); });
      };
      this.audio.addEventListener('loadedmetadata', onMeta, { once: true });
      this.audio.src = url;
      this.audio.load();
    }, e => {
      if (me !== this.token) return;
      console.error('[keptMedia] no file:', e);
      this.loading = false;
      this.seg = null;
      this.halt(false);
      this.emit('error');
    });
  }

  /** The page is leaving: silence, let go of the file. */
  destroy() {
    this.token++;
    this.want = false;
    this.audio.pause();
    this.gone = true;
    this.audio.removeAttribute('src');
    this.audio.load();
  }
}
