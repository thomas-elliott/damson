import { Loader2, Pause, Play } from "lucide-react";

import { cn } from "@/design-system/utils";

/** Where a sound that can be played in place has got to. */
export type FilePlayback = "idle" | "loading" | "playing";

/** The accessible name of the control that plays or pauses a file. */
export function playbackLabel(playback: FilePlayback, name: string): string {
  if (playback === "loading") return `Loading ${name}`;
  return `${playback === "playing" ? "Pause" : "Play"} ${name}`;
}

/** Play, loading or pause glyph for a sound's current state. */
export function PlaybackIcon({
  playback,
  className,
}: {
  playback: FilePlayback;
  className?: string;
}) {
  if (playback === "loading") {
    return <Loader2 aria-hidden className={cn("animate-spin", className)} />;
  }
  if (playback === "playing") return <Pause aria-hidden className={className} />;
  return <Play aria-hidden className={className} />;
}
