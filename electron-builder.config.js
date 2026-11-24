// @ts-check
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const yauzl = require("yauzl");

function ensureDir(dir) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

/**
 * @param {string} url
 */
async function downloadBuffer(url) {
    console.log(url);
    const b = await (await fetch(url)).arrayBuffer();
    return Buffer.from(b);
}
/**
 * @param {string} url
 * @param {string} targetDir
 */
async function download(url, targetDir) {
    const b = await downloadBuffer(url);
    ensureDir(targetDir);
    const fileName = url.split("/").at(-1);
    if (fileName) fs.writeFileSync(path.join(targetDir, fileName), b);
}
/**
 * @param {string} url
 * @param {string} targetDir
 * @param {(name: string) => string | false} [pick]
 */
async function downloadUnzip(url, targetDir, pick) {
    const b = await downloadBuffer(url);
    ensureDir(targetDir);
    const fileName = url.split("/").at(-1);
    return new Promise((resolve, reject) => {
        yauzl.fromBuffer(b, { lazyEntries: true }, (err, zipfile) => {
            if (err) throw err;
            zipfile.readEntry();
            console.log(`开始解压 ${fileName} 到 ${targetDir}`);
            zipfile.on("entry", (entry) => {
                const rel = pick ? pick(entry.fileName) : entry.fileName;
                if (!rel) {
                    zipfile.readEntry();
                    return;
                }
                const filePath = path.join(targetDir, rel);
                if (/\/$/.test(entry.fileName)) {
                    ensureDir(filePath);
                    zipfile.readEntry();
                } else {
                    zipfile.openReadStream(entry, (err, readStream) => {
                        if (err) throw err;
                        ensureDir(path.dirname(filePath));
                        const writeStream = fs.createWriteStream(filePath);
                        readStream.pipe(writeStream);
                        writeStream.on("finish", () => {
                            zipfile.readEntry();
                        });
                    });
                }
            });
            zipfile.on("end", () => {
                zipfile.close();
                resolve(true);
            });
        });
    });
}

/**
 * @param {string} dir
 */
function checkPath(dir) {
    return (
        fs.existsSync(dir) &&
        (fs.statSync(dir).isFile() ||
            (fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0))
    );
}

const arch =
    (process.env.npm_config_arch || process.env.M_ARCH || process.arch) ===
    "arm64"
        ? "arm64"
        : "x64";

const platform = process.platform;
const platformMap = { linux: "linux", win32: "win", darwin: "mac" };
/**
 * @type {"linux"|"win"|"mac"}
 */
const platform2 = platformMap[platform];

// const githubUrl = "https://gh-proxy.com/https://github.com" || true;
const githubUrl = "https://github.com";

const BERGAMOT_REPO = "xushengfeng/eSearch";
const BERGAMOT_RELEASE = "bergamot-v1";
const BERGAMOT_ASSETS = "./assets/bergamot";
const BERGAMOT_RECORDS_URL =
    "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-wasm-v2/records";
const BERGAMOT_ATTACHMENTS_URL =
    "https://firefox-settings-attachments.cdn.mozilla.net/";
const bergamotMirrors = [
    "https://github.com/",
    "https://gh.llkk.cc/https://github.com/",
    "https://gh-proxy.com/https://github.com/",
    "https://ghfast.top/https://github.com/",
    "https://ghfile.geekertao.top/https://github.com/",
];

function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

async function downloadBergamotRuntimeFromRelease() {
    const releasePath = `${BERGAMOT_REPO}/releases/download/${BERGAMOT_RELEASE}`;
    let manifest;
    let lastError;
    for (const mirror of bergamotMirrors) {
        try {
            manifest = JSON.parse(
                (
                    await downloadBuffer(
                        `${mirror}${releasePath}/manifest.json`,
                    )
                ).toString(),
            );
            break;
        } catch (error) {
            lastError = error;
            console.log(`Bergamot 清单镜像失败 ${mirror}: ${error.message}`);
        }
    }
    if (!manifest?.runtime?.asset) {
        throw lastError || new Error("Bergamot release 缺少 runtime");
    }

    const runtime = manifest.runtime;
    for (const mirror of bergamotMirrors) {
        try {
            const bytes = await downloadBuffer(
                `${mirror}${releasePath}/${runtime.asset}`,
            );
            if (sha256(bytes) !== runtime.hash) {
                throw new Error(`Bergamot 运行时校验失败: ${mirror}`);
            }
            return { runtime, bytes };
        } catch (error) {
            lastError = error;
            console.log(`Bergamot 运行时镜像失败 ${mirror}: ${error.message}`);
        }
    }
    throw lastError;
}

