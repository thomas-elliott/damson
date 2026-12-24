let stopCurrent: (() => void) | undefined;

/** Take over sound output: whichever player claimed it before is stopped with the callback it gave. */
export function claimPlayback(stop: () => void): void {
  if (stopCurrent !== stop) stopCurrent?.();
  stopCurrent = stop;
}

/** Give up a claim, so a player that has gone away is not called again. */
export function releasePlayback(stop: () => void): void {
  if (stopCurrent === stop) stopCurrent = undefined;
}
