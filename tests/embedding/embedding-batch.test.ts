/**
 * EmbeddingService 批量请求测试
 *
 * 重点：embedBatch 是真批量（一批一次请求，input 为数组），
 * 返回顺序按服务端 index 对齐；整批失败时逐条兜底；缓存命中不再发请求。
 */
import { EmbeddingService } from "../../src/embedding";

const DIMS = 4;

function okResponse(rawInputs: string[] | string) {
  const inputs = Array.isArray(rawInputs) ? rawInputs : [rawInputs];
  // 故意倒序返回，验证客户端按 index 重排
  const data = inputs
    .map((t, i) => ({ index: i, embedding: [t.length, 0, 0, 0] }))
    .reverse();
  return { ok: true, json: async () => ({ data }) } as any;
}

describe("EmbeddingService.embedBatch", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("按 batchSize 分批，每批一次请求，结果按 index 对齐", async () => {
    const fetchMock = jest.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      return okResponse(body.input);
    });
    global.fetch = fetchMock as any;

    const svc = new EmbeddingService({ baseURL: "http://test", dimensions: DIMS });
    const out = await svc.embedBatch(["a", "bb", "ccc"], 2, 0);

    expect(out).toEqual([[1, 0, 0, 0], [2, 0, 0, 0], [3, 0, 0, 0]]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).input).toEqual(["a", "bb"]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).input).toEqual(["ccc"]);
  });

  it("缓存命中的文本不再发请求", async () => {
    const fetchMock = jest.fn(async (_url: string, init: any) => okResponse(JSON.parse(init.body).input));
    global.fetch = fetchMock as any;

    const svc = new EmbeddingService({ baseURL: "http://test", dimensions: DIMS });
    await svc.embed("a");
    const out = await svc.embedBatch(["a", "b"], 10, 0);

    expect(out).toEqual([[1, 0, 0, 0], [1, 0, 0, 0]]);
    expect(fetchMock).toHaveBeenCalledTimes(2); // 单条 a + 批量 b
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).input).toEqual(["b"]);
  });

  it("整批失败时逐条兜底，坏的那条返回 null", async () => {
    const fetchMock = jest.fn(async (_url: string, init: any) => {
      const input = JSON.parse(init.body).input;
      if (Array.isArray(input)) return { ok: false, status: 500 } as any;
      if (input === "bad") return { ok: false, status: 500 } as any;
      return okResponse([input]);
    });
    global.fetch = fetchMock as any;

    const svc = new EmbeddingService({ baseURL: "http://test", dimensions: DIMS });
    const out = await svc.embedBatch(["good", "bad"], 10, 0);

    expect(out).toEqual([[4, 0, 0, 0], null]);
  });

  it("维度不符直接报错，不静默入库", async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ data: [{ index: 0, embedding: [1, 2] }] }),
    })) as any;

    const svc = new EmbeddingService({ baseURL: "http://test", dimensions: DIMS });
    await expect(svc.embedBatch(["x"], 10, 0)).resolves.toEqual([null]);
    await expect(svc.embed("y")).rejects.toThrow(/dimension mismatch/);
  });
});