async function downloadBergamotRuntimeFromMozilla() {
    const records = JSON.parse(
        (await downloadBuffer(BERGAMOT_RECORDS_URL)).toString(),
    );
    const record = records.data
        .filter(
            (item) =>
                item.name === "bergamot-translator" &&
                /^4\.\d+$/.test(item.version),
        )
        .sort(
            (a, b) =>
                Number(b.version.split(".")[1]) -
                Number(a.version.split(".")[1]),
        )[0];
    if (!record) throw new Error("找不到 Mozilla 4.x Bergamot 运行时");

    const bytes = await downloadBuffer(
        new URL(record.attachment.location, BERGAMOT_ATTACHMENTS_URL).href,
    );
    if (sha256(bytes) !== record.attachment.hash) {
        throw new Error("Mozilla Bergamot 运行时校验失败");
    }
    return {
        runtime: {
            version: record.version,
            release: record.release,
            asset: `bergamot-translator-${record.version}.wasm.zst`,
            filename: record.attachment.filename,
            hash: record.attachment.hash,
            decompressedHash: record.decompressedHash,
            size: record.attachment.size,
        },
        bytes,
    };
}

async function downloadBergamotRuntime() {
    ensureDir(BERGAMOT_ASSETS);
    const runtimePath = path.join(BERGAMOT_ASSETS, "runtime.json");

    if (checkPath(runtimePath)) {
        try {
            const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
            const wasmPath = path.join(BERGAMOT_ASSETS, runtime.asset);
            if (
                runtime.asset &&
                checkPath(wasmPath) &&
                sha256(fs.readFileSync(wasmPath)) === runtime.hash
            ) {
                return;
            }
        } catch (error) {
            console.log(`本地 Bergamot 运行时清单无效: ${error.message}`);
        }
    }

    let result;
    try {
        result = await downloadBergamotRuntimeFromRelease();
    } catch (error) {
        console.log(`Bergamot release 不可用，回退 Mozilla: ${error.message}`);
        result = await downloadBergamotRuntimeFromMozilla();
    }

    fs.writeFileSync(
        path.join(BERGAMOT_ASSETS, result.runtime.asset),
        result.bytes,
    );
    fs.writeFileSync(
        runtimePath,
        `${JSON.stringify(result.runtime, null, 2)}\n`,
    );
    console.log(`Bergamot 运行时已下载: ${result.runtime.asset}`);
}

const ARCH_NAME = { 0: "ia32", 1: "x64", 2: "armv7l", 3: "arm64" };
const installedTargetDeps = new Set();

/**
 * node-screenshots 按平台和架构拆成可选依赖，pnpm 默认只安装宿主平台那一份。
 * 在 x64 机器上打 arm64 包时需要显式补装，否则包里没有
 * node-screenshots-linux-arm64-gnu，arm64 用户只能改用外部截屏命令。
 * @param {{ arch: number, electronPlatformName: string }} context
 */
function installTargetPlatformDeps(context) {
    const cpu = ARCH_NAME[context.arch] ?? process.arch;
    const os = context.electronPlatformName;
    const key = `${os}-${cpu}`;
    if (installedTargetDeps.has(key)) return;
    installedTargetDeps.add(key);

    // pnpm 默认只安装宿主平台的平台包，把目标平台也带上它才会装目标架构的
    // node-screenshots；不带 --force，避免顺手把其它平台的包（如 esbuild）全下下来。
    if (os !== process.platform || cpu !== process.arch) {
        const args = ["install"];
        for (const i of new Set([process.platform, os])) args.push("--os", i);
        for (const i of new Set([process.arch, cpu])) args.push("--cpu", i);
        if (os === "linux") args.push("--libc", "glibc");
        console.log(`安装 ${os}-${cpu} 的平台依赖：pnpm ${args.join(" ")}`);
        execFileSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", args, {
            stdio: "inherit",
            // Windows 上 execFile 不能直接启动 .cmd，需要 shell
            shell: process.platform === "win32",
        });
    }

    const pkg =
        os === "linux"
            ? `node-screenshots-linux-${cpu}-gnu`
            : os === "win32"
              ? `node-screenshots-win32-${cpu}-msvc`
              : `node-screenshots-darwin-${cpu}`;
    if (!checkPath(path.join(__dirname, "node_modules", pkg, "package.json"))) {
        throw new Error(`缺少 ${pkg}，${os}-${cpu} 包将无法截屏`);
    }
}

