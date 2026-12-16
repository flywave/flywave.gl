/* Copyright (C) 2026 flywave.gl contributors */

/**
 * Node driver for the VSM raster probe page.
 *
 * Launches a private headless Chrome (separate user-data-dir and CDP port),
 * keeps the page active (rAF stalls otherwise), waits for
 * `window.vsmProbeRaster.readyState === "ready"`, runs `runAll()` (or a subset
 * via `VSM_PROBE_ONLY=R1,R2`) and prints the fact table plus every page error.
 *
 * Usage:
 *   VSM_PROBE_URL=http://127.0.0.1:8094/vsm-probe-raster.html?run=1 \
 *   CDP_PORT=9334 node src/vsm-probe-raster/driver.mjs
 *
 * Requires the examples dev server to be running (this probe uses port 8094,
 * never 8081/8082/8093).
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const url = process.env.VSM_PROBE_URL ?? "http://127.0.0.1:8094/vsm-probe-raster.html?run=1";
const cdpPort = Number(process.env.CDP_PORT ?? 9334);
const only = (process.env.VSM_PROBE_ONLY ?? "")
    .split(",")
    .map(name => name.trim())
    .filter(Boolean);
const timeoutSeconds = Number(process.env.VSM_PROBE_TIMEOUT ?? 900);
const chromePath =
    process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profile = mkdtempSync(join(tmpdir(), "vsm-probe-raster-"));

if (!existsSync(chromePath)) {
    console.error(`Chrome not found: ${chromePath}`);
    process.exit(2);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const chrome = spawn(
    chromePath,
    [
        "--headless=new",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profile}`,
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
    const response = await fetch(`http://127.0.0.1:${cdpPort}${path}`, { method });
    const text = await response.text();
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

async function connect(webSocketUrl) {
    const socket = new WebSocket(webSocketUrl);
    await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = () => reject(new Error("CDP websocket error"));
    });
    let id = 0;
    const pending = new Map();
    const events = [];
    socket.onmessage = event => {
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
            socket.send(JSON.stringify({ id: next, method, params }));
        });
    return { send, events, close: () => socket.close() };
}

let client = null;
let exitCode = 1;
try {
    // Wait for the DevTools endpoint.
    let version = null;
    for (let i = 0; i < 160 && version === null; i++) {
        try {
            version = await http("/json/version");
        } catch {
            await sleep(250);
        }
    }
    if (version === null) {
        throw new Error("Chrome DevTools endpoint did not come up");
    }

    for (const target of await http("/json/list")) {
        if (target.type === "page") {
            await http(`/json/close/${target.id}`);
        }
    }
    const target = await http(`/json/new?${encodeURIComponent("about:blank")}`, "PUT");
    client = await connect(target.webSocketDebuggerUrl);
    await client.send("Runtime.enable");
    await client.send("Log.enable");
    await client.send("Page.enable");
    await client.send("Target.activateTarget", { targetId: target.id });
    await client.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await client.send("Page.setWebLifecycleState", { state: "active" });
    await client.send("Emulation.setDeviceMetricsOverride", {
        width: 2560,
        height: 1440,
        deviceScaleFactor: 1,
        mobile: false
    });
    await client.send("Page.navigate", { url });

    const evaluate = async expression => {
        const reply = await client.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true
        });
        if (reply.exceptionDetails) {
            throw new Error(
                reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text
            );
        }
        return reply.result?.value;
    };

    console.log(`open ${url} (cdp ${cdpPort}, timeout ${timeoutSeconds}s)`);
    const deadline = Date.now() + timeoutSeconds * 1000;
    let readyState = null;
    let importAttempted = false;
    let polls = 0;
    while (Date.now() < deadline) {
        readyState = await evaluate("window.vsmProbeRaster?.readyState ?? null");
        if (readyState === "ready" || readyState === "error") break;
        // Workaround: filtered webpack builds in this repo serve the example HTML
        // without the HtmlWebpackPlugin script tags. Load the entry chunk directly;
        // the page's importmap already resolves three/tsl and three/webgpu.
        if (!importAttempted && ++polls > 20) {
            importAttempted = true;
            const imported = await evaluate(
                `import("/vsm-probe-raster_bundle.js").then(() => "ok").catch(error => String(error))`
            );
            console.log(`explicit module import: ${imported}`);
        }
        await sleep(400);
    }
    if (readyState !== "ready") {
        const bootError = await evaluate("window.vsmProbeRaster?.bootError ?? null");
        const pageState = await evaluate(`(() => ({
            ready: document.readyState,
            body: (document.body?.innerText || "").slice(0, 500),
            templateErrors: (window.__errors || []).map(String).slice(0, 20),
            hasHandle: typeof window.vsmProbeRaster
        }))()`);
        const consoleErrors = client.events
            .filter(
                event =>
                    event.method === "Runtime.consoleAPICalled" &&
                    ["error", "assert", "warning"].includes(event.params.type)
            )
            .map(event =>
                (event.params.args || [])
                    .map(arg => arg.value ?? arg.description ?? arg.type)
                    .join(" ")
                    .slice(0, 1500)
            );
        const exceptions = client.events
            .filter(event => event.method === "Runtime.exceptionThrown")
            .map(event =>
                (
                    event.params.exceptionDetails.exception?.description ??
                    event.params.exceptionDetails.text ??
                    ""
                ).slice(0, 1500)
            );
        console.error("page diagnostics:", JSON.stringify(pageState, null, 2));
        for (const line of [...consoleErrors, ...exceptions]) {
            console.error(`  ${line}`);
        }
        throw new Error(`renderer not ready: state=${readyState} bootError=${bootError}`);
    }

    const expression =
        only.length > 0
            ? `window.vsmProbeRaster.run(${JSON.stringify(only)})`
            : "window.vsmProbeRaster.runAll()";
    const results = await evaluate(expression);

    const notes = await evaluate("window.vsmProbeRaster.notes.slice()");
    const gpuErrors = await evaluate("window.vsmProbeRaster.gpuErrors.slice()");

    console.log("notes:");
    for (const note of notes) {
        console.log(`  ${note}`);
    }
    for (const result of results) {
        console.log(`${result.pass ? "PASS" : "FAIL"} ${result.name}`);
        console.log(`     ${result.detail}`);
    }
    console.log(`gpu errors: ${gpuErrors.length}`);
    for (const error of gpuErrors) {
        console.log(`  ${error}`);
    }

    const consoleErrors = client.events
        .filter(
            event =>
                event.method === "Runtime.consoleAPICalled" &&
                ["error", "assert"].includes(event.params.type)
        )
        .map(event =>
            (event.params.args || [])
                .map(arg => arg.value ?? arg.description ?? arg.type)
                .join(" ")
                .slice(0, 1800)
        );
    const exceptions = client.events
        .filter(event => event.method === "Runtime.exceptionThrown")
        .map(event =>
            (
                event.params.exceptionDetails.exception?.description ??
                event.params.exceptionDetails.text ??
                ""
            ).slice(0, 1200)
        );
    const logErrors = client.events
        .filter(event => event.method === "Log.entryAdded" && event.params.entry.level === "error")
        .map(event => `${event.params.entry.source}: ${event.params.entry.text} ${event.params.entry.url ?? ""}`.slice(0, 800));

    const noise = /RUM|ArmsEventBridge|favicon\.ico|net::ERR_ABORTED/;
    const pageErrors = [...consoleErrors, ...exceptions, ...logErrors].filter(
        error => !noise.test(error)
    );
    console.log(`page errors: ${pageErrors.length}`);
    for (const error of pageErrors) {
        console.log(`  ${error}`);
    }

    const failed = results.filter(result => !result.pass).length;
    console.log(`probes: ${results.length - failed} pass, ${failed} fail`);
    exitCode = failed === 0 && gpuErrors.length === 0 && pageErrors.length === 0 ? 0 : 1;
} catch (error) {
    console.error("driver error:", (error && error.stack) || error);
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
