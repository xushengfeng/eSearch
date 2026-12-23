import { describe, expect, it, vi } from "vitest";
import { drawTranslation, type OcrResult, preTranAndOcr } from "./ocr";

const mocks = vi.hoisted(() => ({
    translate: vi.fn(),
    remove: vi.fn(),
}));

vi.mock("dkh-ui", () => {
    const el = {
        getContext: () => ({ drawImage: () => {} }),
        toDataURL: () => "data:image/png;base64,",
        remove: mocks.remove,
    };
    const chain = {
        attr: () => chain,
        style: () => chain,
        addInto: () => chain,
        el,
    };
    return { ele: () => chain };
});
vi.mock("../../../lib/store/renderStore", () => ({
    default: { get: () => "" },
}));
vi.mock("../lib/translate", () => ({
    loadTranslator: () => mocks.translate,
}));
vi.mock("../ocr/ocr", () => ({
    defaultOcrId: "",
    loadOCR: () => ({
        ocr: { init: async () => ({ ocr: async () => ({ columns: [] }) }) },
    }),
}));

describe("drawTranslation", () => {
    const imgView = {
        el: { querySelector: () => ({ width: 1, height: 1 }) },
    } as unknown as { el: HTMLElement };

    it("翻译失败时移除覆盖的 canvas", async () => {
        await preTranAndOcr("");
        mocks.translate.mockRejectedValue(new Error("fetch failed"));
        const data = {
            id: "1",
            rect: [0, 0, 1, 1] as [number, number, number, number],
            url: "",
            translation: "",
            isTranslate: false,
        };
        const p: OcrResult = [];

        await expect(drawTranslation(imgView, data, p)).rejects.toThrow(
            "fetch failed",
        );
        expect(mocks.remove).toHaveBeenCalledOnce();
        expect(data.translation).toBe("");
    });
});
