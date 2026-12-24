import {
    addClass,
    button,
    check,
    dynamicSelect,
    type ElType,
    ele,
    frame,
    image,
    input,
    label,
    pack,
    select,
    spacer,
    trackPoint,
    txt,
    view,
} from "dkh-ui";
import store from "../../../lib/store/renderStore";
import {
    Class,
    cssColor,
    cssVar,
    getImgUrl,
    initStyle,
    setTitle,
} from "../root/root";

const { uIOhook, UiohookKey } =
    require("uiohook-napi") as typeof import("uiohook-napi");
type KeyCode = `${keyof typeof UiohookKey}`;
const fs = require("node:fs") as typeof import("fs");

import { Deflate } from "@lukeed/zlib/deflate";
// @ts-expect-error
import { applyPalette, GIFEncoder, quantize } from "gifenc";
import {
    AudioBufferSource,
    type AudioCodec,
    BufferTarget,
    EncodedPacket,
    EncodedVideoPacketSource,
    getFirstEncodableAudioCodec,
    Mp4OutputFormat,
    Output,
    type OutputFormat,
    WebMOutputFormat,
} from "mediabunny";
import type { RecordRect } from "../../../lib/ipc";
import { renderOn, renderSend, renderSendSync } from "../../../lib/ipc";
import { t } from "../../../lib/translate/translate";
import { typedEntries } from "../../../lib/utils";
import type { IconType } from "../../iconTypes";
import floydSteinberg from "../lib/dither";
import xhistory from "../lib/history";
import { type ApngFrame, muxApng } from "./apngMuxer";
import {
    audioCapture,
    buildTransAudio,
    type SrcAudio,
    sysAudioId,
} from "./audio";
import type { AvifSample } from "./avifMuxer";
import { muxAvif } from "./avifMuxer";
import { encodePngIdat } from "./pngEncoder";
import { muxWebp, type WebpFrame } from "./webpMuxer";

initStyle(store);

setTitle(t("超级录屏"));

type superRecording = {
    time: number;
    isStart?: boolean;
    posi: { x: number; y: number };
    mousedown?: 0 | 1 | 2;
    mouseup?: 0 | 1 | 2;
    wheel?: boolean;
    keydown?: KeyCode;
    keyup?: KeyCode;
    wFoucus?: true;
    wBlur?: true;
}[];

type clip = {
    i: SrcId;
    rect: { x: number; y: number; w: number; h: number };
    transition: number; // 往前数
};

type uiData = {
    clipList: clip[];
    // [start, end]闭区间
    speed: { start: SrcId; end: SrcId; value: number }[];
    eventList: { start: SrcId; end: SrcId; value: unknown }[]; // todo
    remove: { start: SrcId; end: SrcId }[];
};

type FrameX = {
    rect: { x: number; y: number; w: number; h: number };
    timestamp: number;
    isKey?: true;
    event: unknown[];
    isRemoved: boolean;
};

type SrcId = number & { readonly __tag: unique symbol };
type TransId = number & { readonly __tag: unique symbol };

type baseType = (typeof outputType)[number]["type"];

const testMode: "getFrame" | "history" | false = false;

type superInit = {
    sourceId: string;
    fixed?: RecordRect;
};

const initPromise = Promise.withResolvers<superInit>();

const zeroPoint = [0, 0] as const;

let lastUiData: uiData | null = null;
const lastTransOpt: { codec: string; size: string } = {
    codec: "",
    size: "0x0",
};

let lastEncodedChunks: (EncodedVideoChunk | null)[] = [];

/** 最近一次转换编码的编解码器描述（如 avcC），封装 MP4 时需要 */
let transformEncoderMeta: {
    codec: string;
    description: Uint8Array;
} | null = null;

/** 录制得到的音频，见 docs/develop/superRecorderAudio.md */
let srcAudio: SrcAudio | null = null;
/** 变换后的音频，与 transformCs 同一时间轴 */
let transAudio: AudioBuffer | null = null;
let lastAudioUi = "";

// 播放、导出
const outputV = {
    width: 0,
    height: 0,
};

/** H.264 只支持偶数宽高，输出尺寸统一取偶数，偏差不超过 1px */
function evenSize(size: number) {
    return Math.max(2, Math.round(size / 2) * 2);
}

/** 输出画面宽高比：普通录屏取截屏选区，超级录屏取整屏 */
let outputAspect = 0;

// todo 节省内存，可以降低原始分辨率，像鼠标坐标也要缩小
// src原始分辨率
const v = {
    width: 0,
    height: 0,
};

/** 覆盖整屏的最大输出比例镜头框 */
function fullClipRect() {
    const aspect = outputAspect || v.width / v.height;
    let w = v.width;
    let h = w / aspect;
    if (h > v.height) {
        h = v.height;
        w = h * aspect;
    }
    return { x: (v.width - w) / 2, y: (v.height - h) / 2, w, h };
}

const frameLength = store.get("录屏.超级录屏.关键帧间隔");

const srcRate = store.get("录屏.转换.帧率");
const bitrate = store.get("录屏.转换.码率") * 1024 * 1024;

const outputType = [
    { type: "gif", name: "gif" },
    { type: "webp", name: "webp" },
    { type: "apng", name: "apng" },
    { type: "avif", name: "avif" },
    { type: "webm", name: "webm" },
    { type: "mp4", name: "mp4" },
    // { type: "mkv", name: "mkv" },
    // { type: "mov", name: "mov" },
    // { type: "avi", name: "avi" },
    // { type: "ts", name: "ts" },
    // { type: "mpeg", name: "mpeg" },
    // { type: "flv", name: "flv" },
    { type: "png", name: "png" },
] as const;

const defaultSrcId = 0 as SrcId;

let isPlaying = false;
let playI: TransId = 0 as TransId;
let willPlayI: TransId = 0 as TransId;
let playTime = 0;

// let isEditClip = false;

let mousePosi: { x: number; y: number } = { x: 0, y: 0 };

/** 解码帧缓存上限（RGBA 字节），反复预览/跳转时免重复解码 */
const frameCacheLimit = 256 * 1024 * 1024;
/** 播放解码队列深度上限：超过说明供给跟不上消耗，拒排本轮（掉帧维持播放） */
const playQueueLimit = 10;

/** 一路独立的帧获取序列：自带解码器、缓存与调度状态，多路并用互不干扰 */
class frameGetter<Id extends number> {
    private tasks = new Map<
        number,
        ((canvas: OffscreenCanvas | null) => void)[]
    >();
    private willDecodeIs = new Set<number>();
    private lastAddDecodeI = -1;
    /** 已解码帧缓存（按字节限制的 LRU），命中后同步返回 */
    private frameCache = new Map<number, OffscreenCanvas>();
    private frameCacheSize = 0;
    private decoder: VideoDecoder;
    /** 进行中的合批 flush，同一批请求共享 */
    private flushScheduled: Promise<void> | null = null;
    /** 连续播放输出直通回调：有 sink 时输出直接交给它绘制，
     * 不做 OffscreenCanvas 拷贝与入缓存（播放每帧拷贝是性能倒退） */
    private sink: ((frame: VideoFrame) => void) | null = null;

    constructor(private chunk: videoChunk<Id>) {
        this.decoder = this.#newDecoder();
        this.decoder.configure(decoderVideoConfig);
    }

    #newDecoder() {
        return new VideoDecoder({
            output: (frame) => this.#onOutput(frame),
            error: (e) => {
                console.error("Decode error:", e);
                // 出错后 codec 已不可用：无条件重建自愈。
                //（曾有限流跳过重建——但 error 后 codec 已 closed，后续
                // decode 只同步抛 InvalidStateError、不再触发 error 回调，
                // 会永久死亡）
                this.#rebuildDecoder();
            },
        });
    }
    /** codec 死亡自愈：关闭旧实例、作废挂起请求并新建（error 回调或
     * InvalidStateError 捕获时触发）。挂起请求 resolve(null) 由
     * fetchFrame 按最新状态重试，新序列从 k 帧干净重建 */
    #rebuildDecoder() {
        console.log("decoder rebuild");
        try {
            this.decoder.close();
        } catch (e) {
            console.log(e);
        }
        this.#resetPending();
        this.lastAddDecodeI = -1;
        this.decoder = this.#newDecoder();
        this.decoder.configure(decoderVideoConfig);
    }
    #onOutput(frame: VideoFrame) {
        const id = this.chunk.timestamp2Id(frame.timestamp) as number;
        if (id >= 0) this.willDecodeIs.delete(id);
        if (this.sink) {
            // 连续播放：直通绘制，不拷贝入缓存；sink 与本方法负责关闭帧
            try {
                this.sink(frame);
            } catch (e) {
                console.log(e);
            }
            frame.close();
            return;
        }
        if (id < 0) {
            frame.close();
            return;
        }
        const tasks = this.tasks.get(id);
        if (tasks && tasks.length > 0) {
            // 同一帧只绘制一次，缓存并共享给所有等待者
            const canvas = frameTrans2Canvas(frame);
            this.tasks.delete(id);
            this.#cachePut(id, canvas);
            for (const task of tasks) task(canvas);
        } else {
            // 没有请求者的中间帧不做 canvas 拷贝，直接丢弃，避免抢占播放资源
            frame.close();
        }
    }
    /** 作废全部挂起请求，避免解码状态残留导致永久等待 */
    #resetPending() {
        this.willDecodeIs.clear();
        this.lastAddDecodeI = -1;
        for (const tasks of this.tasks.values()) {
            for (const t of tasks) t(null);
        }
        this.tasks.clear();
    }
    /** 列表变化时由 videoChunk 调用：作废请求、清缓存并排空解码队列 */
    async reset() {
        this.#resetPending();
        this.frameCache.clear();
        this.frameCacheSize = 0;
        // flush 失败（解码器异常）不应让转换流程抛错
        await this.decoder.flush().catch((e) => console.log(e));
        // flush 期间残留的旧列表输出仍可能写入缓存，需再清一次
        this.frameCache.clear();
        this.frameCacheSize = 0;
        this.lastAddDecodeI = -1;
    }
    /** 合批 flush：同一执行块内的多个请求共享一次 flush，
     * flush 不夹在解码序列中间；且 flush 之后引擎要求从 k 帧开始，
     * 故 flush 排入时同步重置序列，之后的请求一律从 k 帧重排 */
    #queueFlush() {
        if (this.flushScheduled) return this.flushScheduled;
        const p = (async () => {
            // 等当前执行块结束，本批所有解码已排入队列
            await Promise.resolve();
            this.flushScheduled = null;
            let f: Promise<void>;
            try {
                f = this.decoder.flush();
            } catch (e) {
                // codec 已关闭（closed codec）：重建自愈，
                // 本批 flush 放弃——调用方的重试会用新 decoder 重新排入
                console.log(e);
                this.#rebuildDecoder();
                return;
            }
            // flush 之后必须以 k 帧开头，后续请求从 k 帧重排
            this.lastAddDecodeI = -1;
            await f.catch((e) => console.log(e));
        })();
        this.flushScheduled = p;
        return p;
    }
    /** 从 k 帧重新排入解码直到 to（flush 后的合法序列） */
    #decodeTo(to: number) {
        const list = this.chunk.list;
        const thisKey = list
            .slice(0, to + 1)
            .findLastIndex((c) => c.type === "key");
        this.lastAddDecodeI = -1;
        for (let j = Math.max(thisKey, 0); j <= to; j++) {
            const c = list[j];
            if (!c) continue;
            if (!this.#tryDecode(j, c)) return;
        }
        this.lastAddDecodeI = to;
    }
    /** 排入单帧：占位（空数据）帧绝不入解码（会打死 codec），
     * codec 已关闭时重建自愈；返回 false 表示本序列放弃，由调用方重试 */
    #tryDecode(j: number, c: EncodedVideoChunk): boolean {
        if (c.byteLength === 0) {
            // 占位帧（待渲染的空数据）混入解码序列——正常场景它必在脏区、
            // 请求会先等待渲染完成；走到这里说明序列依赖越过脏区边界，
            // 放弃该序列（有限丢帧）而不是打死 codec 造成全局丢帧
            console.log("placeholder in decode sequence", j);
            return false;
        }
        try {
            this.decoder.decode(c);
        } catch (e) {
            console.log("decode", e);
            if (e instanceof DOMException && e.name === "InvalidStateError") {
                // codec 已关闭：重建后由调用方重试
                this.#rebuildDecoder();
            }
            return false;
        }
        this.willDecodeIs.add(j);
        return true;
    }
    /** 把 i 及其必需的前序帧排入解码队列（保持顺序完整：同序列从已排位置
     * 的下一帧连续补全，不重复不跳过；跨 k 帧则从目标所在 k 帧完整排到 i）；
     * 返回 false 表示排入失败（解码器异常，error 回调会限时重建自愈） */
    #schedule(i: number): boolean {
        if (this.willDecodeIs.has(i)) return true;
        const prevLastAdd = this.lastAddDecodeI;
        // 要么在当前解码序列之后，要么在其他片段
        // 在当前解码序列之后，可以补充序列，在其他片段，则要重新添加序列（因为k帧已经不同了）
        const thisKey = this.chunk.list
            .slice(0, i + 1)
            .findLastIndex((c) => c.type === "key");

        const nowDecodingKey = this.chunk.list
            .slice(0, this.lastAddDecodeI + 1)
            .findLastIndex((c) => c.type === "key");

        // 同一 k 帧序列且目标在已排位置之后：从已排位置的下一帧顺序补全
        //（不重复已排帧，也不跳过中间帧）；否则（跨 k 帧或目标在已排位置前）
        // 必须从 i 所在 k 帧完整排到 i，保证参考链从 k 帧开始严格顺序
        const startI =
            thisKey === nowDecodingKey && i > this.lastAddDecodeI
                ? this.lastAddDecodeI + 1
                : Math.max(thisKey, 0);

        for (let j = startI; j <= i; j++) {
            const c = this.chunk.list[j];
            if (!c) continue;
            if (!this.#tryDecode(j, c)) {
                // 占位混入或 codec 已死：回滚已排位置，
                // 返回 false 交给调用方重试（重建后从 k 帧完整重排）
                this.lastAddDecodeI = prevLastAdd;
                return false;
            }
        }

        this.lastAddDecodeI = i;
        return true;
    }
    /** 播放意图变更（跳转）时调用：丢弃解码队列中旧序列的残留帧，
     * 下次排帧从新位置所在 k 帧完整顺序重建——
     * 旧序列状态与新位置混杂（重复 delta、残留输出）是花屏的来源 */
    resetPlaySeq() {
        this.willDecodeIs.clear();
        this.lastAddDecodeI = -1;
        try {
            // 丢弃队列中未完成的旧序列解码
            this.decoder.reset();
            this.decoder.configure(decoderVideoConfig);
        } catch (e) {
            console.log(e);
        }
    }
    /** 设置连续播放的输出直通回调（null = 关闭，迟到输出直接作废） */
    setSink(fn: ((frame: VideoFrame) => void) | null) {
        this.sink = fn;
    }
    /** 连续播放排帧：只排解码不 flush（flush 会打断 GOP 连续 delta 序列），
     * 输出经 sink 直通绘制。返回 false = 位于脏区（等渲染）、队列积压或
     * 解码失败，调用方跳过本轮即“掉帧”，时间继续推进、维持播放 */
    playRequest(i: Id): boolean {
        if (i < 0 || i >= this.chunk.length) return false;
        // 脏区（待渲染）帧不排：播放层统一处理，占位/旧内容不可入播放序列
        if (dirtyTransIds?.has(i)) return false;
        // 解码供给跟不上消耗：拒排本轮，让队列消化后再排
        if (this.decoder.decodeQueueSize > playQueueLimit) return false;
        return this.#schedule(i);
    }
    #on(
        i: number,
        cb: (canvas: OffscreenCanvas | null) => void,
        signal?: AbortSignal,
    ): boolean {
        if (i < 0 || i >= this.chunk.length || signal?.aborted) {
            cb(null);
            return true;
        }
        // 支持抛弃：立即结算 null；已排入的解码无法撤销，其输出仍会进缓存
        //（Gop 依赖下该帧本来就必经），后续再要时可直接命中“转正”
        signal?.addEventListener("abort", () => cb(null), { once: true });
        const task = this.tasks.get(i) ?? [];
        task.push(cb);
        this.tasks.set(i, task);
        return this.#schedule(i);
    }
    async getFrame(index: Id, signal?: AbortSignal) {
        const cached = this.#cacheGet(index);
        if (cached) return cached;
        const { promise, resolve } =
            Promise.withResolvers<OffscreenCanvas | null>();
        let done = false;
        const ok = this.#on(
            index,
            (c) => {
                if (c) done = true;
                resolve(c);
            },
            signal,
        );
        let flushP = ok ? this.#queueFlush() : Promise.resolve();
        /** 等待所在批次的 flush；返回 false 表示请求已被抛弃 */
        const waitFlush = async () => {
            if (signal) {
                const a = Symbol();
                const r = await Promise.race([
                    flushP.catch(() => null),
                    new Promise<symbol>((res) =>
                        signal.addEventListener("abort", () => res(a), {
                            once: true,
                        }),
                    ),
                ]);
                return r !== a;
            }
            await flushP.catch((e) => console.log(e));
            return true;
        };
        if (!(await waitFlush())) return promise;

        // 按真正解码出的帧判断是否到达：引擎可能只回调了前面几帧
        //（decode 了但目标帧未输出），未到达则从 k 帧重排并多解码几帧重试
        for (let n = 1; n <= 3 && !done; n++) {
            if (signal?.aborted) return promise;
            console.log("decode incomplete, retry", index, n);
            this.#decodeTo(Math.min(index + n * 4, this.chunk.length - 1));
            flushP = this.#queueFlush();
            if (!(await waitFlush())) return promise;
        }
        // 仍未到达，兜底结算避免永久等待（已输出时为幂等空操作）
        resolve(null);
        return promise;
    }

    #cacheGet(i: number) {
        const canvas = this.frameCache.get(i);
        if (!canvas) return null;
        // 刷新 LRU 顺序
        this.frameCache.delete(i);
        this.frameCache.set(i, canvas);
        return canvas;
    }
    #cachePut(i: number, canvas: OffscreenCanvas) {
        const size = canvas.width * canvas.height * 4;
        this.#cacheDelete(i);
        if (size > frameCacheLimit) return;
        while (this.frameCacheSize + size > frameCacheLimit) {
            const oldest = this.frameCache.keys().next();
            if (oldest.done) break;
            this.#cacheDelete(oldest.value);
        }
        this.frameCache.set(i, canvas);
        this.frameCacheSize += size;
    }
    #cacheDelete(i: number) {
        const old = this.frameCache.get(i);
        if (!old) return;
        this.frameCacheSize -= old.width * old.height * 4;
        this.frameCache.delete(i);
    }
}

