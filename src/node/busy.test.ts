import { describe, expect, it, vi } from "vitest";
import { whileBusy } from "./busy.ts";

const busy = (code: string) => Object.assign(new Error(code), { code });

/** A run that fails with `codes` in turn, then answers "done". */
function failing(...codes: string[]) {
  return vi.fn(async () => {
    const code = codes.shift();
    if (code) throw busy(code);
    return "done";
  });
}

describe("retrying a busy file", () => {
  it("on Windows, runs again while the file is busy, then answers", async () => {
    const run = failing("EBUSY", "EPERM", "EACCES");
    await expect(whileBusy(run, 2000, "win32")).resolves.toBe("done");
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("on Windows, gives up with the busy error once the time is up", async () => {
    const run = vi.fn(async () => {
      throw busy("EBUSY");
    });
    await expect(whileBusy(run, 30, "win32")).rejects.toThrow("EBUSY");
    expect(run.mock.calls.length).toBeGreaterThan(1);
  });

  it("on Windows, throws any other failure at once", async () => {
    const run = failing("ENOENT");
    await expect(whileBusy(run, 2000, "win32")).rejects.toThrow("ENOENT");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("elsewhere, throws a busy code at once, since it means no permission there", async () => {
    const run = failing("EACCES");
    await expect(whileBusy(run, 2000, "linux")).rejects.toThrow("EACCES");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
