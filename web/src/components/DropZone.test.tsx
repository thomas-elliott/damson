import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DropZone, useLibraryUpload } from "./DropZone";

const startUpload = vi.fn();
let capturedOnDrop: ((files: File[]) => void) | undefined;

vi.mock("react-dropzone", () => ({
  useDropzone: (opts: { onDrop: (files: File[]) => void }) => {
    capturedOnDrop = opts.onDrop;
    return {
      getRootProps: () => ({}),
      getInputProps: () => ({}),
      isDragActive: false,
      open: vi.fn(),
    };
  },
}));

vi.mock("@/components/notifications/NotificationProvider", () => ({
  useNotifications: () => ({ startUpload }),
}));

vi.mock("@/hooks/useDataQueries", () => ({
  useTags: () => ({ data: [] }),
}));

function UploadProbe() {
  const dz = useLibraryUpload();
  return <span>{dz ? "has-upload" : "no-upload"}</span>;
}

describe("DropZone", () => {
  it("hands dropped files to startUpload and exposes the upload handler via context", () => {
    render(
      <DropZone>
        <UploadProbe />
      </DropZone>,
    );

    expect(screen.getByText("has-upload")).toBeInTheDocument();

    const files = [new File(["a"], "a.zip")];
    capturedOnDrop?.(files);
    expect(startUpload).toHaveBeenCalledWith(files);
  });

  it("ignores an empty drop", () => {
    render(
      <DropZone>
        <span>child</span>
      </DropZone>,
    );
    startUpload.mockClear();
    capturedOnDrop?.([]);
    expect(startUpload).not.toHaveBeenCalled();
  });
});
