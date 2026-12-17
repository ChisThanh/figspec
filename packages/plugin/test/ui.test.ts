import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (ev: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
  accept(): void {
    this.readyState = 1;
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ kind: "welcome", sessionId: "sess-1" }) });
  }
  fail(): void {
    this.readyState = 3;
    this.onerror?.();
    this.onclose?.();
  }
}

describe("figspec plugin UI", () => {
  const elements = new Map<string, Record<string, any>>();
  const postMessage = vi.fn();
  const fetchMock = vi.fn();

  beforeEach(async () => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    elements.clear();
    postMessage.mockReset();
    fetchMock.mockReset().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("document", {
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, { textContent: "", value: "" });
        return elements.get(id);
      },
    });
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("parent", { postMessage });
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("onmessage", undefined);
    await import("../src/ui.ts");
    await (globalThis as any).onmessage({
      data: { pluginMessage: { type: "init", docId: "doc", docName: "Doc", pageCount: 1 } },
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it("reconnects with the same session after the bridge drops", async () => {
    FakeSocket.all[0].accept();
    FakeSocket.all[0].close();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.all[1].accept();
    expect(JSON.parse(FakeSocket.all[1].sent[0])).toMatchObject({ kind: "hello", sessionId: "sess-1" });
    expect(elements.get("connBadge")?.className).toBe("badge ok");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it("keeps retrying, at most 10 s apart, while the bridge is down", async () => {
    for (let i = 0; i < 8; i++) {
      FakeSocket.all[i].fail();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeSocket.all).toHaveLength(i + 2);
    }
  });

  it("stops the HTTP heartbeat once the socket is back", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ sessionId: "sess-1" }) });
    FakeSocket.all[0].fail();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(elements.get("connBadge")?.textContent).toContain("HTTP");

    FakeSocket.all[1].accept();
    fetchMock.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(elements.get("connBadge")?.textContent).toContain("Connected");
  });

  it("asks the sandbox to hide the window", () => {
    elements.get("btnHide")?.onclick();
    expect(postMessage).toHaveBeenCalledWith({ pluginMessage: { type: "ui_hide" } }, "*");
  });
});
