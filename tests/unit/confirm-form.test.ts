import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ConfirmForm } from "@/components/frame/ConfirmForm";

// The test runner compiles JSX in classic mode; the component needs React in scope.
(globalThis as { React?: typeof React }).React = React;

const base = {
  action: async () => {},
  title: "Delete?",
  body: "This cannot be undone.",
  triggerLabel: "Delete",
  confirmLabel: "Yes",
  cancelLabel: "No",
};

describe("ConfirmForm", () => {
  it("renders an enabled trigger without a test id by default", () => {
    const html = renderToStaticMarkup(createElement(ConfirmForm, base));
    expect(html).toMatch(/<button type="submit" class="by-app-btn by-app-btn-secondary">Delete<\/button>/);
    expect(html).not.toContain("disabled");
    expect(html).not.toContain("data-testid");
  });

  it("disables the trigger and carries the test id when asked", () => {
    const html = renderToStaticMarkup(createElement(ConfirmForm, { ...base, disabled: true, triggerTestId: "delete-note" }));
    expect(html).toContain('data-testid="delete-note"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Delete<\/button>/);
  });
});