class videoChunk<Id extends number> {
    private srcList: (EncodedVideoChunk | null)[] = [];
    list: EncodedVideoChunk[] = [];

    private _timestamp2Id = new Map<number, number>();
    /** 本列表的各路帧获取序列，列表变化时逐一重置 */
    private getters = new Set<frameGetter<Id>>();
    private defGetter: frameGetter<Id> | null = null;

    constructor(_list: (EncodedVideoChunk | null)[]) {
        this.setList(_list);
    }
    async setList(_list: (EncodedVideoChunk | null)[]) {
        this.srcList = _list;
        this.list = [];
        for (const s of this.srcList) {
            if (s !== null) this.list.push(s);
        }
        this._timestamp2Id.clear();
        for (const [i, c] of this.list.entries()) {
            this._timestamp2Id.set(c.timestamp, i);
        }
        // 列表已换：各序列作废旧请求、清缓存并排空解码队列，避免残留状态挂起
        await Promise.all([...this.getters].map((g) => g.reset()));

        console.log(
            "size",
            `${this.#byte2mb(this.#sumChunckSize(this.list))}mb`,
        );
    }
    /** 新建一路独立的帧获取序列（独立解码器），供不同 UI 层互不干扰 */
    getGetter() {
        const g = new frameGetter(this);
        this.getters.add(g);
        return g;
    }
    /** 编辑增量发布：就地替换某帧编码数据（timestamp 不变，
     * 索引/映射/缓存键均不受影响）。
     * 调用方保证该帧此前被脏区拦截、无在途解码 */
    replaceAt(i: Id, chunk: EncodedVideoChunk) {
        this.list[i] = chunk;
    }
    /** 默认序列，供一次性/测试使用；界面各层请各自 getGetter 持有 */
    getFrame(index: Id, signal?: AbortSignal) {
        if (!this.defGetter) this.defGetter = this.getGetter();
        return this.defGetter.getFrame(index, signal);
    }
    get length() {
        return this.list.length;
    }
    frame2Id(frame: VideoFrame) {
        return this.timestamp2Id(frame.timestamp);
    }
    timestamp2Id(timestamp: number) {
        return (this._timestamp2Id.get(timestamp) ?? -1) as Id;
    }
    time2Id(time: number) {
        const i = this.list.findIndex((c) => c.timestamp >= ms2timestamp(time));
        if (i === -1) return (this.length - 1) as Id;
        return i as Id;
    }
    getTime(id: Id) {
        return timestamp2ms(this.list.at(id)?.timestamp ?? 0);
    }
    getDuration() {
        return this.getTime(-1 as Id);
    }
    entries() {
        return this.list.entries() as ArrayIterator<[Id, EncodedVideoChunk]>;
    }
    at(i: Id) {
        return this.list.at(i);
    }

    #sumChunckSize(chunks: EncodedVideoChunk[]) {
        return chunks.reduce((acc, cur) => acc + cur.byteLength, 0);
    }

    #byte2mb(byte: number) {
        return (byte / 1024 / 1024).toFixed(2);
    }
}

function uuid() {
    return crypto.randomUUID();
}

function MathClamp(min: number, value: number, max: number) {
    return Math.min(Math.max(min, value), max);
}

function getFreeMemory() {
    const mem = process.getSystemMemoryInfo();
    const sysFree = (mem.free + mem.swapFree) * 1024;
    // @ts-ignore
    const processFree = performance.memory.jsHeapSizeLimit;
    return Math.min(sysFree, processFree);
}

function frameTrans2Canvas(frame: VideoFrame) {
    const canvas = new OffscreenCanvas(frame.codedWidth, frame.codedHeight);
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(frame, 0, 0);
    frame.close();
    return canvas;
}

function listLength() {
    return srcCs.length;
}

let hookStarted = false;

function initKeys(push: (x: Omit<superRecording[0], "time" | "posi">) => void) {
    const keyCodeMap = new Map<number, KeyCode>();
    for (const [i, v] of typedEntries(UiohookKey)) {
        keyCodeMap.set(v, String(i) as KeyCode);
    }

    uIOhook.on("keydown", (e) => {
        const k = keyCodeMap.get(e.keycode);
        if (k)
            push({
                keydown: k,
            });
    });

    uIOhook.on("keyup", (e) => {
        const k = keyCodeMap.get(e.keycode);
        if (k)
            push({
                keyup: k,
            });
    });

    const map = { 1: 0, 2: 1, 3: 2 } as const;

    uIOhook.on("mousedown", (e) => {
        push({
            mousedown: map[e.button as 1 | 2 | 3],
        });
    });
    uIOhook.on("mouseup", (e) => {
        push({
            mouseup: map[e.button as 1 | 2 | 3],
        });
    });

    uIOhook.on("wheel", (e) => {
        console.log(e.direction, e.rotation);
        push({ wheel: true });
    });

    uIOhook.on("mousemove", (e) => {
        mousePosi = { x: e.x, y: e.y };
        push({});
    });

    uIOhook.start();
    hookStarted = true;
}

async function afterRecord(chunks: EncodedVideoChunk[]) {
    transformTimeEl.sv(t("补帧中..."));
    // 补帧
    const m = new Map<number, number>();
    const d = Math.floor(ms2timestamp(1000 / srcRate));
    const firstTime = chunks.at(0)?.timestamp ?? 0;
    let index = 0;
    const frames = frameLength;
    const encodedChunks: EncodedVideoChunk[] = [];
    const decoder = new VideoDecoder({
        output: (frame: VideoFrame) => {
            const t = frame.timestamp - firstTime;
            const sf = new VideoFrame(frame, { timestamp: t });
            encoder.encode(sf, { keyFrame: index % frames === 0 });
            sf.close();
            index++;
            for (let i = 1; i <= (m.get(frame.timestamp) ?? 0); i++) {
                const f = new VideoFrame(frame, { timestamp: t + d * i });
                encoder.encode(f, { keyFrame: index % frames === 0 });
                index++;
                f.close();
            }
            frame.close();
        },
        error: (e) => console.error("Encode error:", e),
    });
    const encoder = new VideoEncoder({
        output: (c: EncodedVideoChunk) => {
            encodedChunks.push(c);
            transformProgressEl.sv(encodedChunks.length / totalFrameCount);
        },
        error: (e) => console.error("Encode error:", e),
    });

    encoder.configure({
        ...encoderVideoConfig,
        framerate: srcRate,
        width: v.width,
        height: v.height,
    });
    decoder.configure(decoderVideoConfig);
    let lastTime = chunks[0].timestamp;
    for (const c of chunks) {
        const count = Math.round((c.timestamp - lastTime) / d);
        if (count > 1) {
            m.set(lastTime, count - 1);
        }
        lastTime = c.timestamp;
    }
    const totalFrameCount =
        chunks.length + m.values().reduce((a, b) => a + b, 0);
    for (const c of chunks) {
        if (c.type === "key") {
            await decoder.flush();
            await encoder.flush();
        }
        decoder.decode(c);
    }
    await decoder.flush();
    await encoder.flush();
    decoder.close();
    encoder.close();
    return encodedChunks;
}

/** 录制还没开始时停止录制视为直接关闭窗口 */
let stopRecord: (cancel?: boolean) => void = () => {
    renderSend("windowClose", []);
};

function ms2timestamp(t: number) {
    return t * 1000;
}

function timestamp2ms(t: number) {
    return t / 1000;
}

function numberPad(n: number, length = 2) {
    return n.toString().padStart(length, "0");
}

function formatTime(t: number) {
    const h = Math.floor(t / 3600000);
    const m = Math.floor((t % 3600000) / 60000);
    const s = Math.floor((t % 60000) / 1000);
    const ms = Math.floor(t % 1000);
    return `${numberPad(h)}:${numberPad(m)}:${numberPad(s)}.${numberPad(ms, 3)}`;
}

/** 选区（截屏画布像素）换算到录制帧坐标 */
function toVideoRect(
    rect: [number, number, number, number],
    screenW: number,
    screenH: number,
) {
    const [x, y, w, h] = rect;
    return {
        x: Math.round((x * v.width) / screenW),
        y: Math.round((y * v.height) / screenH),
        w: Math.max(1, Math.round((w * v.width) / screenW)),
        h: Math.max(1, Math.round((h * v.height) / screenH)),
    };
}

/** 录屏提示条上的计时 */
function tipTime(t: number) {
    const s = Math.trunc(t / 1000);
    const m = Math.trunc(s / 60);
    const h = Math.trunc(m / 60);
    return `${h === 0 ? "" : `${h}:`}${m - 60 * h}:${String(
        s - 60 * m,
    ).padStart(2, "0")}`;
}

function mapKeysOnFrames(chunks: EncodedVideoChunk[], keys: superRecording) {
    const startTime = keys.find((k) => k.isStart)?.time;
    if (!startTime) {
        console.log(keys);
        throw new Error("no start key");
    }
    const newKeys = keys
        .map((i) => ({ ...i, time: i.time - startTime }))
        .filter((i) => i.time > 0);

    const time2Id = new Map<number, SrcId>();
    for (const k of newKeys) {
        const t = ms2timestamp(k.time);
        const chunk = chunks.findIndex(
            (c, i) =>
                c.timestamp <= t &&
                t < (chunks[i + 1]?.timestamp ?? Number.POSITIVE_INFINITY),
        );
        if (chunk === -1) continue;
        time2Id.set(k.time, chunk as SrcId);
    }

    // 获取关键时间
    const clipList: uiData["clipList"] = [];
    const rects: { w: number; h: number }[] = [
        { w: v.width / 3, h: v.height / 3 },
        { w: v.width, h: v.height },
    ]; // 从小到大排列

    function queryRect(points: { x: number; y: number }[]) {
        const minWidth =
            Math.max(...points.map((p) => p.x)) -
            Math.min(...points.map((p) => p.x));
        const minHeight =
            Math.max(...points.map((p) => p.y)) -
            Math.min(...points.map((p) => p.y));
        const rect =
            rects.find((r) => r.w >= minWidth && r.h >= minHeight) ??
            (rects.at(-1) as (typeof rects)[0]);

        const centerX = points.reduce((a, b) => a + b.x, 0) / points.length;
        const centerY = points.reduce((a, b) => a + b.y, 0) / points.length;
        const w = rect.w;
        const h = rect.h;
        const x = MathClamp(0, centerX - w / 2, v.width - w);
        const y = MathClamp(0, centerY - h / 2, v.height - h);
        return { x, y, w, h };
    }

    let lastK: (typeof newKeys)[0] | undefined;
    const nk = newKeys.filter((k) => "mousedown" in k || "mouseup" in k);
    const nk2: (typeof nk)[] = [];
    // 寻找up->down（两个press直接的间隔）>500ms
    for (const k of nk) {
        if ("mousedown" in k && k.time - (lastK?.time ?? 0) > 500) {
            nk2.push([]);
        }
        nk2.at(-1)?.push(k);
        lastK = k;
    }

    console.log(nk2);

    for (const k of nk2) {
        const chunk = time2Id.get(k[0].time);
        if (!chunk) continue;
        const rect = queryRect(k.map((i) => ({ x: i.posi.x, y: i.posi.y })));
        clipList.push({
            i: chunk as SrcId,
            rect,
            transition: ms2timestamp(400),
        });
    }

    const keyList = newKeys.filter((k) => "keydown" in k || "keyup" in k);
    const keyL: { key: KeyCode; start: number; end: number }[] = [];

    for (const k of keyList) {
        if (k.keydown) {
            keyL.push({ key: k.keydown, start: k.time, end: k.time });
        }
        if (k.keyup) {
            const kk = keyL.findLast((i) => i.key === k.keyup);
            if (kk) kk.end = k.time;
            else keyL.push({ key: k.keyup, start: k.time, end: k.time });
        }
    }

    // 区分输入和快捷键
    const isCtrl = (k: KeyCode) =>
        (
            [
                "Ctrl",
                "CtrlRight",
                "Alt",
                "AltRight",
                "Shift",
                "ShiftRight",
            ] as KeyCode[]
        ).includes(k);
    const ctrlKeys: (typeof keyL)[] = [];
    const normalKeys: typeof keyL = [];
    let ctrlLike: null | { start: number; end: number } = null;
    for (const i of keyL) {
        // 以第一个修饰键区间为快捷键区间，其他的键start在此都合并
        if (i.start > (ctrlLike?.end ?? Number.NEGATIVE_INFINITY))
            ctrlLike = null;
        if (isCtrl(i.key)) {
            if (!ctrlLike) {
                ctrlKeys.push([]);
                ctrlLike = { start: i.start, end: i.end };
            }
        }
        if (ctrlLike && ctrlLike.start <= i.start && i.start <= ctrlLike.end) {
            (ctrlKeys.at(-1) as typeof keyL).push(structuredClone(i));
        } else {
            normalKeys.push(i);
        }
    }
    const nCtrlKeys: { key: KeyCode[]; start: number; end: number }[] = [];
    for (const ks of ctrlKeys) {
        const l = ks.flatMap((i) => i.key ?? []);
        const start = Math.min(...ks.map((i) => i.start));
        const end = Math.max(...ks.map((i) => i.end));
        nCtrlKeys.push({ key: l, start, end });
    }
    console.log(keyL, ctrlKeys, nCtrlKeys, normalKeys);

    const speedList: uiData["speed"] = [];

    for (const [i, k] of normalKeys.entries()) {
        const lastKeyTime = normalKeys[i - 1]?.end ?? Number.NEGATIVE_INFINITY;
        if (k.start - lastKeyTime > 1000) {
            speedList.push({
                start: time2Id.get(k.start) as SrcId,
                end: time2Id.get(k.end) as SrcId,
                value: 3,
            });
        } else {
            const last = speedList.at(-1);
            if (!last) continue;
            last.end = time2Id.get(k.end) as SrcId;
        }
    }

    const removeList: uiData["remove"] = [];
    let wFoucus = false;
    for (const i of newKeys) {
        const index = time2Id.get(i.time) as SrcId;
        if (i.wFoucus) {
            removeList.push({ start: index, end: index });
            wFoucus = true;
        }
        if (i.wBlur) {
            if (removeList.length > 0) {
                (removeList.at(-1) as uiData["remove"][0]).end = index;
                wFoucus = false;
            }
        }
    }
    if (wFoucus && removeList.length > 0) {
        (removeList.at(-1) as uiData["remove"][0]).end = (chunks.length -
            1) as SrcId;
    }

    history.setDataF((uidata) => {
        uidata.clipList = clipList;
        uidata.speed = speedList;
        uidata.remove = removeList;
        return uidata;
    }, t("分析镜头位置、速度、删除"));
    history.apply();
}

function renderUiData(data: uiData) {
    timeLineClipEl.setData(data.clipList);
    timeLineSpeedEl.setData(data.speed);
    // @ts-ignore
    timeLineEventEl.setData(data.eventList);
    timeLineRemoveEl.setData(
        data.remove.map((r) => ({ start: r.start, end: r.end, value: null })),
    );
}

function getFrameXs(_data: uiData | null) {
    if (!_data) return [];
    const data: uiData = {
        clipList: _data.clipList.toSorted((a, b) => a.i - b.i),
        speed: _data.speed.toSorted((a, b) => a.start - b.start),
        eventList: _data.eventList.toSorted((a, b) => a.start - b.start),
        remove: _data.remove.toSorted((a, b) => a.start - b.start),
    };
    console.log(data);

    const frameList: FrameX[] = [];

    const speedMap = new Map<number, number>();
    for (const s of data.speed) {
        for (let i = s.start; i <= s.end; i++) speedMap.set(i, s.value);
    }

    const removeSet = new Set<number>();
    for (const r of data.remove) {
        for (let i = r.start; i <= r.end; i++) removeSet.add(i);
    }

    let nowTime = 0;
    const timeMap = new Map<number, number>();
    for (const [i, c] of srcCs.entries()) {
        const next = srcCs.at((i + 1) as SrcId);
        const duration = next ? next.timestamp - c.timestamp : 0;
        const speed = speedMap.get(i) ?? 1;
        const nd = duration / speed;
        timeMap.set(c.timestamp, nowTime);
        if (!removeSet.has(i)) nowTime += nd;
    }

    const getTime = (t: number) => timeMap.get(t) as number;

    const clipList = data.clipList.filter((c) => !removeSet.has(c.i));

    for (const [i, c] of srcCs.entries()) {
        const f: FrameX = {
            rect: fullClipRect(),
            timestamp: getTime(c.timestamp) ?? 0,
            event: [],
            isRemoved: false,
        };

        f.isRemoved = removeSet.has(i);
        if (f.isRemoved) {
            frameList.push(f);
            continue;
        }

        // clip
        if (clipList.length > 0) {
            // 补充首尾，方便查找区间
            const firstClip = structuredClone(
                clipList.at(0) as uiData["clipList"][0],
            );
            firstClip.i = 0 as SrcId;
            const lastClip = structuredClone(
                clipList.at(-1) as uiData["clipList"][0],
            );
            lastClip.i = (listLength() - 1) as SrcId;
            const l = structuredClone(clipList);
            l.unshift(firstClip);
            l.push(lastClip);

            const bmClip = l.find((c) => c.i === i);
            if (bmClip) {
                f.rect = bmClip.rect;
            } else {
                const clipI = l.findLastIndex((c) => c.i < i);
                const clip = l[clipI];
                const nextClip = l[clipI + 1];
                const clipTime = getTime(
                    (srcCs.at(clip.i) as EncodedVideoChunk).timestamp,
                );
                const nextClipTime = getTime(
                    (srcCs.at(nextClip.i) as EncodedVideoChunk).timestamp,
                );
                const t = getTime(c.timestamp);
                f.rect = getClip(clip, clipTime, t, nextClip, nextClipTime);
            }
        }

        frameList.push(f);
    }

    for (let i = 0; i < frameList.length; i += frameLength) {
        for (let j = i; j < i + frameLength && j < frameList.length; j++) {
            const f = frameList[j];
            if (!f.isRemoved) {
                f.isKey = true;
                break;
            }
        }
    }

    console.log(frameList);

    return frameList;
}

