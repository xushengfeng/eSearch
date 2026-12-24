import { describe, expect, it } from "vitest";

import { toOrtProvider } from "./ortProvider";

describe("toOrtProvider", () => {
    it("should map directml to the onnxruntime name", () => {
        expect(toOrtProvider("directml")).toBe("dml");
    });

    it("should keep the other backends", () => {
        for (const i of ["cpu", "cuda", "coreml", "webgpu"] as const) {
            expect(toOrtProvider(i)).toBe(i);
        }
    });

    it("should fall back to cpu", () => {
        expect(toOrtProvider(undefined)).toBe("cpu");
    });
});
