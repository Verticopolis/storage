import { describe, expect, it, vi } from "vitest";
import { CLOSE_SCRIPT } from "../protocol.ts";
import { flushPage } from "./closePage.ts";

describe("flushPage", () => {
  it("runs the close script and reports a flush", async () => {
    const executeJavaScript = vi.fn(async () => true);
    expect(await flushPage({ executeJavaScript })).toBe("flushed");
    expect(executeJavaScript).toHaveBeenCalledWith(CLOSE_SCRIPT);
  });

  it("reports a page with no store", async () => {
    expect(await flushPage({ executeJavaScript: async () => false })).toBe("none");
  });

  it("reports a hook that failed", async () => {
    expect(await flushPage({ executeJavaScript: async () => Promise.reject(new Error("x")) })).toBe("failed");
  });

  it("stops waiting at the deadline", async () => {
    vi.useFakeTimers();
    try {
      const result = flushPage({ executeJavaScript: () => new Promise(() => undefined) }, 1000);
      await vi.advanceTimersByTimeAsync(999);
      let settled = false;
      void result.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });
});