const beforePack = async (context) => {
    installTargetPlatformDeps(context);
    await downloadBergamotRuntime();

    if (!checkPath("./assets/fonts/FiraCode-Regular.woff2")) {
        await downloadUnzip(
            `${githubUrl}/tonsky/FiraCode/releases/download/6.2/Fira_Code_v6.2.zip`,
            "./assets/fonts/",
            (name) => {
                const m = /^woff2\/(FiraCode-(?:Regular|Bold)\.woff2)$/.exec(
                    name,
                );
                return m ? m[1] : false;
            },
        );
    }
    if (!checkPath("./assets/fonts/LICENSE")) {
        fs.writeFileSync(
            "./assets/fonts/LICENSE",
            await downloadBuffer(
                `${githubUrl}/tonsky/FiraCode/raw/6.2/LICENSE`,
            ),
        );
    }
    if (!checkPath("./assets/onnx/ppocr/ppocr6_small_rec.onnx")) {
        ensureDir("./assets/onnx/ppocr");
        await downloadUnzip(
            `${githubUrl}/xushengfeng/eSearch-OCR/releases/download/4.0.0/ppocr_v6_small.zip`,
            "./assets/onnx/ppocr/",
        );
    }
    if (!checkPath("./assets/onnx/ppocr/doc_cls.onnx")) {
        await download(
            `${githubUrl}/xushengfeng/eSearch-OCR/releases/download/8.1.0/doc_cls.onnx`,
            "./assets/onnx/ppocr/",
        );
    }
    if (!checkPath("./assets/onnx/seg")) {
        ensureDir("./assets/onnx/seg");
        await download(
            `${githubUrl}/xushengfeng/eSearch-seg/releases/download/1.0.0/seg.onnx`,
            "./assets/onnx/seg/",
        );
    }
    if (process.platform === "win32" && !checkPath("./lib/copy.exe")) {
        fs.writeFileSync(
            "./lib/copy.exe",
            await downloadBuffer(
                `${githubUrl}/xushengfeng/ctrlc/releases/download/0.1.0/copy.exe`,
            ),
        );
    }
};

/**
 * @type import("electron-builder").Configuration
 */
const build = {
    appId: "com.esearch.app",
    executableName: "e-search",
    directories: {
        output: "build",
    },
    icon: "./assets/logo",
    electronDownload: {
        mirror: "https://npmmirror.com/mirrors/electron/",
    },
    npmRebuild: false,
    electronFuses: {
        runAsNode: false,
    },
    electronLanguages: fs
        .readdirSync(path.join(__dirname, "lib/translate"))
        .filter((file) => {
            return (
                file.endsWith(".json") &&
                !file.startsWith("source") &&
                !file.startsWith(".")
            );
        })
        .map((i) => i.replace(".json", ""))
        .concat("zh-HANS")
        .map((i) => i.split("-")[0]),
    fileAssociations: [
        {
            ext: "svg",
            mimeType: "image/svg+xml",
            role: "Editor",
        },
        {
            ext: "png",
            mimeType: "image/png",
            role: "Editor",
        },
        {
            ext: "jpg",
            mimeType: "image/jpeg",
            role: "Editor",
        },
    ],
    asar: false,
    artifactName: `\${productName}-\${version}-\${platform}-${arch}.\${ext}`,
    beforePack: beforePack,
    linux: {
        category: "Utility",
        target: [
            { target: "tar.gz", arch },
            { target: "deb", arch },
            { target: "rpm", arch },
            { target: "AppImage", arch },
        ],
        files: [
            "!assets/logo/icon.icns",
            "!assets/logo/icon.ico",
            "!node_modules/onnxruntime-node/bin/napi-v6/win32",
            "!node_modules/onnxruntime-node/bin/napi-v6/darwin",
        ],
    },
    mac: {
        files: [
            "!lib/gtk-open-with",
            "!lib/kde-open-with",
            "!assets/logo/1024x1024.png",
            "!assets/logo/512x512.png",
            "!assets/logo/icon.ico",
            "!node_modules/onnxruntime-node/bin/napi-v6/win32",
            "!node_modules/onnxruntime-node/bin/napi-v6/linux",
        ],
        target: [
            {
                target: "dmg",
                arch: arch,
            },
            {
                target: "zip",
                arch: arch,
            },
        ],
    },
    dmg: {
        writeUpdateInfo: false,
    },
    win: {
        icon: "./assets/logo/icon.ico",
        target: [
            {
                target: "nsis",
                arch: arch,
            },
            {
                target: "zip",
                arch: arch,
            },
        ],
        files: [
            "!lib/gtk-open-with",
            "!lib/kde-open-with",
            "!assets/logo/icon.icns",
            "!assets/logo/1024x1024.png",
            "!assets/logo/512x512.png",
            "!node_modules/onnxruntime-node/bin/napi-v6/linux",
            "!node_modules/onnxruntime-node/bin/napi-v6/darwin",
        ],
    },
    nsis: {
        oneClick: false,
        allowToChangeInstallationDirectory: true,
        differentialPackage: false,
    },
};

