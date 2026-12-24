import { useCallback, useEffect, useState, type RefObject } from "react";

import { useNotifications } from "@/components/notifications/NotificationProvider";
import { pathKey, type FilePlayback, type FlatFile } from "@/design-system";

import { audioMime } from "./previews/previewKind";
import { SoundPlayer, type Playback } from "./soundPlayer";

/**
 * Plays the sounds of a file listing in place. Sounds scrolled into view are
 * fetched ahead, found by the `data-file-key` their tile or row carries inside
 * `rootRef`, which has to be the scroll container. A sound stops when it leaves
 * the listing, and nothing plays or is fetched while `enabled` is false.
 */
export function useSoundPreview({
  files,
  rootRef,
  view,
  enabled,
}: {
  files: FlatFile[];
  rootRef: RefObject<HTMLElement | null>;
  view: string;
  enabled: boolean;
}) {
  const { notify } = useNotifications();
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [player] = useState(() => new SoundPlayer(setPlayback));

  useEffect(() => () => player.release(), [player]);

  useEffect(() => {
    const root = rootRef.current;
    const sounds = new Map<string, FlatFile>();
    for (const file of files) {
      if (file.objectKey && audioMime(file)) sounds.set(pathKey(file.dir, file.name), file);
    }
    if (!enabled || !root || sounds.size === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const file = sounds.get((entry.target as HTMLElement).dataset.fileKey ?? "");
          if (!file) continue;
          if (entry.isIntersecting) player.preload(file);
          else player.cancelPreload(file);
        }
      },
      { root, rootMargin: "200px" },
    );
    for (const el of root.querySelectorAll<HTMLElement>("[data-file-key]")) {
      if (sounds.has(el.dataset.fileKey ?? "")) observer.observe(el);
    }
    return () => {
      observer.disconnect();
      for (const file of sounds.values()) player.cancelPreload(file);
    };
  }, [files, rootRef, view, enabled, player]);

  const playingKey = playback?.key;
  useEffect(() => {
    if (playingKey === undefined) return;
    const listed = files.some((file) => pathKey(file.dir, file.name) === playingKey);
    if (!enabled || !listed) player.pause();
  }, [files, enabled, playingKey, player]);

  const playbackOf = (file: FlatFile): FilePlayback | undefined => {
    if (!file.objectKey || !audioMime(file)) return undefined;
    return playback?.key === pathKey(file.dir, file.name) ? playback.status : "idle";
  };

  const toggle = useCallback(
    (file: FlatFile) => {
      player.toggle(pathKey(file.dir, file.name), file).catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "NotAllowedError") {
          notify({
            tone: "info",
            title: `${file.name} is ready`,
            message: "Click it again to play.",
          });
        } else {
          notify({ tone: "error", title: `Could not play ${file.name}` });
        }
      });
    },
    [player, notify],
  );

  return { playbackOf, toggle };
}
