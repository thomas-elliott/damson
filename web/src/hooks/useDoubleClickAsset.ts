import { useRef, type MouseEvent, type PointerEvent } from "react";

const MAX_INTERVAL_MS = 500;
const MAX_DISTANCE_PX = 8;

interface Press {
  id: number;
  time: number;
  x: number;
  y: number;
}

/**
 * Props for an element holding asset cards and whatever opens beside them. Clicking a card, then
 * pressing again quickly in the same place, calls `open` with that card's asset, even when the
 * first click moved the cards or put a panel under the pointer. Keyboard activation never counts.
 */
export function useDoubleClickAsset(open: (id: number) => void) {
  const first = useRef<Press | null>(null);
  const openedAt = useRef(-Infinity);

  return {
    onPointerDownCapture: (event: PointerEvent<HTMLElement>) => {
      const previous = first.current;
      first.current = null;
      if (!previous || event.button !== 0) return;
      const { timeStamp, clientX, clientY } = event;
      if (timeStamp - previous.time > MAX_INTERVAL_MS) return;
      if (Math.hypot(clientX - previous.x, clientY - previous.y) > MAX_DISTANCE_PX) return;
      event.preventDefault();
      event.stopPropagation();
      openedAt.current = timeStamp;
      open(previous.id);
    },
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      if (event.detail === 0) return;
      const { timeStamp: time, clientX: x, clientY: y } = event;
      if (time - openedAt.current <= MAX_INTERVAL_MS) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const card = (event.target as Element).closest<HTMLElement>("[data-asset-id]");
      first.current = card ? { id: Number(card.dataset.assetId), time, x, y } : null;
    },
  };
}
