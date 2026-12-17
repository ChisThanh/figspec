import { afterEach, describe, expect, it, vi } from "vitest";

describe("figspec plugin sandbox", () => {
  afterEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses a width constraint for sub-1 PNG export scale", async () => {
    const messages: Array<Record<string, unknown>> = [];
    const png = new Uint8Array(24);
    png.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
    new DataView(png.buffer).setUint32(16, 2751);
    new DataView(png.buffer).setUint32(20, 2164);
    const exportAsync = vi.fn(async () => png);
    const figma = {
      fileKey: "file",
      editorType: "figma",
      mixed: Symbol("mixed"),
      root: {
        id: "0:0",
        name: "Document",
        children: [],
        getPluginData: () => "",
        setPluginData: () => undefined,
      },
      currentPage: {
        id: "0:1",
        name: "Page",
        children: [],
        selection: [],
      },
      showUI: () => undefined,
      notify: vi.fn(),
      ui: {
        hide: vi.fn(),
        postMessage: (msg: Record<string, unknown>) => messages.push(msg),
        onmessage: undefined as ((msg: Record<string, unknown>) => void) | undefined,
      },
      getNodeByIdAsync: vi.fn(async () => ({
        id: "1:1",
        name: "Frame",
        width: 100,
        height: 50,
        exportAsync,
      })),
      loadAllPagesAsync: vi.fn(async () => undefined),
      clientStorage: {
        getAsync: vi.fn(async () => undefined),
        setAsync: vi.fn(async () => undefined),
        deleteAsync: vi.fn(async () => undefined),
      },
    };
    vi.stubGlobal("figma", figma);
    vi.stubGlobal("__html__", "<html></html>");

    await import("../src/code.ts");
    await vi.waitFor(() =>
      expect(messages.some((msg) => msg.type === "init")).toBe(true),
    );

    await figma.ui.onmessage?.({ type: "ui_legacy_zip" });
    expect(exportAsync).not.toHaveBeenCalled();
    expect(messages.some((msg) => msg.type === "bundles")).toBe(false);

    await figma.ui.onmessage?.({
      type: "bridge_command",
      command: {
        requestId: "req-1",
        type: "export_asset",
        payload: { nodeId: "1:1", format: "PNG", scale: 0.5 },
        issuedAt: new Date().toISOString(),
      },
    });

    expect(exportAsync).toHaveBeenCalledWith({
      format: "PNG",
      constraint: { type: "WIDTH", value: 50 },
    });
    const response = messages.find((msg) => msg.type === "command_response") as {
      response?: { data?: { width?: number; height?: number } };
    };
    expect(response.response?.data).toMatchObject({ width: 2751, height: 2164 });

    await figma.ui.onmessage?.({ type: "ui_hide" });
    expect(figma.ui.hide).toHaveBeenCalledOnce();
  });
});