function getClip(
    last: clip,
    lastT: number,
    t: number,
    next: clip,
    nextT: number,
) {
    const transition = Math.min(next.transition, nextT - lastT);
    if (t < nextT - transition || t > nextT) {
        return last.rect;
    }
    const v = easeOutQuint((t - (nextT - transition)) / transition);
    return {
        x: (1 - v) * last.rect.x + v * next.rect.x,
        y: (1 - v) * last.rect.y + v * next.rect.y,
        w: (1 - v) * last.rect.w + v * next.rect.w,
        h: (1 - v) * last.rect.h + v * next.rect.h,
    };
}

function easeOutQuint(x: number): number {
    return 1 - (1 - x) ** 5; // todo 更多 easing
}

/** 本次编辑尚未重编码完成的帧（trans id 空间）；null = 无进行中的编辑。
 * 脏帧的加载请求会挂起等待其处理完成，播放到脏帧则暂停 */
let dirtyTransIds: Set<number> | null = null;
/** 编辑代数：每轮 runTransform 提前段递增；被中断的旧 run 迟到的
 * 编码输出按代数校验丢弃，不污染新一轮的脏区 */
let dirtyRunId = 0;
/** 脏帧处理完成的等待者：trans id → 结算函数 */
const dirtyWaiters = new Map<number, ((ok: boolean) => void)[]>();

function isDirty(id: TransId) {
    return dirtyTransIds?.has(id) ?? false;
}
/** 等待帧退出脏区（编辑处理到它）；signal 抛弃（新跳转）时返回 false */
function waitDirty(id: TransId, signal?: AbortSignal): Promise<boolean> {
    if (!isDirty(id)) return Promise.resolve(true);
    if (signal?.aborted) return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const ws = dirtyWaiters.get(id) ?? [];
    ws.push(resolve);
    dirtyWaiters.set(id, ws);
    signal?.addEventListener("abort", () => resolve(false), { once: true });
    return promise;
}
/** 放行全部等待者并清空脏区（编辑完成 / 失败 / 无事可做） */
function clearDirty() {
    dirtyTransIds = null;
    for (const ws of dirtyWaiters.values()) {
        for (const w of ws) w(true);
    }
    dirtyWaiters.clear();
}
/** 统一帧获取：序列（id/时间）同步确定，具体内容异步——
 * 不变帧（不在渲染范围）的 promise 立即消费、保持同批合批；
 * 需要渲染的帧挂延迟 promise，该帧渲染完成后再解码。
 * 结构前后差别由转换逻辑（runTransform）内部处理，调用方无感。
 * 被新任务打断（setList 作废返回 null）不产生空白：循环重试，
 * 每轮先按最新脏区判断走“立即”或“等待”，遵循最新任务的获得与
 * 等待逻辑；signal 抛弃（新跳转）或重试耗尽返回 null */
async function fetchFrame(
    getter: frameGetter<TransId>,
    id: TransId,
    signal?: AbortSignal,
): Promise<OffscreenCanvas | null> {
    for (let n = 0; n < 3; n++) {
        if (signal?.aborted) return null;
        if (isDirty(id)) {
            // 需要渲染的帧：等它处理完成（等待期间可能又被新任务标脏，
            // 重走循环按新任务的脏区重新判断）
            if (!(await waitDirty(id, signal))) return null;
            continue;
        }
        const canvas = await getter.getFrame(id, signal);
        if (canvas) return canvas;
        if (signal?.aborted) return null;
        // null：被新任务的 setList 作废或解码失败——
        // 作废发生时新任务状态已就绪，立即按其序列/脏区重试
    }
    return null;
}
/** 单帧重编码完成：增量发布到预览列表、解除脏标记并唤醒该帧等待者；
 * runId 与当前编辑代数不符（该 run 已被新编辑打断）时丢弃 */
function publishFrame(srcId: number, chunk: EncodedVideoChunk, runId: number) {
    if (runId !== dirtyRunId) return;
    const transId = src2trans(srcId as SrcId);
    if (transId === undefined) return;
    transformCs.replaceAt(transId, chunk);
    if (dirtyTransIds?.delete(transId)) {
        const ws = dirtyWaiters.get(transId);
        if (ws) {
            dirtyWaiters.delete(transId);
            for (const w of ws) w(true);
        }
    }
}
/** 脏帧的结构占位：首次编码无基底时保持列表长度（脏区拦截保证不会被解码） */
function placeholderChunk(timestamp: number, type: "key" | "delta") {
    return new EncodedVideoChunk({ data: new Uint8Array(0), timestamp, type });
}

/** 正在进行的转换；相同请求（参数 + ui 数据）直接加入，不打断它 */
let runningTransform: { key: string; promise: Promise<true | null> } | null =
    null;

/** 等待处理链完全完成：任务只会被“加入的新任务”打断（同步接管其状态），
 * 被取代（resolve null）或完成后若仍有后续任务则继续等待——
 * 消费方（导出）永远拿到链尾的完成态，不会基于半截状态工作。
 * 返回 false 表示这一轮转换出错，导出应中止 */
async function waitProcessing(op?: Partial<typeof lastTransOpt>) {
    let ok = await transform(op);
    while (runningTransform) {
        ok = await runningTransform.promise;
    }
    return ok === true;
}

async function transform(op?: Partial<typeof lastTransOpt>) {
    const key = JSON.stringify([op ?? null, history.getData()]);
    // 同一任务直接加入（不打断）
    if (runningTransform?.key === key) return runningTransform.promise;

    // 打断总是由“加入新任务”驱动：abort 后新 runTransform 的同步段
    // 立即接管旧任务的半截状态（脏区/映射/列表/等待者交接），
    // 不存在只中止不接管的裸打断；预览与播放与本任务同批启动，
    // 从首次获取起就遵循本任务的获得与等待逻辑
    lastTransformAbort?.abort();
    const { promise, resolve } = Promise.withResolvers<true | null>();
    for (const task of transformTask) {
        task(null);
    }
    transformTask.clear();
    transformTask.add(resolve);
    /** 只由本次 run 结算，避免旧 run 完成时唤醒新加入的等待者 */
    const waiters: ((value: true | null) => void)[] = [resolve];
    const myPromise = promise;
    runningTransform = { key, promise };

    lastTransformAbort = new AbortController();
    runTransform(op, lastTransformAbort.signal)
        .then(() => {
            for (const task of waiters) task(true);
        })
        .catch((e) => {
            console.log(e);
            // 编辑失败：放行脏区等待者，避免跳转/预览永久挂起
            clearDirty();
            // 出错时也要结算，避免调用方永远等待
            for (const task of waiters) task(null);
        })
        .finally(() => {
            if (runningTransform?.promise === myPromise)
                runningTransform = null;
            for (const task of waiters) transformTask.delete(task);
        });

    return promise;
}

async function runTransform(
    op?: Partial<typeof lastTransOpt>,
    signal = new AbortController().signal,
) {
    if (signal.aborted) return;

    const nowUi = history.getData();

    const joinOp = {
        codec: baseCodec,
        size: `${outputV.width}x${outputV.height}`,
        ...op,
    };

    const forceRerendAll = (() => {
        for (const [i, v] of typedEntries(joinOp)) {
            if (v !== lastTransOpt[i]) return true;
        }
        return false;
    })();
    let resume = false;
    if (!forceRerendAll) {
        if (JSON.stringify(nowUi) === JSON.stringify(lastUiData)) {
            if (dirtyTransIds === null) {
                // 无事可做（如撤销回原样）：放行上一轮遗留的脏区等待者
                clearDirty();
                return;
            }
            // 上一 run 中断遗留：JSON 相同证明结构已随提前段发布且 lastUiData
            // 已同步，列表与之仅差未完成的内容（脏区）——补完编码即可，
            // 不重跑提前段，避免回滚上一 run 已发布的帧
            resume = true;
        }
    }
    console.trace("transform");
    const frameXs = getFrameXs(nowUi);

    let needEncode: Set<number>;
    if (resume) {
        // 遗留脏区反推回 src 空间，作为本轮编码范围
        needEncode = new Set<number>();
        for (const t of dirtyTransIds ?? []) {
            const s = trans2srcM.get(t);
            if (s !== undefined) needEncode.add(s);
        }
    } else {
        const lastFrameXs = getFrameXs(lastUiData);
        // 注意区分两类帧：diffFrameXs 产出的 needReRender 是“逻辑变化帧”，
        // 经 GOP 依赖扩展后才是 needEncode“实际渲染帧”（依赖帧虽未变化也
        // 须重渲染）——脏区/编码范围一律按 needEncode（渲染范围）计算
        needEncode = forceRerendAll
            ? new Set(Array.from({ length: frameXs.length }, (_, i) => i))
            : diffFrameXs(lastFrameXs, frameXs);
    }

    const needDecode = new Set<number>();
    // 编辑代数：被中断的旧 run 迟到的编码输出按代数校验丢弃（须先于一切 await）
    dirtyRunId++;
    const myRunId = dirtyRunId;

    let transformed: (EncodedVideoChunk | null)[];

    if (resume) {
        // 结构已发布：把当前列表摊回 src 空间作基底，
        // 保留上一 run 已发布的帧内容（不重发布、不回滚）
        transformed = new Array(frameXs.length).fill(null);
        for (const [t, s] of trans2srcM) {
            transformed[s] = transformCs.at(t as TransId) ?? null;
        }
    } else {
        transformed = structuredClone(lastEncodedChunks);

        // ———— 增量发布：结构立即生效、脏区先建立，预览/播放不必等全部处理完成 ————
        // 1. 补齐结构：移除帧 → null；无基底的帧放占位（保持列表长度，脏区拦截
        //    保证占位不会被解码）——含“上一轮已删除、本轮恢复”的帧（值为 null）
        //    同时统一时间坐标：变速/删除会移动 timeMap，非脏帧内容不变但
        //    时间戳必须同步到新播放时间，否则 list 新旧时间戳混用——
        //    time2Id（时间→帧索引）、时长、以及 setList 建的 timestamp2Id
        //    会与 replaceAt 的新时间戳对不上，导致解码输出映射失败、帧不显示
        for (const [i, f] of frameXs.entries()) {
            if (f.isRemoved) {
                transformed[i] = null;
                continue;
            }
            const c = transformed[i];
            if (c === undefined || c === null) {
                transformed[i] = placeholderChunk(
                    f.timestamp,
                    f.isKey ? "key" : "delta",
                );
            } else if (c.timestamp !== f.timestamp) {
                const data = new Uint8Array(c.byteLength);
                c.copyTo(data);
                transformed[i] = new EncodedVideoChunk({
                    data,
                    timestamp: f.timestamp,
                    type: c.type,
                });
            }
        }
        // 2. 立即重建映射（remove 结构变化即时反映到时长/跳转/播放头）；
        //    重建前快照用于检测结构变化（如删除帧导致 trans id 空间平移）
        const oldStruct = new Map(trans2srcM);
        trans2srcM.clear();
        src2transM.clear();
        let transCount = 0;
        for (const [i, f] of frameXs.entries()) {
            trans2srcM.set(transCount, i);
            src2transM.set(i, transCount);
            if (!f.isRemoved) transCount++;
        }
        const structChanged =
            oldStruct.size !== trans2srcM.size ||
            [...trans2srcM].some(([k, v]) => oldStruct.get(k) !== v);
        // 3. 建立脏区：未重编码完成的帧，其加载请求将等待处理完成
        const nextDirty = new Set<number>();
        for (const id of needEncode) {
            if (frameXs.at(id)?.isRemoved) continue;
            const t = src2transM.get(id);
            if (t !== undefined) nextDirty.add(t);
        }
        if (structChanged) {
            // 结构变化使挂起等待者的 trans id 全部失效：作废（返回 false），
            // 结构刷新（afterTrans）后调用方会用新 id 重新请求
            for (const ws of dirtyWaiters.values()) {
                for (const w of ws) w(false);
            }
            dirtyWaiters.clear();
            // 播放头意图经 src 空间（结构稳定）换算到新结构，避免指向平移后的错位帧
            const oldSrc = oldStruct.get(
                MathClamp(willPlayI, 0, Math.max(oldStruct.size - 1, 0)),
            );
            const newId =
                oldSrc === undefined ? undefined : src2transM.get(oldSrc);
            if (newId !== undefined) willPlayI = newId as TransId;
        } else {
            // 结构未变（id 稳定）：新脏区之外的旧等待者直接放行
            for (const [id, ws] of [...dirtyWaiters]) {
                if (!nextDirty.has(id)) {
                    dirtyWaiters.delete(id);
                    for (const w of ws) w(true);
                }
            }
        }
        dirtyTransIds = nextDirty;
        // 结构发布即同步 lastUiData：中断后列表与 lastUiData 保持一致，
        // 后续相同 JSON 的请求走 resume 补完，而不是误判“无事可做”
        lastUiData = nowUi;
        // 4. 发布基底列表（结构生效；脏帧内容暂为上次结果，但被脏区拦截不加载）
        await transformCs.setList(transformed);
    }

    if (needEncode.size > 0) {
        transformProgressEl.sv(0);
        transformTimeEl.sv(t("开始处理"));
        const Tdiff = performance.now();

        let runCount = 0;

        function run() {
            runCount++;
            transformProgressEl.sv(runCount / needDecode.size);
        }

        const decoder = new VideoDecoder({
            output: (frame: VideoFrame) => {
                // 解码 处理 编码
                const id = srcCs.timestamp2Id(frame.timestamp);
                const frameX = frameXs.at(id);
                if (!frameX || frameX?.isRemoved) {
                    if (!frameX) {
                        console.log(
                            `frame ${frame.timestamp} ${id} not found in uiData`,
                        );
                    }
                    run();
                    frame.close();
                    return;
                }
                const nFrame = transformX(frame, frameX);
                encoder.encode(nFrame.frame, { keyFrame: nFrame.isKey });
                nFrame.frame.close();
            },
            error: (e) => console.error("Decode error:", e),
        });
        const encoder = new VideoEncoder({
            output: (
                c: EncodedVideoChunk,
                metadata?: EncodedVideoChunkMetadata,
            ) => {
                const description = metadata?.decoderConfig?.description;
                if (description && metadata?.decoderConfig) {
                    const bytes =
                        description instanceof ArrayBuffer
                            ? new Uint8Array(description).slice()
                            : new Uint8Array(
                                  description.buffer,
                                  description.byteOffset,
                                  description.byteLength,
                              ).slice();
                    transformEncoderMeta = {
                        codec: metadata.decoderConfig.codec,
                        description: bytes,
                    };
                }
                const id = srcCs.timestamp2Id(c.timestamp);
                if (id === -1) {
                    console.log("no id", c.timestamp);
                    return;
                }
                // 坐标统一：列表基底与尾部 copyTo 都是“播放时间”坐标
                //（getFrameXs 的 timeMap），encoder 输出是 src 时间戳——
                // 直接入列会导致 timestamp2Id 映射不上，该帧加载失败
                const data = new Uint8Array(c.byteLength);
                c.copyTo(data);
                const u = new EncodedVideoChunk({
                    data,
                    timestamp: frameXs.at(id)?.timestamp ?? 0,
                    type: c.type,
                });
                transformed[id] = u;
                run();
                // 单帧处理完成：立即发布（内容可见）并唤醒等待该帧的加载
                publishFrame(id, u, myRunId);
            },
            error: (e) => console.error("Encode error:", e),
        });
        const c = codecMap.get(joinOp.codec);
        if (!c) {
            // todo 提示不支持
            return;
        }
        encoder.configure({
            codec: c.codec,
            hardwareAcceleration: c.isEnAcc
                ? "prefer-hardware"
                : "no-preference",
            width: outputV.width,
            height: outputV.height,
            framerate: srcRate,
        });
        decoder.configure(decoderVideoConfig);

        let inThisClip = false;
        for (let i = srcCs.length - 1; i >= 0; i--) {
            if (needEncode.has(i)) inThisClip = true;
            if (inThisClip) needDecode.add(i);
            if (srcCs.at(i as SrcId)?.type === "key") inThisClip = false;
        }

        for (const chunk of Array.from(needDecode)
            .toSorted((a, b) => a - b)
            .map((i) => srcCs.at(i as SrcId) as EncodedVideoChunk)) {
            if (chunk.type === "key") {
                if (signal.aborted) break;
                await decoder.flush();
                await encoder.flush();
            }
            decoder.decode(chunk);
        }

        let aborted = false;
        function abort() {
            if (aborted) return;
            aborted = true;
            console.log("transform abort");
            try {
                decoder.close();
                encoder.close();
            } catch (e) {
                console.log(e);
            }
        }

        signal.addEventListener("abort", abort);
        // addEventListener 不会补发已发生的 abort，此时需手动清理
        if (signal.aborted) abort();

        if (!signal.aborted) {
            /**@see {@link ../../docs/develop/superRecorder.md#转换（编辑）} */
            try {
                await decoder.flush();
                await encoder.flush();
            } catch (e) {
                // flush 期间被关闭会抛错，交由 abort 清理即可
                if (!signal.aborted) throw e;
            }
            signal.removeEventListener("abort", abort);
            if (!aborted) {
                decoder.close();
                encoder.close();
            }

            const Tend = performance.now();

            transformTimeEl.sv(
                `${t("处理帧数：")}${needDecode.size} ${t("处理：")}${((Tend - Tdiff) / needDecode.size).toFixed(0)}ms/f ${t("总耗时：")}${((Tend - Tdiff) / 1000).toFixed(0)}s`,
            );
        }
    }

    if (signal.aborted) return;

    for (const [i, v] of typedEntries(joinOp)) if (v) lastTransOpt[i] = v;
    lastUiData = nowUi;
    console.log(trans2srcM, src2transM);

    lastEncodedChunks = transformed.map((chunk, i) => {
        if (chunk === null) return null;
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        return new EncodedVideoChunk({
            data: data,
            timestamp: frameXs.at(i)?.timestamp ?? 0,
            type: chunk.type,
        });
    });

    // 结构与内容已通过「开头 setList + 逐帧 publishFrame」增量发布，
    // 这里不再整体 setList——否则会作废编辑期间进行中的加载
    transformProgressEl.sv(1);
    clearDirty();

    await updateAudio(nowUi, frameXs);
}

