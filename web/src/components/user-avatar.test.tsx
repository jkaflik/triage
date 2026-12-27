import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { avatarToneFor, initialsOf, UserAvatar } from "./user-avatar";

describe("UserAvatar", () => {
  it("renders a safe data URL as a circular image", () => {
    const url = "data:image/webp;base64,AAAA";
    const html = renderToStaticMarkup(<UserAvatar name="Demo Operator" avatarUrl={url} size="sm" />);
    expect(html).toContain("<img");
    expect(html).toContain(`src="${url}"`);
    expect(html).toContain('data-avatar="image"');
    expect(html).toContain("object-cover");
    expect(html).toContain("rounded-full");
  });

  it("falls back to clean initials for unsafe or missing avatars", () => {
    const unsafe = renderToStaticMarkup(
      <UserAvatar name="Demo Operator" avatarUrl="data:image/svg+xml;base64,AAAA" size="xs" />,
    );
    expect(unsafe).not.toContain("<img");
    expect(unsafe).toContain(">DO</span>");
    expect(unsafe).toContain('data-avatar="initials"');
    expect(unsafe).toContain("size-5");

    const missing = renderToStaticMarkup(<UserAvatar name="primary-on-call" />);
    expect(missing).toContain(">PC</span>");
    expect(missing).toContain("size-10");
  });

  it("derives initials and deterministic tones", () => {
    expect(initialsOf("Demo Operator")).toBe("DO");
    expect(initialsOf("alice smith jones")).toBe("AJ");
    expect(initialsOf("primary-on-call")).toBe("PC");
    expect(initialsOf("alice")).toBe("AL");
    expect(initialsOf("A")).toBe("A");
    expect(initialsOf("alice@example.com")).toBe("AL");
    expect(initialsOf("")).toBe("?");
    expect(avatarToneFor("Demo Operator")).toEqual(avatarToneFor("Demo Operator"));
  });
});
