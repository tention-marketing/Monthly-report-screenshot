import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@tention/api-client";
import { generateOrJoin, isRetryableGenerationConflict, waitForOtherGeneration } from "./generation-in-progress.js";

const report = (status: string, version = 5) => ({ id: "r1", status, version }) as never;
const result = { report: report("generated", 9), artifact: { id: "a1" } } as never;
const expectation = { year: 2026, month: 10 } as never;
const noSleep = { intervalMs: 1, timeoutMs: 50, sleep: async () => undefined };

describe("joining a generation another teammate already started", () => {
  it("only REPORT_GENERATION_IN_PROGRESS and PDF_RENDER_BUSY are retryable; real failures are not", () => {
    expect(isRetryableGenerationConflict(new ApiError("REPORT_GENERATION_IN_PROGRESS", "x", 409))).toBe(true);
    expect(isRetryableGenerationConflict(new ApiError("PDF_RENDER_BUSY", "x", 503))).toBe(true);
    expect(isRetryableGenerationConflict(new ApiError("PDF_GENERATION_FAILED", "x", 500))).toBe(false);
    expect(isRetryableGenerationConflict(new ApiError("REPORT_VERSION_CONFLICT", "x", 409))).toBe(false);
  });

  it("waits for the other generation, then fetches its result instead of rendering again", async () => {
    const api = { getReportDraft: vi.fn().mockResolvedValueOnce(report("generating")).mockResolvedValueOnce(report("generated", 9)), autoGenerateFinalReport: vi.fn().mockResolvedValue(result) };
    const start = vi.fn().mockRejectedValue(new ApiError("REPORT_GENERATION_IN_PROGRESS", "busy", 409));
    await expect(generateOrJoin(api as never, start, "r1", expectation, noSleep)).resolves.toBe(result);
    expect(start).toHaveBeenCalledTimes(1);
    expect(api.autoGenerateFinalReport).toHaveBeenCalledWith("r1", 9, expectation);
  });

  it("a real failure is thrown at once, never retried", async () => {
    const api = { getReportDraft: vi.fn(), autoGenerateFinalReport: vi.fn() };
    const failure = new ApiError("PDF_GENERATION_FAILED", "boom", 500);
    await expect(generateOrJoin(api as never, () => Promise.reject(failure), "r1", expectation, noSleep)).rejects.toBe(failure);
    expect(api.getReportDraft).not.toHaveBeenCalled();
  });

  it("the other generation failing is reported, not silently retried", async () => {
    const api = { getReportDraft: vi.fn().mockResolvedValue(report("failed")), autoGenerateFinalReport: vi.fn() };
    await expect(generateOrJoin(api as never, () => Promise.reject(new ApiError("REPORT_GENERATION_IN_PROGRESS", "busy", 409)), "r1", expectation, noSleep)).rejects.toMatchObject({ code: "GENERATION_ENDED_ELSEWHERE" });
    expect(api.autoGenerateFinalReport).not.toHaveBeenCalled();
  });

  it("waiting is bounded", async () => {
    const api = { getReportDraft: vi.fn().mockResolvedValue(report("generating")) };
    await expect(waitForOtherGeneration(api as never, "r1", noSleep)).rejects.toMatchObject({ code: "REPORT_GENERATION_IN_PROGRESS" });
    expect(api.getReportDraft.mock.calls.length).toBeLessThanOrEqual(51);
  });
});