/** 让音频跟随编辑（删除、变速），失败时退化为无音频，不影响视频流程 */
async function updateAudio(nowUi: uiData, frameXs: FrameX[]) {
    try {
        const uiJson = JSON.stringify(nowUi);
        if (uiJson === lastAudioUi) return;
        if (!srcAudio) {
            transAudio = null;
            return;
        }
        const srcTimes: number[] = [];
        for (let i = 0; i < srcCs.length; i++) {
            srcTimes.push(srcCs.getTime(i as SrcId));
        }
        transAudio = await buildTransAudio(
            srcAudio,
            frameXs,
            srcTimes,
            srcCs.getDuration(),
        );
        lastAudioUi = uiJson;
    } catch (e) {
        console.error("超级录屏：音频变换失败", e);
        transAudio = null;
    }
}

function diffFrameXs(old: FrameX[], now: FrameX[]) {
    const oldIds = getFrameXsIds(old);
    const nowIds = getFrameXsIds(now);
    const needReRender = new Set<number>();
    for (const [i, nid] of nowIds.entries()) {
        const oid = oldIds.at(i);
        if (!oid) {
            needReRender.add(i);
            continue;
        }
        if (nid.id !== oid.id) {
            needReRender.add(i);
        }
    }
    const keys = now.flatMap((f, i) => (f.isKey ? i : []));
    keys.push(now.length);
    // gop结尾是remove，那就不用渲染那块，进行trim
    for (let i = 0; i < keys.length - 1; i++) {
        for (let j = keys[i + 1] - 1; j >= keys[i]; j--) {
            if (now[j].isRemoved) {
                needReRender.delete(j);
            } else {
                break;
            }
        }
    }
    // 某个帧变，encode需要，前面的帧们要渲染，后面的帧们依赖前面的，所以整个gop都重新渲染
    const needEncode = new Set<number>();
    for (const x of needReRender) {
        if (needEncode.has(x)) continue;
        const sI = keys.findLastIndex((i) => i <= x);
        for (let i = keys[sI]; i < keys[sI + 1]; i++) needEncode.add(i);
    }
    console.log(needReRender, needEncode);

    return needEncode;
}

function getFrameXsIds(frameXs: FrameX[]) {
    const ids: Omit<FrameX, "timestamp">[] = [];
    for (const f of frameXs) {
        ids.push({
            event: f.event,
            isRemoved: f.isRemoved,
            rect: f.rect,
            isKey: f.isKey,
        });
    }
    return ids.map((i) => {
        const id = JSON.stringify(i);
        return { id, isRemoved: i.isRemoved };
    });
}

function transformX(frame: VideoFrame, frameX: FrameX) {
    const t = renderFrameX(frame, frameX);
    const canvas = t.canvas;
    const nFrame = new VideoFrame(canvas, {
        timestamp: frame.timestamp,
    });
    return { frame: nFrame, isKey: t.isKey };
}

function renderFrameX(frame: VideoFrame, frameX: FrameX) {
    const canvas = new OffscreenCanvas(outputV.width, outputV.height);
    const ctx = canvas.getContext("2d")!;
    const clip = frameX.rect;
    ctx.drawImage(
        frame,
        clip.x,
        clip.y,
        clip.w,
        clip.h,
        ...zeroPoint,
        outputV.width,
        outputV.height,
    );
    frame.close();
    return { canvas, isKey: Boolean(frameX.isKey) };
}

async function afterTrans() {
    const i = Math.min(willPlayI, transformCs.length - 1) as TransId;
    // 立即对齐播放头与播放序列（不等内容处理——脏帧由各自加载路径等待），
    // 使 afterTransTask 快速完成，编辑进行中即可播放/交互
    playI = i;
    willPlayI = i;
    onPlay(transformCs.getTime(i));
    // 预热播放解码序列（脏帧由 playRequest 统一拒绝，不把待渲染内容
    // 排进播放序列）
    playFrameGet.playRequest(i);
    // 主画面 / 预览轴 / 帧轴后台加载：干净帧直接显示，脏帧自动等待
    // 对应区域处理完成（录屏后首次编辑：预留帧序列先执行、逐帧跟进）
    Promise.all([jump2id(i), showThumbnails(), showNowFrames(i, true)]).catch(
        (e) => console.error("afterTrans", e),
    );
}

/** 记录最近一次 afterTrans（播放头对齐 + 预览刷新发起）；
 * 它快速完成（不等内容处理），播放启动前等待它避免播放头竞态 */
let afterTransTask: Promise<void> = Promise.resolve();
function runAfterTrans() {
    afterTransTask = afterTrans().catch((e) => console.error("afterTrans", e));
    return afterTransTask;
}

async function playId(i: TransId, force = false) {
    if (i === playI && !force) return;

    const c = transformCs.at(i);
    if (!c) {
        console.log("no chunk", i);
        return;
    }
    // 播放意图回退（循环到头、编辑后重开）时重置迟到帧过滤基线
    if (c.timestamp < playLastDrawTs) playLastDrawTs = c.timestamp;
    if (!playFrameGet.playRequest(i)) {
        // 供给不足或解码失败：跳过本轮（掉帧），
        // 时间继续推进维持播放，下轮队列消化后再排
        return;
    }
    playI = i;
    willPlayI = i;
}

let audioCtx: AudioContext | null = null;
let playNode: AudioBufferSourceNode | null = null;

function getAudioCtx() {
    if (!audioCtx) audioCtx = new AudioContext();
    if (audioCtx.state === "suspended") {
        audioCtx.resume().catch((e) => console.warn(e));
    }
    return audioCtx;
}

/** 从媒体时间 offsetMs 处开始播放预览音频 */
function audioStart(offsetMs: number) {
    audioStop();
    if (!transAudio) return;
    const ctx = getAudioCtx();
    const node = ctx.createBufferSource();
    node.buffer = transAudio;
    node.connect(ctx.destination);
    node.start(0, Math.max(0, offsetMs / 1000));
    playNode = node;
}

function audioStop() {
    if (!playNode) return;
    try {
        playNode.stop();
    } catch (e) {
        console.error(e);
    }
    playNode.disconnect();
    playNode = null;
}

async function play() {
    if (!isPlaying) return;

    const dTime = performance.now() - playTime;
    onPlay(dTime);

    const i = transformCs.time2Id(dTime);
    // 编辑尚未处理到此处（脏区）：暂停播放（时间与音频停止），
    // 编辑推进后用户可继续播放
    if (isDirty(i)) {
        playEl.sv(false);
        pause();
        return;
    }
    await playId(i);

    // 按时间判断结尾而非 playI：掉帧跳过排入时 playI 可能滞后，
    // 仍需按时收尾（音频独立播完，画面正常归零）
    if (i >= transformCs.length - 1) {
        playEnd();
    }

    requestAnimationFrame(() => {
        play();
    });
}

function onPlay(dTime: number) {
    playTimeEl.sv(dTime);
    timeLineControlPoint.sv(trans2src(transformCs.time2Id(dTime)));
}

function setPlaySize() {
    canvas.width = outputV.width;
    canvas.height = outputV.height;
}

function resetPlayTime() {
    const dTime = timestamp2ms(transformCs.at(playI)?.timestamp ?? 0);
    playTime = performance.now() - dTime;
}

/** 主画面画布的覆盖代数：同一画布只能由最新一轮绘制（旧轮内容是过期位置）。
 * 只作用于主画面，与底部预览序列无关；自动刷新（afterTrans）以 willPlayI
 * 为准，与用户跳转轮绘制同一位置，不存在语义上的丢弃 */
let jumpGen = 0;
/** 仅用户跳转的解码请求挂此信号：下次用户跳转才丢弃上一轮未完成请求 */
let seekAbort: AbortController | undefined;

async function jump2id(id: TransId, signal?: AbortSignal) {
    const gen = ++jumpGen;
    // 内容层异步：不变帧立即加载，渲染中的帧等完成（可被新跳转抛弃）
    const fcanvas = await fetchFrame(mainFrameGet, id, signal);
    if (!fcanvas) {
        if (!signal?.aborted) console.log("no frame", id);
        return;
    }
    // 已有更新的跳转，抛弃过期画面
    if (gen !== jumpGen) return;
    canvas
        .getContext("2d")
        ?.drawImage(
            fcanvas,
            ...zeroPoint,
            fcanvas.width,
            fcanvas.height,
            ...zeroPoint,
            outputV.width,
            outputV.height,
        );
    willPlayI = id;
}

async function jump2idUi(id: SrcId) {
    const transId = src2trans(id);
    if (transId === undefined) return;
    // 同步更新状态（先于暂停，使随后的自动刷新也指向新位置），
    // 快速连点时下一步基于最新位置计算
    willPlayI = transId;
    playTimeEl.sv(transformCs.getTime(transId));
    timeLineControlPoint.sv(id);
    // 分层管理：播放中跳转先停止播放层（播放循环与音频），
    // 由预览层接管，避免播放画面与跳转静止帧互相覆盖
    if (isPlaying) {
        playEl.sv(false);
        pause();
    }
    // 播放序列与新位置无关：丢弃解码队列中旧序列残留，
    // 下次播放从新位置所在 k 帧完整顺序解码，避免旧状态混杂导致花屏
    playFrameGet.resetPlaySeq();
    // 用户触发的丢弃：只抛弃上一个用户跳转轮未完成的请求
    //（自动刷新的轮次不挂此 signal，不会被丢弃）
    seekAbort?.abort();
    seekAbort = new AbortController();
    const signal = seekAbort.signal;
    // 主画面与帧轴并行加载
    await Promise.all([
        jump2id(transId, signal),
        showNowFrames(transId, false, signal),
    ]);
}

function pause() {
    isPlaying = false;
    audioStop();
    // 关闭直通绘制：暂停后迟到的解码输出全部作废，
    // 不覆盖跳转/静止帧；下次播放时重新开启
    playFrameGet.setSink(null);

    onPause();
}

async function playEnd() {
    isPlaying = false;
    audioStop();
    // 屏蔽尾部迟到输出，随后 jump2idUi 归零画面不被覆盖
    playFrameGet.setSink(null);
    playEl.sv(false);

    await playId(0 as TransId, true);
    await jump2idUi(trans2src(0 as TransId) ?? defaultSrcId);
}

function onPause() {
    // 暂停时跟随最新意图位置（跳转会先于 pause 更新 willPlayI），
    // 与用户跳转轮的窗口一致，并发填充同一批格子、天然收敛
    showNowFrames(willPlayI);
}

/** 预览轴刷新：一轮 6 帧完整获取，不因代码自动刷新而丢弃；
 * 并发轮各自填充自己的格子，最新一轮的格子在 DOM 中，天然收敛 */
async function showThumbnails() {
    // 结构发布即可，不等编辑内容处理完成——编辑期间预览照常进行
    transform();

    const tW = 300;
    const tH = Math.floor((tW * outputV.height) / outputV.width);
    const count = 6;

    // 一次性建好占位再并行解码，避免串行等待与布局跳动
    timeLineMain.clear();
    const fills: (() => Promise<void>)[] = [];
    for (let i = 0; i < count; i++) {
        const id = Math.floor((i / count) * transformCs.length) as TransId;
        const canvasEl = ele("canvas")
            .attr({
                width: tW,
                height: tH,
            })
            .style({
                maxWidth: "100%",
                maxHeight: "100%",
            });
        timeLineMain.add(
            view()
                .style({
                    width: `calc(100% / ${count})`,
                    height: "100%",
                    pointerEvents: "none",
                })
                .add(canvasEl),
        );
        // 统一内容获取：不变帧立即、渲染中的帧等完成
        const p = fetchFrame(thumbFrameGet, id);
        fills.push(async () => {
            const canvas = await p;
            if (!canvas) {
                console.log("no frame", id);
                return;
            }
            canvasEl.el
                .getContext("2d")!
                .drawImage(
                    canvas,
                    ...zeroPoint,
                    outputV.width,
                    outputV.height,
                    ...zeroPoint,
                    tW,
                    tH,
                );
        });
    }
    // 并行填充：单帧较慢或失败不影响其他缩略图
    await Promise.all(fills.map((fill) => fill()));
}

/** 帧轴刷新：显示窗口 7 帧完整获取，不因代码自动刷新而丢弃；
 * 只有用户跳转（jump2idUi 的 seekAbort）才会丢弃上一轮未完成的请求。
 * 多轮并发时内容按 data-i 幂等填充，落空的格子（已被移除）自然跳过 */
async function showNowFrames(
    centerId: TransId,
    force = false,
    signal?: AbortSignal,
) {
    // 结构发布即可，不等编辑内容处理完成——编辑期间预览照常进行
    transform();

    const tW = 300;
    const tH = Math.floor((tW * outputV.height) / outputV.width);
    /** 显示窗口半径（页面固定 7 格，不随预取变化） */
    const showHalf = 3;
    /** 预取半径：窗口外前后再多解码几帧只入缓存、不建格子，
     * 跳转进入窗口时直接缓存命中 */
    const prefetchHalf = 6;

    for (const c of timeLineFrame.queryAll(":scope > *")) {
        const i = Number(c.el.getAttribute("data-i"));
        if (force || i < centerId - showHalf || centerId + showHalf + 1 <= i) {
            c.remove();
        }
    }

    /** 需要（重新）加载的格子，全部先发出请求再并行填充 */
    const pending: { i: number; p: Promise<OffscreenCanvas | null> }[] = [];
    /** 统一内容获取：不变帧立即、渲染中的帧等完成（见 fetchFrame） */
    const load = (id: TransId) => fetchFrame(previewFrameGet, id, signal);
    for (let i = centerId - showHalf; i <= centerId + showHalf; i++) {
        const id = i as TransId;
        const inRange = 0 <= i && i < transformCs.length;
        let exist = timeLineFrame.query(`[data-i="${i}"]`);
        // 越界占位变为有效帧时结构不完整，需重建
        if (exist && inRange && !exist.query("canvas")) {
            exist.remove();
            exist = null;
        }
        if (!exist) {
            // 先同步建好格子（含标题与点击），帧解码完成后再填充画面
            const cellEl = view("y")
                .style({
                    width: `calc(100% / ${showHalf * 2 + 1})`,
                    order: i,
                    padding: "4px",
                    alignItems: "center",
                })
                .data({ i: String(i) });
            if (inRange) {
                const srcId = trans2src(id) ?? defaultSrcId;
                const canvasEl = ele("canvas")
                    .attr({
                        width: tW,
                        height: tH,
                    })
                    .style({ width: "fit-content", overflow: "hidden" });
                cellEl
                    .add([
                        canvasEl,
                        view("x")
                            .style({ gap: "1em", width: "100%" })
                            .add([
                                timeEl().sv(transformCs.getTime(id)),
                                spacer(),
                                // @ts-ignore
                                String(srcId) !== String(id)
                                    ? monoTxt(String(srcId))
                                    : null,
                                monoTxt(String(id)),
                            ]),
                    ])
                    .on("click", () => {
                        jump2idUi(srcId);
                    });
                pending.push({ i, p: load(id) });
            }
            timeLineFrame.add(cellEl);
        } else if (inRange && exist.el.getAttribute("data-loaded") !== "1") {
            // 上一次加载被抛弃，重新填充
            pending.push({ i, p: load(id) });
        }
    }

    // 高亮当前帧，不等解码立即反馈
    for (const c of timeLineFrame.queryAll(":scope > *")) {
        const i = Number(c.el.getAttribute("data-i"));
        if (i === centerId) {
            c.class(timeLineFrameHl);
        } else {
            c.el.classList.remove(timeLineFrameHl);
        }
    }

    // 提前量：窗口外、预取半径内的帧与窗口请求同批发出（共享一次 flush、
    // 一条序列顺序解码），只解码入缓存、不建格子不显示；跳转进窗口时命中。
    // 脏帧走 load 的等待路径——绝不把旧内容/占位解码进缓存
    const prefetch: Promise<OffscreenCanvas | null>[] = [];
    for (let i = centerId - prefetchHalf; i <= centerId + prefetchHalf; i++) {
        if (centerId - showHalf <= i && i <= centerId + showHalf) continue;
        if (i < 0 || i >= transformCs.length) continue;
        prefetch.push(load(i as TransId));
    }
    // 预取不阻塞显示，失败静默（下一轮刷新自然重试）
    Promise.all(prefetch).catch((e) => console.log(e));

    // 各格独立并行填充：单格失败或较慢不影响其他格显示
    await Promise.all(
        pending.map(async ({ i, p }) => {
            const canvas = await p;
            if (!canvas) {
                console.log("no frame", i);
                return;
            }
            const cell = timeLineFrame.query(`[data-i="${i}"]`);
            const canvasEl = cell?.query("canvas");
            if (!cell || !canvasEl) return;
            canvasEl.el
                .getContext("2d")!
                .drawImage(
                    canvas,
                    ...zeroPoint,
                    outputV.width,
                    outputV.height,
                    ...zeroPoint,
                    tW,
                    tH,
                );
            cell.data({ loaded: "1" });
        }),
    );
}

