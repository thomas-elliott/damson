import { fetchBlob } from "@/api";
import type { FileNode } from "@/design-system";
import { claimPlayback, releasePlayback } from "@/lib/exclusivePlayback";

import { audioMime } from "./previews/previewKind";

const MIB = 1024 * 1024;
/** Larger sounds are fetched only when they are played. */
const PRELOAD_MAX_BYTES = 10 * MIB;
const CACHE_MAX_BYTES = 128 * MIB;
const PRELOAD_CONCURRENCY = 3;
const FETCH_TIMEOUT_MS = 120_000;

/** The sound being fetched or played, by the key its caller gave. */
export interface Playback {
  key: string;
  status: "loading" | "playing";
}

/**
 * Plays one sound file at a time, from bytes fetched ahead where it can. The
 * fetched sounds are kept up to a byte budget, least recently used dropped
 * first. After `release` the player holds nothing and can be used again.
 */
export class SoundPlayer {
  private readonly audio = new Audio();
  private readonly ready = new Map<string, { url: string; size: number }>();
  private readonly loading = new Map<
    string,
    { promise: Promise<string>; controller: AbortController }
  >();
  private readonly waiting = new Map<string, FileNode>();
  private current: Playback | null = null;
  private source: { key: string; objectKey: string } | undefined;
  private request = 0;

  constructor(private readonly onChange: (playback: Playback | null) => void) {
    const settle = () => {
      if (this.current?.status === "playing" && (this.audio.paused || this.audio.ended)) {
        this.set(null);
      }
    };
    this.audio.addEventListener("pause", settle);
    this.audio.addEventListener("ended", settle);
  }

  /** Queue a sound to be fetched before it is asked for. Large files are skipped. */
  preload(node: FileNode): void {
    const { objectKey } = node;
    if (!objectKey || node.size > PRELOAD_MAX_BYTES) return;
    if (this.ready.has(objectKey) || this.loading.has(objectKey)) return;
    this.waiting.set(objectKey, node);
    this.pump();
  }

  /** Drop a queued sound whose fetch has not started. */
  cancelPreload(node: FileNode): void {
    if (node.objectKey) this.waiting.delete(node.objectKey);
  }

  /**
   * Play a sound, or pause it if it is the one playing. A paused sound resumes
   * where it stopped. A sound already fetched starts within the call, because
   * Safari refuses to play once the click that asked for it is over. Rejects
   * when the sound can't be fetched or played.
   */
  async toggle(key: string, node: FileNode): Promise<void> {
    if (this.current?.key === key) {
      this.pause();
      return;
    }
    const { objectKey } = node;
    if (!objectKey) return;
    const request = ++this.request;
    if (this.source) this.audio.pause();
    this.set({ key, status: "loading" });
    try {
      const url = this.fetched(objectKey) ?? (await this.load(node, objectKey));
      if (request !== this.request) return;
      if (this.source?.key !== key || this.source.objectKey !== objectKey) {
        this.source = { key, objectKey };
        this.audio.src = url;
      }
      claimPlayback(this.pause);
      await this.audio.play();
      if (request === this.request) this.set({ key, status: "playing" });
    } catch (err) {
      if (request !== this.request) return;
      this.set(null);
      throw err;
    }
  }

  /** Pause, keeping the position. A sound still being fetched no longer plays on arrival. */
  readonly pause = (): void => {
    this.request++;
    if (this.source) this.audio.pause();
    this.set(null);
  };

  /** Stop, abandon every fetch and free the fetched sounds. */
  release(): void {
    this.pause();
    releasePlayback(this.pause);
    this.waiting.clear();
    for (const { controller } of this.loading.values()) controller.abort();
    this.loading.clear();
    this.audio.removeAttribute("src");
    this.source = undefined;
    for (const { url } of this.ready.values()) URL.revokeObjectURL(url);
    this.ready.clear();
  }

  private set(next: Playback | null): void {
    if (this.current === next) return;
    this.current = next;
    this.onChange(next);
  }

  private fetched(objectKey: string): string | undefined {
    const entry = this.ready.get(objectKey);
    if (!entry) return undefined;
    this.ready.delete(objectKey);
    this.ready.set(objectKey, entry);
    return entry.url;
  }

  private pump(): void {
    for (const [objectKey, node] of this.waiting) {
      if (this.loading.size >= PRELOAD_CONCURRENCY) return;
      this.waiting.delete(objectKey);
      this.load(node, objectKey).catch(() => {});
    }
  }

  private load(node: FileNode, objectKey: string): Promise<string> {
    const pending = this.loading.get(objectKey);
    if (pending) return pending.promise;
    this.waiting.delete(objectKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    const promise = fetchBlob(`/api/files/${objectKey}`, audioMime(node), controller.signal)
      .then((blob) => {
        controller.signal.throwIfAborted();
        const url = URL.createObjectURL(blob);
        this.ready.set(objectKey, { url, size: blob.size });
        this.evict(objectKey);
        return url;
      })
      .finally(() => {
        clearTimeout(timer);
        if (this.loading.get(objectKey)?.controller === controller) {
          this.loading.delete(objectKey);
          this.pump();
        }
      });
    this.loading.set(objectKey, { promise, controller });
    return promise;
  }

  private evict(added: string): void {
    let total = 0;
    for (const { size } of this.ready.values()) total += size;
    for (const [objectKey, { url, size }] of this.ready) {
      if (total <= CACHE_MAX_BYTES) return;
      if (objectKey === added || objectKey === this.source?.objectKey) continue;
      URL.revokeObjectURL(url);
      this.ready.delete(objectKey);
      total -= size;
    }
  }
}
