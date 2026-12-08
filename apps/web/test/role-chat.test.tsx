import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RoleChat, roleDraftKey } from "@/components/orchestration/role-chat";
import type { CodeDenClient } from "@/lib/api/client";
import { createMockClient } from "@/lib/api/mock";
import { getDraft, useComposerStore } from "@/stores/composer";
import { renderWithClient } from "./utils";

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const pastedImage = {
  type: "image",
  mediaType: "image/png",
  name: "image.png",
  source: { type: "base64", data: PNG_B64 },
};

type Send = CodeDenClient["orchestration"]["send"];

/**
 * The mock client on a fresh install: no orchestrator or PM session yet, so the first message
 * starts them.
 */
function freshInstall(send: Send = vi.fn<Send>()): CodeDenClient {
  const client = createMockClient();
  return {
    ...client,
    getSnapshot: async () => {
      const s = await client.getSnapshot();
      return {
        ...s,
        sessions: s.sessions.filter((x) => x.role === "agent"),
        roleSessions: { orchestrator: null, pms: {} },
      };
    },
    orchestration: { ...client.orchestration, send },
  };
}

const sent = () =>
  vi.fn<Send>(async (role) => ({ sessionId: `s-${role}`, status: "sent" as const }));

/** Paste an image file into the composer the way the clipboard does. */
function pasteImage(target: HTMLElement) {
  const bytes = Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));
  const file = new File([bytes], "image.png", { type: "image/png" });
  fireEvent.paste(target, { clipboardData: { files: [file] } });
}

beforeEach(() => {
  useComposerStore.setState({ drafts: {} });
});

describe("RoleChat before the role session exists", () => {
  it("attaches a pasted screenshot and sends it alone with Enter", async () => {
    const send = sent();
    renderWithClient(
      <RoleChat kind="orchestrator" projectId={null} empty={() => null} />,
      freshInstall(send),
    );
    expect(screen.getByText("The first message starts the orchestrator.")).toBeTruthy();
    const box = screen.getByRole("textbox", { name: "Message" });
    const button = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    pasteImage(box);
    const thumbnail = await screen.findByRole("img", { name: "image.png" });
    expect(thumbnail.getAttribute("src")).toBe(`data:image/png;base64,${PNG_B64}`);
    expect(button.disabled).toBe(false);

    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith("orchestrator", null, {
      text: "",
      attachments: [pastedImage],
    });
    expect(screen.queryByRole("img", { name: "image.png" })).toBeNull();
  });

  it("sends a suggestion's text and a pasted image together as the PM's first message", async () => {
    const send = sent();
    renderWithClient(
      <RoleChat kind="pm" projectId="p-storefront" empty={() => null} />,
      freshInstall(send),
    );
    // Suggestion chips in the empty state write to the role draft key.
    act(() =>
      useComposerStore
        .getState()
        .setText(roleDraftKey("pm", "p-storefront"), "What is in this screenshot?"),
    );
    pasteImage(screen.getByRole("textbox", { name: "Message" }));
    await screen.findByRole("button", { name: "Remove image.png" });

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith("pm", "p-storefront", {
      text: "What is in this screenshot?",
      attachments: [pastedImage],
    });
    expect(getDraft(useComposerStore.getState(), roleDraftKey("pm", "p-storefront"))).toEqual({
      text: "",
      attachments: [],
    });
  });
});