const archFilter = arch === "arm64" ? "x64" : "arm64";
const otherPlatform = Object.keys(platformMap).filter((i) => i !== platform);

/** @type {string[]|undefined} */
// @ts-ignore
const files = build[platform2]?.files;

// 移除 onnxruntime-node/bin/napi-v6/
files?.push(
    `!node_modules/onnxruntime-node/bin/napi-v6/${platform}/${archFilter}`,
);

// 移除 uiohook-napi/prebuilds
for (const i of otherPlatform) {
    files?.push(`!node_modules/uiohook-napi/prebuilds/${i}-arm64`);
    files?.push(`!node_modules/uiohook-napi/prebuilds/${i}-x64`);
}
files?.push(`!node_modules/uiohook-napi/prebuilds/${platform}-${archFilter}`);

// 移除 node-screenshots其他平台架构
const nodeScreenshotsList = [
    "win32-x64-msvc",
    "win32-ia32-msvc",
    "win32-arm64-msvc",
    "linux-x64-gnu",
    "linux-x64-musl",
    "linux-arm64-gnu",
    "linux-loong64-gnu",
    "darwin-x64",
    "darwin-arm64",
];
for (const i of nodeScreenshotsList) {
    for (const j of otherPlatform) {
        if (i.startsWith(j)) {
            files?.push(`!node_modules/node-screenshots-${i}`);
        }
    }
    if (i.startsWith(platform)) {
        // Linux 发布包都基于 glibc，musl 的包不打包
        const otherLibc = platform === "linux" && i.endsWith("-musl");
        if (!i.startsWith(`${platform}-${arch}`) || otherLibc) {
            files?.push(`!node_modules/node-screenshots-${i}`);
        }
    }
}

const ignoreDir = [
    ".*",
    "tsconfig*",
    "*.md",
    "*.js",
    "*.yaml",
    "**/*.map",
    "**/*.ts",
    "src",
    "docs",
    "script",
    "test",
    "node_modules/**/*.flow",
    "node_modules/**/*.md",
    "node_modules/**/*.h", // uiohook
    "node_modules/**/*.c", // uiohook
    "node_modules/**/demo*", // js-clipper
    "node_modules/js-clipper/vendor",
    "node_modules/onnxruntime-node/script",
    "node_modules/**/**esm**",
    "node_modules/**/*.es*",
    "node_modules/esearch-ocr/dist/esearch-ocr.js",
];
const ignoreModule = [
    "qr-scanner-wechat",
    "tar",
    "hotkeys-js",
    "hex-to-css-filter",
    "dkh-ui",
    "xtranslator",
    "fabric",
    "jsdom",
    "canvas",
    "remarkable",
    "autolinker",
    "chroma-js",
    "parse5",
    "source-map",
    "acorn",
    "cssstyle",
    "psl",
    "js-clipper",
    "iso-639-3-to-1",
    "fuse.js",
    "iconv-lite",
    "esprima",
    "decimal.js",
    "@xushengfeng/fasttext_wasm",
    "tar-fs",
    "node-abi",
    "tr46",
    "argparse",
    "mediabunny",
    "picture_match",
];
for (const i of ignoreModule) {
    ignoreDir.push(`node_modules/${i}`);
}
for (let i of ignoreDir) {
    i = `!${i}`;
    files?.push(i);
}

module.exports = build;
