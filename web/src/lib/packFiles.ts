export interface PackFile {
  file: File;
  relativePath: string;
}

export function isArchiveFile(file: File): boolean {
  return /\.(zip|unitypackage)$/i.test(file.name);
}

export function packFile(file: File, folder: string[] = []): PackFile {
  const dropped = file as File & { path?: string };
  const relative = (dropped.path || file.webkitRelativePath || file.name).replace(/^\.?\//, "");
  return { file, relativePath: [...folder, relative].join("/") };
}

export function topFolderName(files: PackFile[]): string | undefined {
  const path = files[0]?.relativePath;
  if (!path?.includes("/")) return undefined;
  const folder = path.split("/")[0];
  return files.every((file) => file.relativePath.startsWith(folder + "/")) ? folder : undefined;
}

export function packPathConflict(paths: string[]): string | undefined {
  const unique = new Set<string>();
  for (const path of paths) {
    if (unique.has(path)) return path;
    unique.add(path);
  }
  for (const path of paths) {
    let end = path.lastIndexOf("/");
    while (end > 0) {
      const parent = path.slice(0, end);
      if (unique.has(parent)) return parent;
      end = parent.lastIndexOf("/");
    }
  }
}
