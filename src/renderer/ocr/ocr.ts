import type { InitOcrBase } from "esearch-ocr";
import ort from "../lib/ort";
import { toOrtProvider } from "../lib/ortProvider";

const path = require("node:path") as typeof import("path");
const fs = require("node:fs") as typeof import("fs");

export { defaultOcrId, loadOCR };

const defaultOcrId = "0";

function loadOCR(
    store: typeof import("../../../lib/store/renderStore")["default"],
    type: string,
    op?: {
        docCls?: boolean;
    },
) {
    const ocrList = store.get("离线OCR");
    const defaultPaths = {
        det: "ppocr6_small_det.onnx",
        rec: "ppocr6_small_rec.onnx",
        dic: "dic.txt",
        docCls: "doc_cls.onnx",
    };
    const globalDetPath = store.get("OCR.全局det路径") || defaultPaths.det;
    const defaultOcr = ocrList.find((i) => i.id === defaultOcrId);
    if (defaultOcr) {
        defaultOcr.detPath = globalDetPath;
        defaultOcr.recPath = defaultPaths.rec;
        defaultOcr.dicPath = defaultPaths.dic;
    } else {
        ocrList.push({
            id: defaultOcrId,
            name: "",
            detPath: globalDetPath,
            recPath: defaultPaths.rec,
            dicPath: defaultPaths.dic,
            scripts: ["zh-HANS", "en"],
            accuracy: "low",
            speed: "fast",
        });
    }
    const l = ocrList.find((i) => i.id === type);
    if (!l) return null;
    function ocrPath(p: string) {
        if (!p) return "";
        const xp = path.isAbsolute(p)
            ? p
            : path.join(__dirname, "../../assets/onnx/ppocr", p);
        if (fs.existsSync(xp)) return xp;
        return "";
    }
    const detp =
        ocrPath(l.detPath) ||
        ocrPath(globalDetPath) ||
        ocrPath(defaultPaths.det);
    const recp = ocrPath(l.recPath) || ocrPath(defaultPaths.rec);
    const 字典 = ocrPath(l.dicPath) || ocrPath(defaultPaths.dic);
    const docCls = op?.docCls ? ocrPath(defaultPaths.docCls) : undefined;
    console.log(detp, recp, 字典);
    if (!detp || !recp || !字典) {
        console.error("OCR路径错误");
        return null;
    }
    const localOCR = require("esearch-ocr") as typeof import("esearch-ocr");
    const provider = toOrtProvider(store.get("AI.运行后端"));
    console.log("ocr provider", provider);

    return {
        ocr: localOCR,
        config: {
            det: {
                input: detp,
                ratio: 0.75,
            },
            rec: {
                input: recp,
                decodeDic: fs.readFileSync(字典).toString(),
                optimize: {
                    space: l.optimize?.space,
                },
            },
            ...(docCls
                ? {
                      docCls: {
                          input: docCls,
                      },
                  }
                : {}),
            ort,
            ortOption: { executionProviders: [{ name: provider }] },
        } as InitOcrBase,
    };
}