function editClip(i: number) {
    type center = { x: number; y: number; ratio: number };

    const data = history.getTmpData();

    const clip = data.clipList.at(i);
    if (!clip) return;

    const rect = clip.rect;

    function rect2center(rect: clip["rect"]) {
        return {
            x: rect.x + rect.w / 2,
            y: rect.y + rect.h / 2,
            ratio: rect.h / v.height,
        };
    }

    function center2rect(center: center) {
        // 镜头框保持输出画面比例，普通录屏选区比例与整屏不同时不会被拉伸
        const aspect = outputAspect || v.width / v.height;
        let h = Math.min(v.height * center.ratio, v.height);
        let w = h * aspect;
        if (w > v.width) {
            w = v.width;
            h = w / aspect;
        }
        let x = center.x - w / 2;
        let y = center.y - h / 2;
        x = MathClamp(0, x, v.width - w);
        y = MathClamp(0, y, v.height - h);
        return { x, y, w, h };
    }

    let clipJumpGen = 0;
    async function jump2id(id: SrcId) {
        const gen = ++clipJumpGen;
        const src = await clipFrameGet.getFrame(id);
        // 已有更新的跳转，抛弃过期画面
        if (!src || gen !== clipJumpGen) return;
        clipCanvas.width = v.width;
        clipCanvas.height = v.height;
        clipCanvas.getContext("2d")?.drawImage(src, 0, 0);
        clipControl.sv(rect);
    }

    async function save() {
        canvasView.sv("play");
        history.setData(data, t("更新镜头位置"));
        history.apply();
        uiDataSave();
    }

    function reRener() {
        renderUiData(data); // todo 部分更新
    }

    const centerPoint = rect2center(rect);

    const clipMoveLast = button(t("移到上一帧")).on("click", () => {
        // todo 跳过其他clip
        const i = Math.max(0, clip.i - 1) as SrcId;
        clip.i = i;
        jump2id(i);
        reRener();
    });
    const clipMoveNext = button(t("移到下一帧")).on("click", () => {
        // todo 跳过其他clip
        const i = Math.min(listLength() - 1, clip.i + 1) as SrcId;
        clip.i = i;
        jump2id(i);
        reRener();
    });
    const clipTransition = label(
        [
            input("number")
                .attr({ min: "0", step: "100" })
                .style({
                    // @ts-ignore
                    "field-sizing": "content",
                })
                .bindSet((v: number, el) => {
                    el.value = timestamp2ms(v).toFixed(0);
                })
                .bindGet((el) => {
                    return ms2timestamp(Number(el.value));
                })
                .sv(clip.transition)
                .on("input", (_, el) => {
                    clip.transition = el.gv;
                    reRener();
                }),
            t("过渡"),
        ],
        1,
    );
    const clipRemove = button(t("删除")).on("click", () => {
        data.clipList.splice(i, 1);
        reRener();
        save();
    });
    const clipSave = button(t("保存")).on("click", () => {
        save();
    });
    const clipGiveUp = button(t("放弃")).on("click", () => {
        canvasView.sv("play");
        history.giveup();
        const nowUi = history.getData();
        renderUiData(nowUi);
    });

    const clipCanvasEl = ele("canvas").style({
        maxWidth: "100%",
        maxHeight: "100%",
    });
    const clipCanvas = clipCanvasEl.el;
    const clipControl = view()
        .style({
            position: "absolute",
            boxShadow: "0px 0px 0 1px #fff, 0px 0px 0 2px #000",
        })
        .bindSet((rect: clip["rect"], el) => {
            const w = v.width;
            const h = v.height;
            pack(el).style({
                left: `${(rect.x / w) * 100}%`,
                top: `${(rect.y / h) * 100}%`,
                width: `${(rect.w / w) * 100}%`,
                height: `${(rect.h / h) * 100}%`,
            });
        })
        .on("wheel", (e) => {
            e.preventDefault();
            centerPoint.ratio *= Math.sqrt(1 - e.deltaY / 1000);
            const r = center2rect(centerPoint);
            clipControl.sv(r);
            rect.x = r.x;
            rect.y = r.y;
            rect.w = r.w;
            rect.h = r.h;
        });

    trackPoint(clipControl, {
        start: () => {
            return { x: 0, y: 0, data: { x: centerPoint.x, y: centerPoint.y } };
        },
        ing: (p, _, { startData: sd }) => {
            const r = clipCanvas.width / clipCanvas.offsetWidth;
            const x = p.x * r;
            const y = p.y * r;
            centerPoint.x = sd.x + x;
            centerPoint.y = sd.y + y;
            const rect = center2rect(centerPoint);
            clipControl.sv(rect);
            return rect;
        },
        end: (_, { ingData }) => {
            if (ingData) {
                rect.x = ingData.x;
                rect.y = ingData.y;
                rect.w = ingData.w;
                rect.h = ingData.h;
                const cp = rect2center(rect);
                centerPoint.x = cp.x;
                centerPoint.y = cp.y;
            }
        },
    });

    clipEditor.clear().add([
        view()
            .style({
                position: "relative",
                overflow: "hidden",
                maxWidth: "100%",
                maxHeight: "100%",
            })
            .add([clipCanvas, clipControl]),
        view("x").add([
            clipMoveLast,
            clipMoveNext,
            clipRemove,
            clipTransition,
            clipSave,
            clipGiveUp,
        ]),
    ]);

    canvasView.sv("clip");

    jump2id(clip.i);
}

async function uiDataSave() {
    // 启动编辑（结构立即发布、后台增量重编码），不等待完成——
    // 预览立即刷新：干净帧直接显示，脏帧自动等待各自处理完成
    const p = transform();
    runAfterTrans();
    await p;
}

async function save() {
    if (exportEls.type.gv === "png") await saveImages();
    else if (exportEls.type.gv === "gif")
        await saveGif({
            dither: exportConfigEls.gif.gv.dither ? "floyd-steinberg" : "none",
        });
    else if (exportEls.type.gv === "webp") await saveWebp();
    else if (exportEls.type.gv === "apng") await saveApng();
    else if (exportEls.type.gv === "avif") await saveAvif();
    else if (exportEls.type.gv === "webm")
        await saveWebm({ codec: exportConfigEls.webm.gv.codec });
    else if (exportEls.type.gv === "mp4")
        await saveMp4({ codec: exportConfigEls.mp4.gv.codec });
    else
        await saveGif({
            dither: exportConfigEls.gif.gv.dither ? "floyd-steinberg" : "none",
        });
    if (store.get("录屏.超级录屏.导出后关闭")) {
        renderSend("windowClose", []);
    }
}

function getSavePath(type: baseType) {
    return renderSendSync("save_file_path", [
        type,
        type === "mp4" || type === "webm",
    ]);
}

const audioExportBitrate = 128000;

/** 按容器支持与浏览器可编码能力选择音轨编码，不能带音频时返回 null */
async function createAudioSource(format: OutputFormat) {
    if (!transAudio) return null;
    const supported = format.getSupportedCodecs();
    const candidates: AudioCodec[] =
        format instanceof Mp4OutputFormat
            ? ["aac", "opus", "mp3"]
            : ["opus", "vorbis"];
    const list = candidates.filter((c) => supported.includes(c));
    const codec = await getFirstEncodableAudioCodec(list, {
        sampleRate: transAudio.sampleRate,
        numberOfChannels: transAudio.numberOfChannels,
        bitrate: audioExportBitrate,
    });
    if (!codec) {
        console.warn("超级录屏：没有可编码的音频编码", list);
        return null;
    }
    return new AudioBufferSource({
        codec,
        bitrate: audioExportBitrate,
    });
}

/** 本次导出本应包含音频却没有时提示 */
function tipNoAudio() {
    console.warn("超级录屏：本次导出未包含音频");
    const el = txt(t("导出未包含音频")).style({
        color: cssColor.f,
        padding: "0 4px",
    });
    transformLogEl.add(el);
    setTimeout(() => el.remove(), 8000);
}

async function saveImages() {
    // todo 大小警告
    const exportPath = getSavePath("png");
    if (!exportPath) return;

    try {
        fs.mkdirSync(exportPath, { recursive: true });
    } catch (error) {}

    await waitProcessing(); // todo 不可取消

    let i = 0;
    const decoder = new VideoDecoder({
        output: (frame: VideoFrame) => {
            const t = frameTrans2Canvas(frame);
            t.convertToBlob({ type: "image/png" }).then(async (blob) => {
                const buffer = Buffer.from(await blob.arrayBuffer());
                fs.writeFile(
                    `${exportPath}/${frame.timestamp}.png`,
                    buffer,
                    (_err) => {},
                );
            });
            i++;
            imgProgress.sv(i / transformCs.length);
        },
        error: (e) => console.error("Decode error:", e),
    });

    const imgProgress = progressEl().addInto(transformLogEl);

    decoder.configure(decoderVideoConfig);
    for (const [_, chunk] of transformCs.entries()) {
        if (chunk.type === "key") await decoder.flush();
        decoder.decode(chunk);
    }

    await decoder.flush();

    imgProgress.remove();

    renderSend("ok_save", [exportPath]);

    decoder.close();

    console.log("decoded");
}

/** 按编码尺寸和帧间隔挑选导出帧 */
function getFrameDelays() {
    const delayMap = new Map<number, number>();
    const heightDt = ms2timestamp(1000 / srcRate);
    const lowDt = ms2timestamp(1000 / 15); // todo 设置
    let lastT = 0;
    const zeroByte = (transformCs.at(0 as TransId) as EncodedVideoChunk)
        .byteLength;
    for (const [i, chunk] of transformCs.entries()) {
        if (i === 0) {
            delayMap.set(chunk.timestamp, 0);
        } else {
            const delay = chunk.timestamp - lastT;
            if (chunk.byteLength < 0.3 * zeroByte) {
                if (delay < lowDt) continue;
                delayMap.set(chunk.timestamp, timestamp2ms(delay));
                lastT = chunk.timestamp;
            } else if (delay >= heightDt * 0.8) {
                // 容错，快0.8都是可接受的
                delayMap.set(chunk.timestamp, timestamp2ms(delay));
                lastT = chunk.timestamp;
            }
        }
    }
    return delayMap;
}

/** 串行处理导出的每一帧，避免同时持有过多整帧 RGBA */
async function forEachExportFrame(
    handler: (
        canvas: OffscreenCanvas,
        timestamp: number,
    ) => Promise<void> | void,
    onProgress?: () => void,
) {
    const delayMap = getFrameDelays();
    let chain: Promise<void> = Promise.resolve();
    let pending = 0;
    const decoder = new VideoDecoder({
        output: (frame) => {
            if (!delayMap.has(frame.timestamp)) {
                frame.close();
                return;
            }
            const canvas = frameTrans2Canvas(frame);
            chain = chain
                .then(() => handler(canvas, frame.timestamp))
                .catch((e) => console.error("Animated export error:", e));
            pending++;
        },
        error: (e) => console.error("Decode error:", e),
    });
    decoder.configure(decoderVideoConfig);
    for (const chunk of transformCs.list) {
        if (chunk.type === "key") await decoder.flush();
        decoder.decode(chunk);
        if (pending >= 4) {
            await chain;
            pending = 0;
        }
    }
    await decoder.flush();
    await chain;
    decoder.close();
}

type MaskRect = {
    x: number;
    y: number;
    w: number;
    h: number;
    mask: Uint8Array;
};

/** 与上一帧对比，返回变化区域和逐像素遮罩 */
function diffMask(
    prev: Uint8ClampedArray,
    cur: Uint8ClampedArray,
    pad: number,
): MaskRect | null {
    const width = outputV.width;
    const height = outputV.height;
    const a = new Uint32Array(prev.buffer, prev.byteOffset, width * height);
    const b = new Uint32Array(cur.buffer, cur.byteOffset, width * height);
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
            if (a[row + x] !== b[row + x]) {
                if (x < x0) x0 = x;
                if (x > x1) x1 = x;
                if (y < y0) y0 = y;
                y1 = y;
            }
        }
    }
    if (x1 < 0) return null;
    const x = Math.max(0, x0 - pad);
    const y = Math.max(0, y0 - pad);
    const w = Math.min(width - x, x1 - x0 + 1 + pad * 2);
    const h = Math.min(height - y, y1 - y0 + 1 + pad * 2);
    const mask = new Uint8Array(w * h);
    for (let yy = 0; yy < h; yy++) {
        for (let xx = 0; xx < w; xx++) {
            const i = (y + yy) * width + x + xx;
            mask[yy * w + xx] = a[i] !== b[i] ? 255 : 0;
        }
    }
    if (pad > 0) {
        const tmp = new Uint8Array(w * h);
        for (let yy = 0; yy < h; yy++) {
            for (let xx = 0; xx < w; xx++) {
                let m = 0;
                for (let k = -pad; k <= pad && !m; k++) {
                    const nx = xx + k;
                    if (nx >= 0 && nx < w && mask[yy * w + nx]) m = 255;
                }
                tmp[yy * w + xx] = m;
            }
        }
        for (let yy = 0; yy < h; yy++) {
            for (let xx = 0; xx < w; xx++) {
                let m = 0;
                for (let k = -pad; k <= pad && !m; k++) {
                    const ny = yy + k;
                    if (ny >= 0 && ny < h && tmp[ny * w + xx]) m = 255;
                }
                mask[yy * w + xx] = m;
            }
        }
    }
    return { x, y, w, h, mask };
}

/** WebP 帧偏移必须是偶数，左/上补齐并同步遮罩 */
function alignEven(bb: MaskRect): MaskRect {
    const x = bb.x & ~1;
    const y = bb.y & ~1;
    const dx = bb.x - x;
    const dy = bb.y - y;
    let w = Math.min(outputV.width - x, bb.w + dx);
    let h = Math.min(outputV.height - y, bb.h + dy);
    if (w & 1) w = Math.min(outputV.width - x, w + 1);
    if (h & 1) h = Math.min(outputV.height - y, h + 1);
    const mask = new Uint8Array(w * h);
    for (let yy = 0; yy < bb.h; yy++) {
        for (let xx = 0; xx < bb.w; xx++) {
            if (bb.mask[yy * bb.w + xx]) mask[(yy + dy) * w + xx + dx] = 255;
        }
    }
    return { x, y, w, h, mask };
}

/** 按遮罩裁出 RGBA，未变化像素 alpha = 0（混合模式用） */
function cropWithMask(
    data: Uint8ClampedArray,
    bb: MaskRect,
    zeroTransparent: boolean,
) {
    const width = outputV.width;
    const out = new Uint8ClampedArray(bb.w * bb.h * 4);
    for (let y = 0; y < bb.h; y++) {
        for (let x = 0; x < bb.w; x++) {
            const s = ((bb.y + y) * width + bb.x + x) * 4;
            const d = (y * bb.w + x) * 4;
            const on = bb.mask[y * bb.w + x] !== 0;
            out[d] = on || !zeroTransparent ? data[s] : 0;
            out[d + 1] = on || !zeroTransparent ? data[s + 1] : 0;
            out[d + 2] = on || !zeroTransparent ? data[s + 2] : 0;
            out[d + 3] = on ? 255 : 0;
        }
    }
    return out;
}

/** 每帧时长(ms)按相邻导出帧时间戳计算 */
function pushTimedFrame<T extends { delayMs: number }>(
    frames: (T & { timestamp: number })[],
    frame: T,
    timestamp: number,
    frameIntervalMs: number,
) {
    const last = frames.at(-1);
    if (last)
        last.delayMs = Math.max(
            1,
            Math.round((timestamp - last.timestamp) / 1000),
        );
    frames.push({ ...frame, timestamp, delayMs: frameIntervalMs });
}

function finishTimedFrames<T extends { delayMs: number }>(
    frames: (T & { timestamp: number })[],
    lastTimestamp: number,
    frameIntervalMs: number,
) {
    const last = frames.at(-1);
    if (last)
        last.delayMs = Math.max(
            1,
            Math.round(
                (lastTimestamp + frameIntervalMs * 1000 - last.timestamp) /
                    1000,
            ),
        );
}

