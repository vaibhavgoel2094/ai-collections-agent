// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { staticApi } from "../src/staticRuntime.js";

describe("GitHub Pages runtime", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it("opens a blank governed workspace with historical evidence kept separate", async () => {
    const data = await staticApi.bootstrap();
    expect(data.product.environment).toBe("github-pages");
    expect(data.product.liveAiConfigured).toBe(false);
    expect(data.cases).toHaveLength(15);
    expect(data.cases.every((item) => !item.analysis && !item.review)).toBe(true);
    expect(Object.keys(data.evaluations)).toHaveLength(0);
    expect(data.evidence.report.portfolioClassification.completed).toBe(10);
  });

  it("refuses a live analysis until the visitor explicitly connects Anthropic", async () => {
    await expect(staticApi.analyze("INV-3001")).rejects.toMatchObject({ code: "AI_NOT_CONFIGURED" });
  });

  it("keeps the AR release gate closed before all six Finance controls", async () => {
    await expect(staticApi.releasePilot()).rejects.toMatchObject({ code: "CONTROLS_INCOMPLETE" });
  });
});
