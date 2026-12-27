import { describe, expect, it } from "vitest";
import {
  AvatarError,
  MAX_AVATAR_BYTES,
  buildProfileUpdate,
  centerCropRect,
  dataUrlByteLength,
  drawCroppedAvatar,
  fitAvatarDataUrl,
  isSafeAvatarUrl,
} from "./avatar";

describe("avatar helpers", () => {
  it("center-crops wide and tall images into a square", () => {
    expect(centerCropRect(800, 600)).toEqual({ sx: 100, sy: 0, side: 600 });
    expect(centerCropRect(600, 800)).toEqual({ sx: 0, sy: 100, side: 600 });
    expect(centerCropRect(256, 256)).toEqual({ sx: 0, sy: 0, side: 256 });
  });

  it("draws the cropped square into a 256×256 target", () => {
    const calls: unknown[][] = [];
    drawCroppedAvatar(
      {
        imageSmoothingEnabled: false,
        imageSmoothingQuality: "low",
        clearRect: (...args) => calls.push(["clear", ...args]),
        drawImage: (...args) => calls.push(["draw", ...args]),
      },
      {} as CanvasImageSource,
      800,
      600,
    );
    expect(calls[0]).toEqual(["clear", 0, 0, 256, 256]);
    expect(calls[1]).toEqual(["draw", {}, 100, 0, 600, 600, 0, 0, 256, 256]);
  });

  it("measures data URLs and accepts only raster base64 images under 256 KiB", () => {
    expect(dataUrlByteLength("data:image/png;base64,AAAA")).toBe(3);
    expect(isSafeAvatarUrl("data:image/png;base64,AAAA")).toBe(true);
    expect(isSafeAvatarUrl("data:image/jpeg;base64,AAAA")).toBe(true);
    expect(isSafeAvatarUrl("data:image/webp;base64,AAAA")).toBe(true);
    expect(isSafeAvatarUrl("data:image/svg+xml;base64,AAAA")).toBe(false);
    expect(isSafeAvatarUrl("https://example.com/avatar.png")).toBe(false);
    expect(isSafeAvatarUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeAvatarUrl("")).toBe(false);
    const oversized = `data:image/png;base64,${"A".repeat(Math.ceil((MAX_AVATAR_BYTES * 4) / 3) + 16)}`;
    expect(isSafeAvatarUrl(oversized)).toBe(false);
  });

  it("encodes WebP first, falls back to JPEG, and enforces the size budget", () => {
    const webpCanvas = {
      toDataURL: (type?: string) => (type === "image/webp" ? "data:image/webp;base64,AAAA" : "data:image/jpeg;base64,AAAA"),
    };
    expect(fitAvatarDataUrl(webpCanvas)).toMatch(/^data:image\/webp;base64,/);

    const jpegOnly = {
      toDataURL: (type?: string) => (type === "image/webp" ? "data:image/png;base64,AAAA" : "data:image/jpeg;base64,AAAA"),
    };
    expect(fitAvatarDataUrl(jpegOnly)).toMatch(/^data:image\/jpeg;base64,/);

    const tooBig = { toDataURL: (type?: string) => `data:${type};base64,${"A".repeat(400_000)}` };
    expect(() => fitAvatarDataUrl(tooBig)).toThrowError(AvatarError);
    try {
      fitAvatarDataUrl(tooBig);
    } catch (error) {
      expect((error as AvatarError).code).toBe("too_large");
    }
  });

  it("builds profile update payloads for rename, photo pick and photo clear", () => {
    expect(buildProfileUpdate({ displayName: "  Demo Operator ", pickedAvatar: null, clearAvatar: false })).toEqual({
      display_name: "Demo Operator",
    });
    expect(
      buildProfileUpdate({ displayName: "Demo", pickedAvatar: "data:image/png;base64,AAAA", clearAvatar: true }),
    ).toEqual({ display_name: "Demo", avatar_data_url: "data:image/png;base64,AAAA" });
    expect(buildProfileUpdate({ displayName: "Demo", pickedAvatar: null, clearAvatar: true })).toEqual({
      display_name: "Demo",
      clear_avatar: true,
    });
  });
});