async function saveGif(op?: { dither: "floyd-steinberg" | "none" }) {
    const exportPath = getSavePath("gif");
    if (!exportPath) return;

    const gif = GIFEncoder();

    await waitProcessing();

    let i = 0;

    const delayMap = getFrameDelays();

    console.log(delayMap);

    let palette: [number, number, number][];
    const decoder = new VideoDecoder({
        output: (frame: VideoFrame) => {
            const delay = delayMap.get(frame.timestamp);
            if (delay === undefined) {
                frame.close();
                return;
            }
            const { data, width, height } = frameTrans2Canvas(frame)
                .getContext("2d")!
                .getImageData(0, 0, outputV.width, outputV.height); // todo 导出时缩放
            const _palette = palette || quantize(data, 256);
            const d =
                op?.dither === "floyd-steinberg"
                    ? floydSteinberg(data, width, height, _palette)
                    : data;
            const index = applyPalette(d, _palette);
            gif.writeFrame(index, width, height, {
                palette: frame.timestamp === 0 ? _palette : undefined,
                delay: delayMap.get(frame.timestamp),
            });
            i++;
            gifProgress.sv(i / transformCs.length);
        },
        error: (e) => console.error("Decode error:", e),
    });

    const gifProgress = progressEl().addInto(transformLogEl);

    // 取10帧生成调色板
    let paletteCanvas: OffscreenCanvas | undefined;
    let top = 0;
    const d = Math.floor(transformCs.length / 10);
    for (const [id] of transformCs.entries()) {
        if (id % d === 0) {
            // 统一内容获取：渲染中的帧等完成（导出被新编辑取代时也安全）
            const i = await fetchFrame(exportFrameGet, id);
            if (i) {
                const nC = new OffscreenCanvas(i.width, top + i.height);
                if (paletteCanvas)
                    nC.getContext("2d")?.drawImage(paletteCanvas, 0, 0);
                nC.getContext("2d")?.drawImage(i, 0, top);
                top += i.height;
                paletteCanvas = nC;
            }
        }
    }
    if (paletteCanvas) {
        const ctx = paletteCanvas.getContext("2d")!;
        palette = quantize(
            ctx.getImageData(0, 0, paletteCanvas.width, paletteCanvas.height)
                .data,
            256,
        );
    }

    decoder.configure(decoderVideoConfig);
    for (const [_, chunk] of transformCs.entries()) {
        if (chunk.type === "key") await decoder.flush();
        decoder.decode(chunk);
    }

    await decoder.flush();
    decoder.close();
    gif.finish();
    const bytes = gif.bytes();
    fs.writeFileSync(exportPath, Buffer.from(bytes));

    gifProgress.remove();

    renderSend("ok_save", [exportPath]);
}

async function saveApng() {
    const exportPath = getSavePath("apng");
    if (!exportPath) return;

    await waitProcessing();
    if (!transformCs.length) return;

    const deflate = await Deflate.init();
    const frames: (ApngFrame & { timestamp: number })[] = [];
    const frameIntervalMs = 1000 / srcRate;
    let prev: Uint8ClampedArray | null = null;
    let lastTimestamp = 0;
    let processed = 0;
    const progress = progressEl().addInto(transformLogEl);

    await forEachExportFrame(
        (canvas, timestamp) => {
            lastTimestamp = timestamp;
            const data = canvas
                .getContext("2d")!
                .getImageData(0, 0, outputV.width, outputV.height).data;
            const diff = prev ? diffMask(prev, data, 0) : null;
            if (prev && !diff) return;
            const rect: MaskRect = diff ?? {
                x: 0,
                y: 0,
                w: outputV.width,
                h: outputV.height,
                mask: new Uint8Array(outputV.width * outputV.height).fill(255),
            };
            const idat = encodePngIdat(
                deflate,
                cropWithMask(data, rect, true),
                rect.w,
                rect.h,
            );
            pushTimedFrame(
                frames,
                {
                    idat,
                    w: rect.w,
                    h: rect.h,
                    x: rect.x,
                    y: rect.y,
                    delayMs: frameIntervalMs,
                    blend: frames.length ? 1 : 0,
                },
                timestamp,
                frameIntervalMs,
            );
            prev = data;
        },
        () => progress.sv(++processed / transformCs.length),
    );

    finishTimedFrames(frames, lastTimestamp, frameIntervalMs);
    const bytes = muxApng({
        width: outputV.width,
        height: outputV.height,
        frames,
    });
    fs.writeFileSync(exportPath, Buffer.from(bytes));
    progress.remove();
    renderSend("ok_save", [exportPath]);
}

async function saveWebp() {
    const exportPath = getSavePath("webp");
    if (!exportPath) return;

    await waitProcessing();
    if (!transformCs.length) return;

    const frames: (WebpFrame & { timestamp: number })[] = [];
    const frameIntervalMs = 1000 / srcRate;
    let refCanvas: OffscreenCanvas | undefined;
    let refCtx: OffscreenCanvasRenderingContext2D | undefined;
    let refData: Uint8ClampedArray | null = null;
    let lastTimestamp = 0;
    let processed = 0;
    const progress = progressEl().addInto(transformLogEl);

    await forEachExportFrame(
        async (canvas, timestamp) => {
            lastTimestamp = timestamp;
            const data = canvas
                .getContext("2d")!
                .getImageData(0, 0, outputV.width, outputV.height).data;
            let rect = refData ? diffMask(refData, data, 2) : null;
            if (refData && !rect) return;
            if (!rect)
                rect = {
                    x: 0,
                    y: 0,
                    w: outputV.width,
                    h: outputV.height,
                    mask: new Uint8Array(outputV.width * outputV.height).fill(
                        255,
                    ),
                };
            rect = alignEven(rect);
            const cropped = cropWithMask(data, rect, false);
            const small = new OffscreenCanvas(rect.w, rect.h);
            small
                .getContext("2d")!
                .putImageData(new ImageData(cropped, rect.w, rect.h), 0, 0);
            const blob = await small.convertToBlob({
                type: "image/webp",
                quality: 1,
            });
            pushTimedFrame(
                frames,
                {
                    webp: new Uint8Array(await blob.arrayBuffer()),
                    w: rect.w,
                    h: rect.h,
                    x: rect.x,
                    y: rect.y,
                    delayMs: frameIntervalMs,
                    blend: frames.length ? 1 : 0,
                },
                timestamp,
                frameIntervalMs,
            );

            // 参考帧必须用解码后的结果，否则有损编码的差异会在下一帧形成接缝
            const bmp = await createImageBitmap(blob);
            if (!refCanvas) {
                refCanvas = new OffscreenCanvas(outputV.width, outputV.height);
                refCtx = refCanvas.getContext("2d", {
                    willReadFrequently: true,
                })!;
            }
            refCtx!.drawImage(bmp, rect.x, rect.y);
            bmp.close();
            refData = refCtx!.getImageData(
                0,
                0,
                outputV.width,
                outputV.height,
            ).data;
        },
        () => progress.sv(++processed / transformCs.length),
    );

    finishTimedFrames(frames, lastTimestamp, frameIntervalMs);
    const bytes = muxWebp({
        width: outputV.width,
        height: outputV.height,
        frames,
    });
    fs.writeFileSync(exportPath, Buffer.from(bytes));
    progress.remove();
    renderSend("ok_save", [exportPath]);
}

/** AVIF 直接封装已编码的 AV1 帧，不重新解码 */
async function saveAvif() {
    const exportPath = getSavePath("avif");
    if (!exportPath) return;
    if (!codecMap.has("av1")) return;

    await waitProcessing({ codec: "av1" });

    const chunks = transformCs.list;
    if (!chunks.length) return;

    const timescale = Math.max(1, Math.round(srcRate));
    const frameDuration = 1e6 / timescale;
    const samples: AvifSample[] = [];
    for (const [i, chunk] of chunks.entries()) {
        const next = chunks[i + 1];
        // 帧间隔换算到 timescale；末帧没有下一帧，沿用编码时长或固定帧长
        const delta = next
            ? next.timestamp - chunk.timestamp
            : (chunk.duration ?? frameDuration);
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        samples.push({
            data,
            duration: Math.max(1, Math.round((delta * timescale) / 1e6)),
            key: chunk.type === "key",
        });
    }

    try {
        const bytes = muxAvif({
            width: outputV.width,
            height: outputV.height,
            timescale,
            samples,
            fallbackCodec: codecMap.get("av1")?.codec,
        });
        fs.writeFileSync(exportPath, Buffer.from(bytes));
        renderSend("ok_save", [exportPath]);
    } catch (e) {
        console.error("AVIF 导出失败", e);
    }
}

async function saveWebm(op: { codec: "vp8" | "vp9" | "av1" }) {
    const exportPath = getSavePath("webm");
    if (!exportPath) return;

    await waitProcessing({ codec: op.codec });

    const output = new Output({
        format: new WebMOutputFormat({
            appendOnly: false,
        }),
        target: new BufferTarget(),
    });

    const videoSource = new EncodedVideoPacketSource(op.codec);
    output.addVideoTrack(videoSource, {
        frameRate: srcRate,
    });

    const audioSource = await createAudioSource(output.format);
    if (audioSource) output.addAudioTrack(audioSource);

    await output.start();

    for (const [_, chunk] of transformCs.entries()) {
        await videoSource.add(EncodedPacket.fromEncodedChunk(chunk), {
            decoderConfig: {
                ...decoderVideoConfig,
                codedWidth: outputV.width,
                codedHeight: outputV.height,
            },
        });
    }
    if (audioSource && transAudio) {
        await audioSource.add(transAudio);
    } else if (srcAudio) {
        tipNoAudio();
    }
    await output.finalize();
    const { buffer } = output.target;
    if (buffer) {
        fs.writeFileSync(exportPath, Buffer.from(buffer)); // todo stream
        console.log("saved webm");
        renderSend("ok_save", [exportPath, true]);
    } else {
        // todo
    }
}

/** 把 transformCs 封装为 MP4；返回 null 表示没有数据 */
async function encodeMp4(op: { codec: "avc" | "vp9" | "av1"; audio: boolean }) {
    const output = new Output({
        format: new Mp4OutputFormat(),
        target: new BufferTarget(),
    });

    const videoSource = new EncodedVideoPacketSource(op.codec);
    output.addVideoTrack(videoSource, {
        frameRate: srcRate,
    });

    const audioSource = op.audio
        ? await createAudioSource(output.format)
        : null;
    if (audioSource) output.addAudioTrack(audioSource);

    await output.start();

    const codecString =
        codecMap.get(op.codec)?.codec ?? decoderVideoConfig.codec;
    const avcDescription =
        op.codec === "avc" && transformEncoderMeta?.codec === codecString
            ? transformEncoderMeta.description
            : null;
    if (op.codec === "avc" && !avcDescription)
        throw new Error("缺少 H.264 编码配置，无法封装 MP4");
    const description = avcDescription ? { description: avcDescription } : {};
    for (const [_, chunk] of transformCs.entries()) {
        await videoSource.add(EncodedPacket.fromEncodedChunk(chunk), {
            decoderConfig: {
                ...decoderVideoConfig,
                codec: codecString,
                codedWidth: outputV.width,
                codedHeight: outputV.height,
                ...description,
            },
        });
    }
    if (audioSource && transAudio) {
        await audioSource.add(transAudio);
    } else if (op.audio && srcAudio) {
        tipNoAudio();
    }
    await output.finalize();
    const { buffer } = output.target;
    return buffer ? new Uint8Array(buffer) : null;
}

async function saveMp4(op: { codec: "avc" | "vp9" | "av1" }) {
    const exportPath = getSavePath("mp4");
    if (!exportPath) return;

    if (!(await waitProcessing({ codec: op.codec }))) return;
    let bytes: Uint8Array | null;
    try {
        bytes = await encodeMp4({ codec: op.codec, audio: true });
    } catch (e) {
        console.error("MP4 导出失败", e);
        return;
    }
    if (!bytes) return;
    fs.writeFileSync(exportPath, Buffer.from(bytes)); // todo stream
    console.log("saved mp4");
    renderSend("ok_save", [exportPath, true]);
}

function iconEl(src: IconType) {
    return image(getImgUrl(`${src}.svg`), "icon").class("icon");
}

function iconBEl(src: IconType, title: string) {
    return button().add(iconEl(src)).attr({ title });
}

function monoTxt(text?: string) {
    return txt(text).class(Class.mono);
}

function timeEl() {
    return monoTxt().bindSet((t: number, el) => {
        el.innerText = formatTime(t);
    });
}

renderOn("superRecorderInit", ([sourceId, fixed]) => {
    if (fixed) setTitle(t("普通录屏"));
    initPromise.resolve({ sourceId, fixed });
});

renderOn("recordState", () => {
    stopRecord();
});

const history = new xhistory<uiData>([], {
    clipList: [],
    eventList: [],
    speed: [],
    remove: [],
});

const codecMap = new Map<
    string,
    { codec: string; isDeAcc: boolean; isEnAcc: boolean }
>();

await (async () => {
    const codecM = new Map([
        ["av1", "av01.1.04M.08"],
        ["vp9", "vp09.00.10.08"],
        ["avc", "avc1.42001F"],
        ["vp8", "vp8"],
    ]);
    // todo 找到能用的具体编码
    async function deSupported(mc: string): Promise<0 | 2 | 1> {
        const soft = (
            await VideoDecoder.isConfigSupported({
                codec: mc,
                hardwareAcceleration: "no-preference",
            })
        ).supported;
        if (!soft) return 0;
        const acc = (
            await VideoDecoder.isConfigSupported({
                codec: mc,
                hardwareAcceleration: "prefer-hardware",
            })
        ).supported;
        return acc ? 2 : 1;
    }
    async function enSupported(mc: string): Promise<0 | 2 | 1> {
        const soft = (
            await VideoEncoder.isConfigSupported({
                codec: mc,
                hardwareAcceleration: "no-preference",
                width: screen.width,
                height: screen.height,
            })
        ).supported;
        if (!soft) return 0;
        const acc = (
            await VideoEncoder.isConfigSupported({
                codec: mc,
                hardwareAcceleration: "prefer-hardware",
                width: screen.width,
                height: screen.height,
            })
        ).supported;
        return acc ? 2 : 1;
    }
    for (const [k, c] of codecM.entries()) {
        const de = await deSupported(c);
        const en = await enSupported(c);
        if (de >= 1 || en >= 1)
            codecMap.set(k, { codec: c, isDeAcc: de === 2, isEnAcc: en === 2 });
    }
})();

const [codec, isDeAcc, isEnAcc] = (() => {
    // todo use codecMap key instead
    const l = Array.from(codecMap.values());
    if (store.get("录屏.超级录屏.编码选择") === "性能优先") {
        l.toSorted(
            (a, b) =>
                Number(b.isDeAcc) +
                Number(b.isEnAcc) -
                Number(a.isDeAcc) -
                Number(a.isEnAcc),
        );
        return [l[0].codec, l[0].isDeAcc, l[0].isEnAcc];
    }
    for (const c of codecMap.values()) {
        if (c.isDeAcc || c.isEnAcc) return [c.codec, c.isDeAcc, c.isEnAcc];
    }
    return ["vp8", false, false];
})();
const decoderVideoConfig = {
    codec: codec,
    hardwareAcceleration: isDeAcc ? "prefer-hardware" : "no-preference",
} as const;
const encoderVideoConfig = {
    codec: codec,
    hardwareAcceleration: isEnAcc ? "prefer-hardware" : "no-preference",
} as const;
const baseCodec =
    Array.from(codecMap).find(([c, v]) => v.codec === codec)?.[0] || "vp8";
console.log("codec", codecMap, decoderVideoConfig, encoderVideoConfig);

const transformCs = new videoChunk<TransId>([]);
const srcCs = new videoChunk<SrcId>([]);

/** 各 UI 层独立的帧获取序列：暂停主画面 / 帧轴 / 预览轴 / 导出 / 镜头编辑 / 播放，互不干扰 */
const mainFrameGet = transformCs.getGetter();
const previewFrameGet = transformCs.getGetter();
const thumbFrameGet = transformCs.getGetter();
const exportFrameGet = transformCs.getGetter();
const clipFrameGet = srcCs.getGetter();
const playFrameGet = transformCs.getGetter();

const trans2srcM = new Map<number, number>();
const src2transM = new Map<number, number>();
const trans2src = (id: TransId) => {
    const nid = MathClamp(0, id, transformCs.length - 1);
    return trans2srcM.get(nid) as SrcId;
};
const src2trans = (id: SrcId) => {
    const nid = MathClamp(0, id, srcCs.length - 1);
    return src2transM.get(nid) as TransId;
};

const transformTask = new Set<(value: true | null) => void>();
let lastTransformAbort: AbortController | undefined;

/** 迟到帧过滤基线：暂停/结束时由 sink 关闭作废，
 * 播放意图回退时由 playId 重置，保证输出按时间单调绘制不回跳 */
let playLastDrawTs = 0;
/** 播放输出直通绘制：不拷贝入缓存（保持单次 drawImage 路径），
 * 丢弃迟到的旧帧——解码供给跟不上时掉帧，但时间与音频继续、维持播放 */
const drawPlayFrame = (frame: VideoFrame) => {
    if (frame.timestamp < playLastDrawTs) return;
    playLastDrawTs = frame.timestamp;
    canvas
        .getContext("2d")
        ?.drawImage(
            frame,
            ...zeroPoint,
            frame.codedWidth,
            frame.codedHeight,
            ...zeroPoint,
            outputV.width,
            outputV.height,
        );
};

const stopPEl = view("y")
    .style({
        width: "100vw",
        height: "100vh",
        backgroundColor: cssColor.bg,
        position: "fixed",
        top: 0,
        left: 0,
        zIndex: 9,
        justifyContent: "center",
        alignItems: "center",
    })
    .class(Class.gap)
    .addInto();
view()
    .style({ width: "80px", height: "80px" })
    .add(iconEl("stop_record").style({ filter: "none" }))
    .addInto(stopPEl)
    .on("click", () => {
        stopRecord();
    });

// 录制面板：音频输入控制与音量电平
const audioLevelInEl = view().style({
    width: "0%",
    height: "100%",
    backgroundColor: cssColor.main,
});
const audioLevelEl = view()
    .style({ width: "120px", height: "8px", overflow: "hidden" })
    .class(Class.deco)
    .add(audioLevelInEl);
let lastLevelT = 0;
audioCapture.onLevel((level) => {
    const now = performance.now();
    if (now - lastLevelT < 100) return;
    lastLevelT = now;
    audioLevelInEl.style({ width: `${Math.min(1, level * 4) * 100}%` });
});

function saveAudioNames() {
    store.set("录屏.音频.设备列表", audioCapture.activeIds());
}

const audioListEl = view("y")
    .style({
        display: "none",
        maxHeight: "30vh",
        overflowY: "auto",
        minWidth: "200px",
        maxWidth: "60vw",
        padding: cssVar("o-padding"),
    })
    .class(Class.deco);

