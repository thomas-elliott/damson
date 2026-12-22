import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";

import { CreatePackDialog } from "@/components/CreatePackDialog";
import { useNotifications } from "@/components/notifications/NotificationProvider";
import { DropOverlay, cn } from "@/design-system";
import { useTags } from "@/hooks/useDataQueries";
import { useFileDrop } from "@/hooks/useFileDrop";
import { isArchiveFile, packFile, topFolderName, type PackFile } from "@/lib/packFiles";

const DropZoneContext = createContext<((files: File[]) => void) | null>(null);

export function useLibraryUpload() {
  return useContext(DropZoneContext);
}

/** Shares the Library's upload flow between the page and the Add dialog. */
export function DropZone({ children }: { children: ReactNode }) {
  const { startUpload, startPackUpload, cancelUpload, notify } = useNotifications();
  const [selection, setSelection] = useState<{
    raw: File[];
    loose: PackFile[];
    archives: File[];
  } | null>(null);
  const [pendingId, setPendingId] = useState<string>();
  const [error, setError] = useState<string>();
  const generation = useRef(0);
  const { data: tags } = useTags(selection !== null);

  const onDrop = useCallback(
    (files: File[]) => {
      if (!files.length || pendingId) return;
      setError(undefined);
      const loose = files.filter((file) => !isArchiveFile(file)).map((file) => packFile(file));
      if (loose.length < 2) {
        startUpload(files);
        return;
      }
      setSelection({ raw: files, loose, archives: files.filter(isArchiveFile) });
    },
    [pendingId, startUpload],
  );

  const { getRootProps, getInputProps, isDragActive, reading, dropProps } = useFileDrop({
    onFiles: onDrop,
    onReadError: () =>
      notify({
        tone: "error",
        title: "Couldn't read those files",
        message: "Try dropping them again.",
      }),
  });

  return (
    <DropZoneContext.Provider value={onDrop}>
      <div
        {...getRootProps(dropProps)}
        className={cn("relative flex min-h-full flex-1 flex-col outline-hidden")}
      >
        <input {...getInputProps()} />
        {children}
        <DropOverlay active={isDragActive || reading} loading={reading} />
        {selection && (
          <CreatePackDialog
            fileCount={selection.loose.length}
            totalBytes={selection.loose.reduce((sum, item) => sum + item.file.size, 0)}
            archiveCount={selection.archives.length}
            folderName={topFolderName(selection.loose)}
            tagPaths={tags.map((tag) => tag.path)}
            busy={!!pendingId}
            error={error}
            onCancel={() => {
              generation.current++;
              if (pendingId) cancelUpload(pendingId);
              setPendingId(undefined);
              setSelection(null);
            }}
            onSeparate={() => {
              startUpload(selection.raw);
              setSelection(null);
            }}
            onUpload={(name, paths) => {
              const attempt = ++generation.current;
              setError(undefined);
              setPendingId(
                startPackUpload({
                  name,
                  files: selection.loose,
                  tags: paths,
                  onOpened: () => {
                    startUpload(selection.archives);
                    if (generation.current !== attempt) return;
                    setPendingId(undefined);
                    setSelection(null);
                  },
                  onClosed: (failure) => {
                    if (generation.current !== attempt) return;
                    setPendingId(undefined);
                    setError(failure?.message);
                  },
                }),
              );
            }}
          />
        )}
      </div>
    </DropZoneContext.Provider>
  );
}
