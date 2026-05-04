import type { Config } from "../../src/config";

const mockedConfig: Config = {
  embedding: { provider: "ollama", model: "m", baseURL: "u", dimension: 768 },
  retrieval: { topK: 10, vectorWeight: 0.7, keywordWeight: 0.3, mmrLambda: 0.5, useBM25: true },
  dreaming: { mode: "on", fragmentThreshold: 500, maxMemoryLines: 200, scheduledHour: 3, scheduledEnabled: true },
  storage: { dataDir: "x", archiveDir: "y", memoryMdPath: "z" },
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
    expect(result.dreaming.fragmentThreshold).toBe(500);
  });
});
