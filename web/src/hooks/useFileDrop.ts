import { useRef, useState, type DragEvent } from "react";
import { useDropzone, type DropzoneOptions } from "react-dropzone";

interface FileDropOptions extends Pick<DropzoneOptions, "disabled" | "noDragEventsBubbling"> {
  onFiles: (files: File[]) => void;
  onReadError: () => void;
}

/**
 * A drop area that opens the file picker only through `open`. `reading` is true from the moment
 * files are dropped until they reach `onFiles`, which can take seconds for a large folder. A drop
 * made while another is being read replaces it.
 */
export function useFileDrop({ onFiles, onReadError, ...options }: FileDropOptions) {
  const [reading, setReading] = useState(false);
  const latestDrop = useRef<unknown>(null);
  const dropzone = useDropzone({
    ...options,
    noClick: true,
    noKeyboard: true,
    onDrop: (files, _rejections, event) => {
      const superseded = latestDrop.current !== null && latestDrop.current !== event;
      if (superseded) return;
      latestDrop.current = null;
      setReading(false);
      onFiles(files);
    },
    onError: () => {
      latestDrop.current = null;
      setReading(false);
      onReadError();
    },
  });

  const dropProps = {
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!Array.from(event.dataTransfer.types).includes("Files")) return;
      latestDrop.current = event;
      setReading(true);
    },
  };

  return { ...dropzone, reading, dropProps };
}
