import { afterEach, describe, expect, it, vi } from "vitest";
import { loadTranslator } from "./translate";

vi.mock("../../../lib/ipc", () => ({ renderInvoke: vi.fn() }));

const config: Record<string, unknown> = {
    "翻译.翻译器": [{ type: "llm", keys: { name: "test" } }],
    "屏幕翻译.语言": { from: "en", to: "zh-Hans" },
    "AI.在线模型": [
        { name: "test", url: "http://127.0.0.1/v1/", key: "", model: "test" },
    ],
};
const store = {
    get: (path: string) => config[path],
} as unknown as Parameters<typeof loadTranslator>[0];

function mockLLM(reply: (input: string[]) => unknown) {
    const requests: string[][] = [];
    vi.stubGlobal("fetch", async (_url: string, op: { body: string }) => {
        const { messages } = JSON.parse(op.body);
        const input = JSON.parse(messages.at(-1).content).text as string[];
        requests.push(input);
        const content = JSON.stringify(reply(input));
        return { json: async () => ({ choices: [{ message: { content } }] }) };
    });
    return requests;
}

const input = ["File", "Edit", "View", "Window", "Help"];
const expected = input.map((i) => `译${i}`);

describe("loadTranslator", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("条数一致时只请求一次", async () => {
        const requests = mockLLM((l) => l.map((i) => `译${i}`));
        expect(await loadTranslator(store)?.(input)).toEqual(expected);
        expect(requests).toEqual([input]);
    });

    it("译文被合并时逐段翻译", async () => {
        const requests = mockLLM((l) => [l.map((i) => `译${i}`).join(" ")]);
        expect(await loadTranslator(store)?.(input)).toEqual(expected);
        expect(requests).toEqual([input, ...input.map((i) => [i])]);
    });

    it("漏掉中间一条时逐段翻译", async () => {
        mockLLM((l) =>
            l
                .filter((i) => l.length === 1 || i !== "Edit")
                .map((i) => `译${i}`),
        );
        expect(await loadTranslator(store)?.(input)).toEqual(expected);
    });
});