async function renderAudioList() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter((i) => i.kind === "audioinput");
    const canSys = store.get("录屏.音频.启用系统内录");
    const sysKey = audioCapture.sysKey;
    const sysEl = label([check(""), t("系统音频")])
        .attr({
            title: canSys ? "系统内录" : "开启才可以在界面进一步选择是否内录",
        })
        .sv(audioCapture.isActive(sysKey))
        .on("input", async (_, el) => {
            if (!canSys) {
                el.sv(false);
                return;
            }
            const ok = await audioCapture.setSystem(el.gv);
            el.sv(ok && audioCapture.isActive(sysKey));
            if (ok) saveAudioNames();
        });
    const micEls = mics.map((i) =>
        label([check(""), i.label || i.deviceId])
            .style({
                maxWidth: "100%",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
            })
            .sv(audioCapture.isActive(audioCapture.micKey(i.deviceId)))
            .on("input", async (_, el) => {
                const key = audioCapture.micKey(i.deviceId);
                const ok = await audioCapture.setMic(i.deviceId, el.gv);
                el.sv(ok && audioCapture.isActive(key));
                if (ok) saveAudioNames();
            }),
    );
    audioListEl
        .clear()
        .add([
            ...micEls,
            sysEl,
            mics.length === 0 && !canSys ? txt(t("无音频输入设备")) : null,
        ]);
}

let audioListShow = false;
const audioBtn = iconBEl("mic", "选择输入音频").on("click", () => {
    audioListShow = !audioListShow;
    audioListEl.style({ display: audioListShow ? "flex" : "none" });
    if (audioListShow) renderAudioList();
});

stopPEl.add(
    view("y")
        .class(Class.gap)
        .style({ alignItems: "center" })
        .add([
            view("x")
                .class(Class.gap)
                .style({ alignItems: "center" })
                .add([audioBtn, audioLevelEl]),
            audioListEl,
        ]),
);

const canvasEl = ele("canvas").style({
    overflow: "hidden",
    width: "fit-content",
});
const canvas = canvasEl.el;

const clipEditor = view("y").style({
    alignItems: "center",
    overflow: "hidden",
});

const canvasView = view("y")
    .style({ flexGrow: 1, overflow: "hidden", alignItems: "center" })
    .add([canvasEl, clipEditor])
    .addInto()
    .bindSet((type: "play" | "clip") => {
        if (type === "play") {
            canvasEl.style({ display: "block" });
            clipEditor.style({ display: "none" });
        } else {
            canvasEl.style({ display: "none" });
            clipEditor.style({ display: "flex" });
        }
    })
    .sv("play");

const actionsEl = view("x")
    .style({ justifyContent: "center", alignItems: "center" })
    .addInto();
const playEl = check("", [
    iconEl("pause").style({ display: "block" }),
    iconEl("recume").style({ display: "block" }),
]).on("input", async () => {
    if (playEl.gv) {
        // 启动/加入编辑处理但不等待完成——编辑期间脏区外即可播放
        transform();
        // afterTrans 可能正在对齐播放头，等它完成（快速，不等脏帧内容）
        await afterTransTask;
        if (isDirty(willPlayI)) {
            // 起播点在编辑脏区：先不播放，处理到该帧后可再播
            playEl.sv(false);
            return;
        }
        isPlaying = true;
        // 开启输出直通绘制（pause/playEnd 会关闭，防止迟到输出覆盖静止帧）
        playFrameGet.setSink(drawPlayFrame);
        if (playI === transformCs.length - 1) {
            playI = 0 as TransId;
        }
        if (willPlayI !== playI) {
            await playId(willPlayI);
        }

        resetPlayTime();
        audioStart(timestamp2ms(transformCs.at(playI)?.timestamp ?? 0));
        play();
    } else {
        pause();
    }
});

const lastFrame = iconBEl("last", "上一帧").on("click", (e) => {
    const x = e.shiftKey ? 100 : e.ctrlKey ? 10 : 1;
    const id = Math.max(willPlayI - x, 0) as TransId;
    jump2idUi(trans2src(id));
});
const nextFrame = iconBEl("next", "下一帧").on("click", (e) => {
    const x = e.shiftKey ? 100 : e.ctrlKey ? 10 : 1;
    const id = Math.min(willPlayI + x, transformCs.length - 1) as TransId;
    jump2idUi(trans2src(id));
});
const lastKey = iconBEl("last_last", "上一秒").on("click", (e) => {
    const x = e.shiftKey ? 60 : e.ctrlKey ? 10 : 1;
    const id = Math.max(willPlayI - srcRate * x, 0) as TransId;
    jump2idUi(trans2src(id));
});
const nextKey = iconBEl("next_next", "下一秒").on("click", (e) => {
    const x = e.shiftKey ? 60 : e.ctrlKey ? 10 : 1;
    const id = Math.min(
        willPlayI + srcRate * x,
        transformCs.length - 1,
    ) as TransId;
    jump2idUi(trans2src(id));
});

const nowTimeEl = (total?: () => number) => {
    const el = view("x");
    const t = timeEl().sv(0);
    const all = timeEl().sv(0);
    let tt = 0;
    return el.add(total ? [t, "/", all] : t).bindSet((time: number | null) => {
        const nt = time ?? tt;
        tt = nt;
        t.sv(nt);
        if (total) all.sv(total());
    });
};

const playTimeEl = nowTimeEl(() => {
    return transformCs.getDuration() || srcCs.getDuration();
});

actionsEl.add([
    view()
        .class(Class.group)
        .add([lastKey, lastFrame, playEl, nextFrame, nextKey]),
    playTimeEl,
]);

const transformLogEl = view("x").addInto();

const progressEl = () => {
    const el = view("x");
    const p = view()
        .style({
            width: "200px",
            height: "20px",
            overflow: "hidden",
        })
        .class(Class.deco);
    const pi = view().addInto(p).style({
        width: "0%",
        height: "100%",
        backgroundColor: cssColor.main,
        borderRadius: "inherit",
    });
    const t = monoTxt();

    return el.add([p, t]).bindSet((progress: number) => {
        pi.style({ width: `${progress * 100}%` });
        t.sv(`${(progress * 100).toFixed(2)}%`);
    });
};

const transformProgressEl = progressEl();

const transformTimeEl = txt();

const transformCodec = monoTxt()
    .bindSet((x: [string, boolean, boolean], el) => {
        let c = t("未知编码");
        for (const [k, v] of codecMap.entries()) {
            if (v.codec === x[0]) {
                c = k;
                break;
            }
        }
        el.innerText = c;
        el.setAttribute(
            "data-title",
            `${x[0]} ${x[1] ? t("硬解") : t("软解")} ${x[2] ? t("硬编") : t("软编")}`,
        );
        el.onclick = () => {
            navigator.clipboard.writeText(x[0]);
        };
    })
    .sv([codec, isDeAcc, isEnAcc]);

const actionUndo = iconBEl("left", "撤回").on("click", async () => {
    history.undo();
    renderUiData(history.getData());
    // 启动编辑并立即刷新预览（脏帧自动等待处理完成），不阻塞交互
    const p = transform();
    runAfterTrans();
    await p;
});
const actionList = dynamicSelect();
actionList.el.on("change", async () => {
    history.jump(Number(actionList.el.gv));
    renderUiData(history.getData());
    const p = transform();
    runAfterTrans();
    await p;
});
const actionUnundo = iconBEl("right", "重做").on("click", async () => {
    history.unundo();
    renderUiData(history.getData());
    const p = transform();
    runAfterTrans();
    await p;
});

history.on("change", () => {
    console.log("h", history.getData());
    actionList.setList(
        history.list.map((h, i) => ({ value: String(i), name: h })),
    );
    actionList.el.sv(String(history.index));
});

transformLogEl
    .style({ gap: "4px", alignItems: "center", padding: "var(--o-padding)" })
    .add([
        view("x")
            .add([actionUndo, actionList.el, actionUnundo])
            .class(Class.group),
        transformProgressEl,
        transformTimeEl,
        transformCodec,
    ]);

const timeLineMain = view("x")
    .style({ height: "80px" })
    .addInto()
    .on("click", (e) => {
        const p = e.offsetX / timeLineMain.el.offsetWidth;
        const id = transformCs.time2Id(
            p * transformCs.getDuration(),
        ) as TransId;
        jump2idUi(trans2src(id) ?? defaultSrcId);
    });

const timeLineControlP = view()
    .style({
        overflowX: "scroll",
        flexShrink: 0,
        paddingRight: "calc(100% - 300px)",
    })
    .addInto()
    .attr({ title: "[Shift+滚轮] 移动\n[滚轮] 缩放" })
    .on("wheel", (e) => {
        e.preventDefault();
        const dx = e.shiftKey ? e.deltaY : e.deltaX;
        const dy = e.shiftKey ? 0 : e.deltaY;
        timeLineControlP.el.scrollLeft += dx;
        const x = e.clientX - timeLineControl.el.getBoundingClientRect().left;
        const zoom = timeLineControl.gv;
        const dz = Math.sqrt(1 + dy / 1000);
        const nz = zoom * dz;
        const nx = x * dz;
        timeLineControlP.el.scrollLeft += nx - x;
        timeLineControl.sv(nz);
    });
const timeLineControl = view("y")
    .style({ position: "relative" })
    .class(
        addClass(
            {},
            {
                "& > *": {
                    position: "relative",
                    width: "100%",
                    height: "20px",
                },
                "& > * > *": {
                    position: "absolute",
                    minWidth: "4px",
                    height: "100%",
                    borderRadius: "4px",
                    color: "white",
                },
            },
        ),
    )
    .addInto(timeLineControlP)
    .bindSet((zoom: number) => {
        const nz = Math.max(300 / listLength(), zoom);
        timeLineControl
            .style({ width: `${nz * listLength()}px` })
            .data({ zoom: String(nz) });
    })
    .bindGet((el) => {
        return Number(el.getAttribute("data-zoom"));
    });
const timeLineControlPoint = view()
    .style({
        position: "absolute",
        top: 0,
        left: 0,
        width: "2px",
        height: "100%",
        backgroundColor: "red",
        pointerEvents: "none",
    })
    .addInto(timeLineControl)
    .bindSet((i: SrcId, el) => {
        el.style.left = `${(i / listLength()) * 100}%`;
    });

view()
    .addInto(timeLineControl)
    .on("click", (e) => {
        const p = e.offsetX / timeLineControl.el.offsetWidth;
        const id = Math.floor(p * listLength()) as SrcId;
        jump2idUi(id);
    });

const timeLineClip = () => {
    const el = view().addInto(timeLineControl);

    function ipx(n: number) {
        return `${(n / listLength()) * 100}%`;
    }

    function render(data: uiData["clipList"]) {
        el.clear();

        for (const [i, c] of data.entries()) {
            const isRemoved = history
                .getData()
                .remove.find((r) => r.start <= c.i && r.end >= c.i);
            const transId = src2trans(c.i);
            const beforeId = isRemoved
                ? c.i
                : trans2src(
                      transformCs.time2Id(
                          timestamp2ms(
                              (transformCs.at(transId)?.timestamp ?? 0) -
                                  c.transition,
                          ),
                      ) as TransId,
                  );
            view()
                .addInto(el)
                .attr({ title: "点击编辑" })
                .style({
                    left: ipx(beforeId),
                    width: ipx(c.i - beforeId + 1),
                    backgroundColor: "red",
                })
                .on("click", () => {
                    editClip(i);
                });
        }
    }

    function setData(data: uiData["clipList"]) {
        render(data);
    }

    el.el.ondblclick = (e) => {
        if (e.target === e.currentTarget) {
            const data = history.getData();
            const i = Math.floor(
                (e.offsetX / el.el.offsetWidth) * listLength(),
            );
            const newClip: clip = {
                i: i as SrcId,
                rect: fullClipRect(),
                transition: ms2timestamp(400),
            };
            data.clipList.push(newClip);

            history.setData(data);
            renderUiData(data);
            editClip(data.clipList.length - 1);
        }
    };

    return { setData, el };
};

const timeLineTrack = <D>(op: {
    el: (
        el: ElType<HTMLElement>,
        data: { start: SrcId; end: SrcId; value: D },
    ) => void;
    newValue: () => D;
    setValue?: (el: ElType<HTMLElement>, data: D) => Promise<D>;
    on: (data: { start: SrcId; end: SrcId; value: D }[]) => void;
}) => {
    let data: { start: SrcId; end: SrcId; id: string; value: D }[] = [];
    const track = view().addInto(timeLineControl);

    function setData(d: { start: SrcId; end: SrcId; value: D }[]) {
        data = structuredClone(d).map((d) => ({ ...d, id: uuid() }));
        render();
    }
    function ipx(n: number) {
        return `${(n / listLength()) * 100}%`;
    }
    function i2px(i: number) {
        return (i / listLength()) * track.el.offsetWidth;
    }
    function px2i(px: number) {
        return Math.floor((px / track.el.offsetWidth) * listLength()) as SrcId;
    }
    function getX(e: PointerEvent) {
        const x = e.screenX - track.el.getBoundingClientRect().left;
        return x;
    }
    function itemEl(d: (typeof data)[0]) {
        const el = view()
            .data({ id: d.id })
            .attr({ title: op.setValue ? "点击编辑\n右键删除" : "右键删除" });
        setItemEl(d, el);
        op.el(el, d);
        track.add(el);
    }
    function setItemEl(d: (typeof data)[0], el: ElType<HTMLElement>) {
        el.style({
            left: ipx(d.start),
            width: ipx(d.end - d.start + 1),
        });
    }
    function render(changeElId?: string) {
        if (changeElId) {
            const da = data.find((d) => d.id === changeElId);
            if (!da) {
                console.warn("找不到对应元素", changeElId);
                return;
            }
            const el = track.query(
                `[data-id="${changeElId}"]`,
            ) as ElType<HTMLElement>;
            if (el) {
                setItemEl(da, el);
            } else {
                itemEl(da);
            }
            return;
        }
        track.clear();
        for (const d of data) {
            itemEl(d);
        }
    }
    function getMouseType(x: number) {
        let type: "start" | "center" | "end" | "none" = "none";
        let itemId = "";
        for (const d of data) {
            const s = i2px(d.start);
            const e = i2px(d.end);
            if (s - 2 <= x && x <= s + 2) {
                type = "start";
                itemId = d.id;
                break;
            }
            if (e - 2 <= x && x <= e + 2) {
                type = "end";
                itemId = d.id;
                break;
            }
            if (s <= x && x <= e) {
                type = "center";
                itemId = d.id;
                break;
            }
        }
        return {
            type: type,
            itemId: itemId,
        };
    }
    function on(_data: typeof data) {
        data = structuredClone(_data);
        op.on(
            _data.map((i) => {
                const { id, ...x } = i;
                return x;
            }),
        );
    }

    function limitLeft(d: (typeof data)[0], pi: SrcId) {
        const oldStart = d.start;
        const left = Math.max(
            ...data.map((d) => d.end).filter((s) => s < oldStart),
            -1,
        );
        return MathClamp(left + 1, oldStart + pi, d.end) as SrcId;
    }

    function limitRight(d: (typeof data)[0], pi: SrcId) {
        const oldEnd = d.end;
        const right = Math.min(
            ...data.map((d) => d.start).filter((e) => e > oldEnd),
            listLength(),
        );
        return MathClamp(d.start, oldEnd + pi, right - 1) as SrcId;
    }

    trackPoint(track, {
        all: (e) => {
            const x = getX(e);
            const { type } = getMouseType(x);
            if (type === "center") {
                track.style({ cursor: "grabbing" });
            } else if (type === "end") {
                track.style({ cursor: "w-resize" });
            } else if (type === "start") {
                track.style({ cursor: "e-resize" });
            } else {
                track.style({ cursor: "default" });
            }
        },
        start: (e) => {
            const x = getX(e);
            let { type, itemId } = getMouseType(x);
            if (type === "none") {
                const i = px2i(x);
                const d = {
                    start: i,
                    end: i,
                    id: uuid(),
                    value: op.newValue(),
                };
                data.push(d);
                render(d.id);
                itemId = d.id;
            }
            return {
                x: 0,
                y: 0,
                data: {
                    type: type,
                    d: data.find((d) => d.id === itemId)!,
                    el: track.query(`[data-id="${itemId}"]`)!,
                },
            };
        },
        ing: (p, _e, { startData: sd }) => {
            const pi = px2i(p.x);
            if (!sd.d || !sd.el) return null;
            const d = structuredClone(sd.d);
            const newD = structuredClone(d);
            if (sd.type === "none") {
                if (pi > 0) {
                    newD.end = limitRight(d, pi);
                }
                if (pi < 0) {
                    newD.start = limitLeft(d, pi);
                }
            }
            if (sd.type === "start") {
                newD.start = limitLeft(d, pi);
            }
            if (sd.type === "end") {
                newD.end = limitRight(d, pi);
            }
            if (sd.type === "center") {
                const width = d.end - d.start;
                const newS = d.start + pi;
                const newE = d.end + pi;

                const l = data
                    .filter((i) => i.id !== d.id)
                    .toSorted((a, b) => a.start - b.start);
                const canIn0: { start: number; end: number }[] = [];
                for (let i = 0; i < l.length; i++) {
                    const e = l[i].start - 1;
                    const s = (l[i - 1]?.end ?? -1) + 1;
                    canIn0.push({ start: s, end: e });
                }
                canIn0.push({
                    start: (l.at(-1)?.end ?? -1) + 1,
                    end: listLength() - 1,
                });
                const canIn = canIn0.filter(
                    (i) => i.start <= i.end && i.end - i.start >= width,
                );
                const canInSpread = canIn.map((x, i) => {
                    const last = canIn[i - 1];
                    const next = canIn[i + 1];
                    const s = last ? (last.end + x.start) / 2 : x.start;
                    const e = next ? (next.start + x.end) / 2 : x.end;
                    return { start: s, end: e };
                });

                const inI =
                    canIn[
                        canInSpread.findIndex(
                            (i) =>
                                i.start <= newS + width / 2 &&
                                newS + width / 2 <= i.end,
                        )
                    ];

                newD.start = MathClamp(
                    inI.start,
                    newS,
                    inI.end - width,
                ) as SrcId;
                newD.end = MathClamp(inI.start + width, newE, inI.end) as SrcId;
            }
            setItemEl(newD, sd.el);
            return newD;
        },
        end: (e, { ingData, startData }) => {
            if (!ingData) {
                if (startData.type === "center") {
                    if (op.setValue && e.button === 0) {
                        op.setValue(startData.el, startData.d.value).then(
                            (newValue) => {
                                const d = data.find(
                                    (d) => d.id === startData.d.id,
                                );
                                if (!d) return;
                                d.value = newValue;
                                op.el(startData.el, d);
                                on(data);
                            },
                        );
                    }
                    if (e.button !== 0) {
                        startData.el.remove();
                        const ndata = data.filter(
                            (i) => i.id !== startData.d.id,
                        );
                        on(ndata);
                    }
                }
                return;
            }
            const d = data.find((d) => d.id === ingData.id);
            if (!d) return;
            d.start = ingData.start;
            d.end = ingData.end;
            on(data);
        },
    });

    return { setData, el: track };
};

