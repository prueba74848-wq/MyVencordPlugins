import { dialog, IpcMainInvokeEvent, shell } from "electron";
import { spawn } from "child_process";
import { existsSync, readFileSync } from "fs";
import { request } from "http";
import { homedir } from "os";
import { join } from "path";

interface Attachment { name: string; url: string; }
interface Opts { account?: string; title?: string; maintitle?: string; subtitle?: string; selection?: string; localFiles?: string[]; }

const dataDir = () => join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "PS4SaveTool");

function readText(path: string, fallback = "") {
    try { return readFileSync(path, "utf8").trim(); } catch { return fallback; }
}

function call(method: string, path: string, body?: object, timeoutMs = 10 * 60 * 1000): Promise<{ status: number; data: Buffer; }> {
    return new Promise((resolve, reject) => {
        const port = Number(readText(join(dataDir(), "api_port.txt"), "47821"));
        const token = readText(join(dataDir(), "api_token.txt"));
        const payload = body ? Buffer.from(JSON.stringify(body)) : undefined;
        const req = request({
            host: "127.0.0.1",
            port,
            path,
            method,
            timeout: timeoutMs,
            headers: {
                "X-Token": token,
                ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {})
            }
        }, res => {
            const chunks: Buffer[] = [];
            res.on("data", c => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, data: Buffer.concat(chunks) }));
        });
        req.on("timeout", () => req.destroy(new Error("tool took too long")));
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function alive() {
    try { return (await call("GET", "/ping", undefined, 2000)).status === 200; } catch { return false; }
}

async function ensureRunning(exe: string) {
    if (await alive()) return null;
    if (!exe || !exe.toLowerCase().endsWith(".exe") || !existsSync(exe))
        return "tool is not running and the exe path is wrong";
    spawn(exe, ["--serve"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 250));
        if (await alive()) return null;
    }
    return "tool did not start";
}

export async function runOp(_: IpcMainInvokeEvent, exe: string, op: string, attachments: Attachment[], opts: Opts, maxBytes: number, npsso = "") {
    try {
        const err = await ensureRunning(exe);
        if (err) return { ok: false, error: err };

        const r = await call("POST", "/run", {
            op,
            files: attachments,
            account: opts.account,
            title: opts.title,
            maintitle: opts.maintitle,
            subtitle: opts.subtitle,
            selection: opts.selection,
            localFiles: opts.localFiles,
            npsso: npsso.trim() || undefined,
            maxBytes
        });
        if (r.status === 403) return { ok: false, error: "tool rejected the request (token mismatch)" };
        const res = JSON.parse(r.data.toString("utf8"));
        if (!res.ok) return { ok: false, error: res.error ?? "failed", log: res.log };
        if (!res.id) return res;

        const f = await call("GET", `/result/${res.id}`);
        if (f.status !== 200) return { ok: false, error: "result expired" };
        return { ...res, bytes: f.data };
    } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
    }
}

export async function lookupHex(_: IpcMainInvokeEvent, exe: string, name: string, npsso = "") {
    try {
        const err = await ensureRunning(exe);
        if (err) return { ok: false, error: err };
        const r = await call("POST", "/lookup", { name, npsso: npsso.trim() || undefined }, 60 * 1000);
        if (r.status === 403) return { ok: false, error: "tool rejected the request (token mismatch)" };
        return JSON.parse(r.data.toString("utf8"));
    } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
    }
}

export async function getProfiles(_: IpcMainInvokeEvent, exe: string) {
    try {
        const err = await ensureRunning(exe);
        if (err) return { ok: false, error: err };
        const r = await call("GET", "/profiles", undefined, 15 * 1000);
        if (r.status === 403) return { ok: false, error: "tool rejected the request (token mismatch)" };
        return JSON.parse(r.data.toString("utf8"));
    } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
    }
}

export async function reveal(_: IpcMainInvokeEvent, path: string) {
    if (existsSync(path)) shell.showItemInFolder(path);
}

export async function pickImage(_: IpcMainInvokeEvent) {
    try {
        const r = await dialog.showOpenDialog({
            title: "Pick a picture for the save",
            properties: ["openFile"],
            filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "bmp", "gif", "webp"] }]
        });
        if (r.canceled || !r.filePaths.length) return { ok: false };
        return { ok: true, path: r.filePaths[0] };
    } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
    }
}
