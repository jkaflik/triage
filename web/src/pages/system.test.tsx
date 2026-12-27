import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isDisplayNameWithinLimit, ProfileEditorForm } from "./system";

const baseProps = {
  name: "Demo Operator",
  onNameChange: () => {},
  previewName: "Demo Operator",
  processing: false,
  providerName: "demo-operator",
  saving: false,
  onFile: () => {},
  onRemovePhoto: () => {},
  onSubmit: () => {},
};

describe("ProfileEditorForm", () => {
  it("renders the file picker with the accepted image types, avatar preview and display name field", () => {
    const url = "data:image/png;base64,AAAA";
    const html = renderToStaticMarkup(<ProfileEditorForm {...baseProps} avatarUrl={url} />);
    expect(html).toContain('type="file"');
    expect(html).toContain('accept="image/png,image/jpeg,image/webp"');
    expect(html).toContain(`src="${url}"`);
    expect(html).toContain("Display name");
    expect(html).toContain('value="Demo Operator"');
    expect(html).toContain("Remove photo");
    expect(html).toContain("Save");
    expect(html).toContain("256×256");
  });

  it("shows initials when there is no photo and hides Remove photo", () => {
    const html = renderToStaticMarkup(<ProfileEditorForm {...baseProps} />);
    expect(html).not.toContain("<img");
    expect(html).toContain(">DO</span>");
    expect(html).not.toContain("Remove photo");
  });

  it("shows validation and photo errors", () => {
    const html = renderToStaticMarkup(
      <ProfileEditorForm {...baseProps} name="" nameError="Enter a display name." photoError="Could not read that image." />,
    );
    expect(html).toContain("Enter a display name.");
    expect(html).toContain("Could not read that image.");
  });

  it("measures the display name limit in Unicode code points", () => {
    expect(isDisplayNameWithinLimit("😀".repeat(80))).toBe(true);
    expect(isDisplayNameWithinLimit("😀".repeat(81))).toBe(false);
    expect(isDisplayNameWithinLimit(` ${"a".repeat(80)} `)).toBe(true);
    expect(isDisplayNameWithinLimit("a".repeat(81))).toBe(false);
  });
});
