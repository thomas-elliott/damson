import { describe, expect, it } from "vitest";

import { isArchiveFile, packFile, packPathConflict, topFolderName } from "./packFiles";

function fileWithPath(path: string): File {
  return Object.assign(new File([], path.split("/").at(-1)!), { path });
}

describe("custom pack selections", () => {
  it("keeps paths from two folders even when the filenames match", () => {
    const files = [
      packFile(fileWithPath("/Oak/albedo.png")),
      packFile(fileWithPath("/Pine/albedo.png")),
    ];
    expect(files.map((file) => file.relativePath)).toEqual(["Oak/albedo.png", "Pine/albedo.png"]);
    expect(topFolderName(files)).toBeUndefined();
    expect(packPathConflict(files.map((file) => file.relativePath))).toBeUndefined();
  });

  it("suggests a name only for a common dropped folder", () => {
    expect(topFolderName([packFile(fileWithPath("./a.png"))])).toBeUndefined();
    expect(
      topFolderName([
        packFile(fileWithPath("./Forest/a.png")),
        packFile(fileWithPath("./Forest/b.png")),
      ]),
    ).toBe("Forest");
  });

  it("prepends the destination and detects file and folder collisions", () => {
    expect(packFile(fileWithPath("./Oak/albedo.png"), ["Textures"]).relativePath).toBe(
      "Textures/Oak/albedo.png",
    );
    expect(packPathConflict(["Oak", "Oak/albedo.png"])).toBe("Oak");
    expect(packPathConflict(["Oak/albedo.png", "Oak/albedo.png"])).toBe("Oak/albedo.png");
  });

  it("recognises archives case-insensitively", () => {
    expect(isArchiveFile(new File([], "pack.ZIP"))).toBe(true);
    expect(isArchiveFile(new File([], "pack.UnityPackage"))).toBe(true);
    expect(isArchiveFile(new File([], "logo.png"))).toBe(false);
  });
});
