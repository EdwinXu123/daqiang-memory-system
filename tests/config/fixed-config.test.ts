import type { Config } from "../../src/config";

const mockedConfig: Config = {
  embedding: { provider: "openai", model: "m", baseURL: "u", dimension: 768 },
  retrieval: { topK: 10, vectorWeight: 0.7, keywordWeight: 0.3, mmrLambda: 0.5, useBM25: true },
  dreaming: { scheduledMode: "on", maxMemoryTextLines: 200, scheduledHour: 3, ttlDays: 30 },
  storage: { dataDir: "x", archiveDir: "y", memoryMdPath: "z", lockFilePath: "w" },
  llm: { provider: "openclaw", model: "m", baseURL: "u" }
};

jest.mock("../../src/config", () => {
  const actual = jest.requireActual("../../src/config");
  return {
    ...actual,
    loadConfig: jest.fn(() => mockedConfig)
  };
});

describe("fixed-config", () => {
  it("子进程配置应继承 loadConfig 的阈值", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { loadFixedConfig } = require("../../src/config/fixed-config");
    const result = loadFixedConfig();
    expect(result.dreaming.maxMemoryTextLines).toBe(200);
  });
});