const timeLineClipEl = timeLineClip();
timeLineClipEl.el
    .style({
        backgroundColor: "#f001",
    })
    .attr({ title: "双击新建镜头" });
const timeLineSpeedEl = timeLineTrack({
    el: (el, data) => {
        el.style({
            backgroundColor: "#00f",
            fontSize: "min(100%, 16px)",
            lineHeight: "100%",
        })
            .clear()
            .class(
                addClass(
                    {},
                    {
                        "&>select": { background: "inherit" },
                        "&>select>option": { background: "inherit" },
                    },
                ),
            )
            .add(txt(`${data.value}x`));
    },
    newValue: () => 2,
    setValue: (el, data) => {
        const speedList = [1.25, 1.5, 2, 2.25, 2.5, 3, 6, 8, 10];
        const { promise, resolve } = Promise.withResolvers<number>();
        const s = select(
            speedList.map((i) => ({ value: String(i), name: `${i}x` })),
        )
            .style({ maxHeight: "100%" })
            .sv(String(data))
            .on("input", () => {
                resolve(Number(s.gv));
            })
            .on("pointerdown", (e) => e.stopPropagation());
        el.clear().add(s);
        s.el.showPicker();
        return promise;
    },
    on: (data) => {
        history.setDataF((uiData) => {
            uiData.speed = data;
            return uiData;
        }, t("更新速度"));
        history.apply();
        uiDataSave().then(() => {
            timeLineClipEl.setData(history.getData().clipList);
        });
    },
});
timeLineSpeedEl.el
    .style({
        backgroundColor: "#00f1",
    })
    .attr({ title: "拖动新建速度" });
const timeLineEventEl = timeLineTrack({
    el: (el) => {
        el.style({
            backgroundColor: "#0f0",
        });
    },
    newValue: () => null,
    on: (data) => {
        history.setDataF((uiData) => {
            uiData.eventList = data;
            return uiData;
        }, t("更新事件"));
        history.apply();
        uiDataSave();
    },
});
timeLineEventEl.el.style({
    backgroundColor: "#0f01",
});
const timeLineRemoveEl = timeLineTrack({
    el: (el) => {
        el.style({
            backgroundColor: "#000",
        });
    },
    newValue: () => null,
    on: (data) => {
        history.setDataF((uiData) => {
            uiData.remove = data.map((d) => ({ start: d.start, end: d.end }));
            return uiData;
        }, t("更新移除"));
        history.apply();
        uiDataSave().then(() => {
            timeLineClipEl.setData(history.getData().clipList);
        });
    },
});
timeLineRemoveEl.el
    .style({
        backgroundColor: "#0001",
    })
    .attr({ title: "拖动删除区间" });

const timeLineFrame = view("x")
    .style({ minHeight: "150px", gap: "8px" })
    .addInto();
const timeLineFrameHl = addClass(
    {
        border: `solid 1px ${cssColor.f}`,
        borderRadius: "var(--border-radius)",
    },
    {},
);

const exportConfigEls = {
    gif: (() => {
        const el = view("x").style({ paddingInline: "8px" });
        const dither = label([check("dither"), "平滑颜色"]).style({
            display: "flex",
            alignItems: "center",
        });
        el.add(dither);
        return el
            .bindGet(() => ({
                dither: dither.gv,
            }))
            .bindSet((v: { dither: boolean }) => {
                dither.sv(v.dither);
            });
    })(),
    apng: view(),
    webp: view(),
    avif: view(),
    mp4: (() => {
        const el = view("x").style({ paddingInline: "8px" });
        const codec = label(
            [
                select([
                    { value: "avc" },
                    { value: "vp9" },
                    { value: "av1" },
                ] as const).class(Class.noDeco),
                "编码",
            ],
            1,
        )
            .style({
                display: "flex",
                alignItems: "center",
            })
            // @ts-ignore
            .sv(baseCodec);
        el.add(codec);
        return el
            .bindGet(() => ({
                codec: codec.gv,
            }))
            .bindSet((v: { codec: "vp9" | "avc" | "av1" }) => {
                codec.sv(v.codec);
            });
    })(),
    webm: (() => {
        const el = view("x").style({ paddingInline: "8px" });
        const codec = label(
            [
                select([
                    { value: "vp8" },
                    { value: "vp9" },
                    { value: "av1" },
                ] as const).class(Class.noDeco),
                "编码",
            ],
            1,
        )
            .style({
                display: "flex",
                alignItems: "center",
            })
            // @ts-ignore
            .sv(baseCodec);
        el.add(codec);
        return el
            .bindGet(() => ({
                codec: codec.gv,
            }))
            .bindSet((v: { codec: "vp8" | "vp9" | "av1" }) => {
                codec.sv(v.codec);
            });
    })(),
    png: view("x"),
} satisfies Record<(typeof outputType)[number]["type"], ElType<HTMLElement>>;

const exportPx = dynamicSelect();

/** AV1 编码不可用时隐藏 avif */
const exportTypes = outputType.filter(
    (t) => t.type !== "avif" || codecMap.has("av1"),
);

// 新建 Record 变量存储 UI 元素
const exportEls = {
    type: select(exportTypes.map((t) => ({ value: t.type, name: t.name }))).on(
        "change",
        (_, el) => {
            const type = el.gv;
            store.set("录屏.超级录屏.格式", type);
            const config = exportConfigEls[type];
            exportEls.exportConfig.clear().add(config);
        },
    ),
    exportConfig: view("x").class(Class.deco).style({ alignItems: "center" }),
};

const exportEl = frame("export", {
    _: view("x")
        .style({
            padding: cssVar("o-padding"),
        })
        .class(Class.gap),
    _x: {
        _: view("x").class(Class.group),
        export: iconBEl("save", "保存").on("click", save),
        type: exportEls.type,
    },
    exportConfig: exportEls.exportConfig,
    _s: spacer(),
    px: exportPx.el,
    editClip: iconBEl("draw", "编辑").on("click", async () => {
        // 统一内容获取：渲染中的帧等完成，保证快照内容最新
        const canvas = await fetchFrame(mainFrameGet, willPlayI);
        if (!canvas) return;
        canvas.convertToBlob({ type: "image/png" }).then(async (blob) => {
            const buffer = Buffer.from(await blob.arrayBuffer());
            renderSend("edit_pic", [buffer]);
        });
    }),
    editSrc: button(t("编辑原图")).on("click", async () => {
        const canvas = await clipFrameGet.getFrame(trans2src(willPlayI));
        if (!canvas) return;
        canvas.convertToBlob({ type: "image/png" }).then(async (blob) => {
            const buffer = Buffer.from(await blob.arrayBuffer());
            renderSend("edit_pic", [buffer]);
        });
    }),
});

const savedExportType = store.get("录屏.超级录屏.格式");
const initExportType = exportTypes.some((t) => t.type === savedExportType)
    ? (savedExportType as (typeof outputType)[number]["type"])
    : "gif";
// @ts-ignore
exportEls.type.sv(initExportType);
const exconfig = exportConfigEls[exportEls.type.gv];
exportEls.exportConfig.clear().add(exconfig);

exportEl.el.addInto();

pack(document.body).style({
    display: "flex",
    flexDirection: "column",
    height: "100vh",
    overflow: "hidden",
});

(async () => {
    if (testMode) return;
    const { sourceId, fixed } = await initPromise.promise;
    let stream: MediaStream | undefined;
    const audioDevices = store.get("录屏.音频.设备列表");
    const wantSysAudio =
        store.get("录屏.音频.启用系统内录") &&
        audioDevices.includes(sysAudioId);
    const videoConstraint = {
        mandatory: {
            chromeMediaSource: "desktop",
            chromeMediaSourceId: sourceId,
        },
    };
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: wantSysAudio
                ? {
                      // @ts-ignore
                      mandatory: {
                          chromeMediaSource: "desktop",
                      },
                  }
                : false,
            // @ts-ignore
            video: videoConstraint,
        });
    } catch (e) {
        console.error(e);
    }
    if (!stream && wantSysAudio) {
        // 系统内录获取失败时回退为纯视频，保证录制可用
        console.warn("超级录屏：获取系统音频失败，回退为无音频");
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                // @ts-ignore
                video: videoConstraint,
            });
        } catch (e) {
            console.error(e);
        }
    }
    if (!stream) return;

    audioCapture.setSourceId(sourceId);
    audioCapture.setSystemTrack(
        wantSysAudio ? (stream.getAudioTracks()[0] ?? null) : null,
        stream,
        wantSysAudio,
    );
    audioCapture.initFromSettings();

    const videoTrack = stream.getVideoTracks()[0];

    const encoder = new VideoEncoder({
        output: (c: EncodedVideoChunk) => {
            encodedChunks.push(c);
            encodeSize += c.byteLength;
            const freeMem = getFreeMemory();
            const willUseMem = encodeSize * 2; // 未来编辑时会复制一份，*2是考虑到稳帧
            if (freeMem - willUseMem < 20 * 1024 * 1024) {
                console.warn("内存不足，停止录制");
                stopRecord();
            } else if (freeMem - willUseMem < 50 * 1024 * 1024) {
                renderSend("recordMemWarning", []);
            }
        },
        error: (e) => console.error("Encode error:", e),
    });

    const videoWidth = videoTrack.getSettings().width ?? screen.width;
    const videoHeight = videoTrack.getSettings().height ?? screen.height;

    encoder.configure({
        ...encoderVideoConfig,
        width: videoWidth,
        height: videoHeight,
        framerate: srcRate,
        bitrate: bitrate,
    });
    v.width = videoWidth;
    v.height = videoHeight;

    const fixedRect = fixed ? toVideoRect(fixed.rect, fixed.w, fixed.h) : null;
    /** 输出尺寸基准：普通录屏取截屏选区，超级录屏取整屏 */
    const outBaseW = fixedRect?.w ?? v.width;
    const outBaseH = fixedRect?.h ?? v.height;
    outputAspect = outBaseW / outBaseH;

    exportPx.setList(
        [1, 2, 3, 4, 8].map((i) => ({
            value: String(i),
            name: `/${i} ${evenSize(outBaseW / i)} x ${evenSize(outBaseH / i)}`,
        })),
    );

    exportPx.el.on("change", async () => {
        const x = Number(exportPx.el.gv);
        store.set("录屏.超级录屏.缩放", x);
        outputV.width = evenSize(outBaseW / x);
        outputV.height = evenSize(outBaseH / x);
        setPlaySize();
        // 尺寸编辑：立即刷新预览（脏帧自动等待），不阻塞
        const p = transform({
            size: `${outputV.width}x${outputV.height}`,
        });
        runAfterTrans();
        await p;
    });

    const lastR = store.get("录屏.超级录屏.缩放") ?? 1;

    exportPx.el.sv(String(lastR));

    outputV.width = evenSize(outBaseW / lastR);
    outputV.height = evenSize(outBaseH / lastR);

    const reader = new MediaStreamTrackProcessor({
        track: videoTrack,
    }).readable.getReader();

    // 读取视频帧并编码

    let encodedChunks: EncodedVideoChunk[] = [];
    let encodeSize = 0;

    const keys: superRecording = [];
    keys.push({ time: performance.now(), isStart: true, posi: { x: 0, y: 0 } });
    const lisenerS = new AbortController();
    if (!fixed) {
        initKeys((x) => {
            keys.push({
                time: performance.now(),
                posi: mousePosi,
                ...x,
            });
        });
        window.addEventListener(
            "focus",
            () => {
                keys.push({
                    time: performance.now(),
                    posi: mousePosi,
                    wFoucus: true,
                });
            },
            { signal: lisenerS.signal },
        );
        window.addEventListener(
            "blur",
            () => {
                keys.push({
                    time: performance.now(),
                    posi: mousePosi,
                    wBlur: true,
                });
            },
            { signal: lisenerS.signal },
        );
    }

    stopRecord = async (cancel?: boolean) => {
        stopRecord = () => {}; // 只运行一次

        stopPEl.remove();

        console.log("stop");

        if (hookStarted) uIOhook.stop();
        lisenerS.abort();

        reader.cancel();

        if (fixed) renderSend("recordStop", []);

        const audioStop = audioCapture
            .stop(encodedChunks.at(0)?.timestamp)
            .catch((e: unknown) => {
                console.error(e);
                return null;
            });

        if (cancel) {
            renderSend("windowClose", []);
            return;
        }

        renderSend("windowMax", []);

        await encoder.flush();
        encoder.close();

        srcAudio = await audioStop;

        history.apply();

        const afterCuncks = await afterRecord(encodedChunks);
        // @ts-ignore
        encodedChunks = null;

        console.log(afterCuncks);
        console.log(keys);

        srcCs.setList(afterCuncks);

        if (fixedRect) {
            const rect = fixedRect;
            history.setDataF((uidata) => {
                uidata.clipList = [
                    { i: 0 as SrcId, rect, transition: ms2timestamp(400) },
                ];
                return uidata;
            }, t("固定录制区域"));
            history.apply();
        } else {
            mapKeysOnFrames(afterCuncks, keys);
        }

        onPlay(0);

        // 启动首次编码（后台增量进行，逐帧完成即可见），
        // 预留帧序列立即加载、自动等待对应区域处理完成——
        // 不再等所有待处理帧完成才开始显示
        const p = transform();

        setPlaySize();
        runAfterTrans();

        // UI 初始化不依赖编码完成，立即执行
        const nowUi = history.getData();
        renderUiData(nowUi);
        timeLineControl.sv(window.innerWidth / listLength());

        await p;
    };

    const recordTime = nowTimeEl();
    stopPEl.add(
        view("x")
            .add([
                recordTime,
                iconBEl("close", "取消录制").on("click", () => {
                    stopRecord(true);
                }),
            ])
            .style({ alignItems: "center" }),
    );

    let lastTime = performance.now();

    let encodedI = 0;
    while (true) {
        const { done, value: videoFrame } = await reader.read();
        if (done) break;
        audioCapture.noteVideoTs(videoFrame.timestamp);
        if (encoder.encodeQueueSize > 2) {
            videoFrame.close();
        } else {
            encoder.encode(videoFrame, {
                keyFrame: encodedI % frameLength === 0,
            });
            encodedI++;
            videoFrame.close();
        }

        const nowTime = performance.now();
        if (nowTime - lastTime > 300) {
            lastTime = nowTime;
            const d = nowTime - keys[0].time;
            recordTime.sv(d);
            if (fixed) renderSend("recordTime", [tipTime(d)]);
        }
    }
})();

// @ts-ignore
if (testMode !== false) {
    renderSend("windowMax", []);
    stopPEl.remove();
}

// @ts-ignore
if (testMode === "getFrame") {
    const s: EncodedVideoChunk[] = [];
    const encoder = new VideoEncoder({
        output: (c: EncodedVideoChunk) => {
            s.push(c);
        },
        error: (e) => console.error("Encode error:", e),
    });
    encoder.configure({
        ...encoderVideoConfig,
        width: 1920,
        height: 1080,
    });
    for (let i = 0; i < 600; i++) {
        const canvas = new OffscreenCanvas(1920, 1080);
        const ctx = canvas.getContext("2d")!;
        // 写数字
        ctx.font = "80px Arial";
        ctx.fillStyle = "red";
        ctx.fillText(String(i), 100, 100);
        const frame = new VideoFrame(canvas, {
            timestamp: i * (1000 / srcRate),
        });
        encoder.encode(frame, { keyFrame: i % frameLength === 0 });
        frame.close();
    }
    await encoder.flush();
    encoder.close();
    const x = new videoChunk([]);
    await x.setList(s);

    // 性能测试
    const t0 = performance.now();
    for (let i = 140; i < 160; i++) {
        console.log("test", String(i));
        await x.getFrame(i);
    }
    const t1 = performance.now();
    console.log("顺序解码", (t1 - t0) / 20);
    const t2 = performance.now();
    for (let i = 0; i < 20; i++) {
        console.log("test", String(i));
        const index = Math.floor(Math.random() * x.length);
        await x.getFrame(index);
    }
    const t3 = performance.now();
    console.log("随机解码", (t3 - t2) / 20);
    // 正确解码
    const show = view().addInto();
    for (let i = 0; i < 10; i++) {
        const index =
            i === 0 ? frameLength : Math.floor(Math.random() * x.length);
        const canvas = await x.getFrame(index);
        if (!canvas) continue;
        show.add(String(index));
        const c = ele("canvas")
            .attr({ width: canvas.width, height: canvas.height })
            .addInto(show);
        const ctx = c.el.getContext("2d")!;
        ctx.drawImage(canvas, 0, 0);
    }
}
