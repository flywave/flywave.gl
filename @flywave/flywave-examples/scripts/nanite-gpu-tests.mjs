/* Copyright (C) 2025 flywave.gl contributors */

/**
 * Nanite 运行时页内单元测试的 Node 驱动。
 *
 * 起一个隔离的无界面 Chrome（独立 user-data-dir、WebGPU/Metal 打开），打开测试页
 * `?test=1`，等待页面把结果挂到 `window.__naniteTestResults`（见
 * src/nanite-test/unit-tests.ts），逐条打印；任一用例失败、或页面期间出现任何
 * 错误（__pageErrors / 未捕获异常 / console.error）→ 退出码 1。
 *
 * 用法：
 *   node scripts/nanite-gpu-tests.mjs [url]      默认 http://localhost:8082/nanite-test.html?test=1
 * 环境变量：
 *   CHROME_PATH   Chrome 可执行文件（默认 macOS 应用路径）
 *   GPU_TEST_TIMEOUT_SECONDS  等待上限（默认 150）
 * 需要开发服务器已在跑（`pnpm start`，端口 8082）。
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_URL = "http://localhost:8082/nanite-test.html?test=1";
const url = process.argv[2] ?? DEFAULT_URL;
const timeoutSeconds = Number(process.env.GPU_TEST_TIMEOUT_SECONDS ?? 150);
const chromePath =
    process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

if (!existsSync(chromePath)) {
    console.error(`找不到 Chrome：${chromePath}（可用 CHROME_PATH 指定）`);
    process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const profile = mkdtempSync(join(tmpdir(), "nanite-gpu-tests-"));
const chrome = spawn(
    chromePath,
    [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        // WebGPU：Metal 后端 + 忽略黑名单（无界面下默认不开 GPU）
        "--enable-unsafe-webgpu",
        "--use-angle=metal",
        "--ignore-gpu-blocklist",
        "--enable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--window-size=2600,1500",
        "about:blank"
    ],
    { stdio: "ignore" }
);

async function http(path, method = "GET") {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

async function connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error("CDP websocket error"));
    });
    let id = 0;
    const pending = new Map();
    const events = [];
    ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== undefined) {
            const entry = pending.get(message.id);
            if (!entry) return;
            pending.delete(message.id);
            if (message.error) entry.reject(new Error(message.error.message));
            else entry.resolve(message.result);
        } else {
            events.push(message);
        }
    };
    const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const next = ++id;
            pending.set(next, { resolve, reject });
            ws.send(JSON.stringify({ id: next, method, params }));
        });
    return { send, events, close: () => ws.close() };
}

/** 后台噪声：遥测桥在无界面页面里不可用，与被测对象无关 */
const NOISE = /RUM|ArmsEventBridge|favicon\.ico/;

let port = 0;
let client = null;
let exitCode = 1;
try {
    // --remote-debugging-port=0：端口号在文件第一行，第二行是浏览器 websocket 路径
    const portFile = join(profile, "DevToolsActivePort");
    for (let i = 0; i < 120 && port === 0; i++) {
        if (existsSync(portFile)) {
            const lines = readFileSync(portFile, "utf8").split("\n");
            port = Number(lines[0]) || 0;
        }
        if (port === 0) await sleep(250);
    }
    if (port === 0) throw new Error("Chrome 没有写出 DevToolsActivePort");

    for (const target of await http("/json/list")) {
        if (target.type === "page") await http(`/json/close/${target.id}`);
    }
    const target = await http(`/json/new?${encodeURIComponent("about:blank")}`, "PUT");
    client = await connect(target.webSocketDebuggerUrl);
    await client.send("Runtime.enable");
    await client.send("Log.enable");
    await client.send("Page.enable");
    await client.send("Emulation.setDeviceMetricsOverride", {
        width: 2560,
        height: 1440,
        deviceScaleFactor: 1,
        mobile: false
    });
    await client.send("Page.navigate", { url });

    const evaluate = async (expression) => {
        const reply = await client.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true
        });
        if (reply.exceptionDetails) {
            throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
        }
        return reply.result?.value;
    };

    console.log(`打开 ${url}（超时 ${timeoutSeconds}s）`);
    let report = null;
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
        report = await evaluate("window.__naniteTestResults ?? null");
        if (report && report.done) break;
        await sleep(500);
    }
    const page = await evaluate(`(() => ({
        errors: (window.__pageErrors || []).map(String),
        overlay: [...document.querySelectorAll('iframe')].map(f => { try { const d = f.contentDocument; return d && d.body ? d.body.innerText : ''; } catch { return ''; } }).filter(t => t.trim()).map(t => t.slice(0, 800)),
        status: (document.body.innerText || '').slice(0, 600)
    }))()`);

    const consoleErrors = client.events
        .filter((e) => e.method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(e.params.type))
        .map((e) => (e.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ").slice(0, 1800));
    const exceptions = client.events
        .filter((e) => e.method === "Runtime.exceptionThrown")
        .map((e) => (e.params.exceptionDetails.exception?.description ?? e.params.exceptionDetails.text ?? "").slice(0, 700));
    const logErrors = client.events
        .filter((e) => e.method === "Log.entryAdded" && e.params.entry.level === "error")
        .map((e) => `${e.params.entry.source}: ${e.params.entry.text} ${e.params.entry.url ?? ""}`.slice(0, 500));

    const pageErrors = [...page.errors, ...consoleErrors, ...exceptions, ...logErrors].filter((e) => !NOISE.test(e));

    console.log("页面状态：\n" + page.status);
    for (const overlay of page.overlay) console.log("dev-server 浮层：\n" + overlay);
    console.log(`页面错误（剔除遥测噪声后）：${pageErrors.length}`);
    for (const error of pageErrors) console.log("  " + error);

    if (!report) {
        console.error("FAIL 页面没有启动测试（window.__naniteTestResults 不存在）");
    } else if (!report.done) {
        console.error(`FAIL 等待超时：测试未在 ${timeoutSeconds}s 内结束`);
    } else {
        for (const r of report.results) {
            const tag = r.skipped ? "SKIP" : r.passed ? "PASS" : "FAIL";
            console.log(`${tag} ${r.name}${r.detail ? `\n     ${r.detail}` : ""}`);
        }
        console.log(`用例：${report.passed} 通过，${report.failed} 失败，${report.skipped} 跳过`);
        exitCode = report.failed === 0 && pageErrors.length === 0 && page.overlay.length === 0 ? 0 : 1;
        if (exitCode !== 0 && report.failed === 0) console.error("FAIL 用例全过，但页面有错误/编译浮层——按调试铁律不算通过");
    }
    if (!report?.done && exitCode !== 0) exitCode = 1;
} catch (error) {
    console.error("驱动脚本异常：", (error && error.stack) || error);
} finally {
    try {
        client?.close();
    } catch {
        /* ignore */
    }
    chrome.kill("SIGKILL");
    try {
        rmSync(profile, { recursive: true, force: true });
    } catch {
        /* ignore */
    }
}
process.exit(exitCode);
