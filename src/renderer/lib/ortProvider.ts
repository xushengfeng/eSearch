import type { setting } from "../../ShareTypes";

type 运行后端 = setting["AI"]["运行后端"];

/**
 * 把设置里的运行后端转换为 onnxruntime-node 的 execution provider 名称。
 * DirectML 在 onnxruntime 里叫 dml，设置值保持 directml 以兼容已保存的设置。
 */
export function toOrtProvider(backend: 运行后端 | undefined) {
    if (backend === "directml") return "dml";
    return backend || "cpu";
}
