import { dialog, IpcMainInvokeEvent, shell } from "electron";
import { spawn } from "child_process";
import { accessSync, constants as fsc, existsSync, readFileSync } from "fs";
import { copyFile, mkdir, readFile, writeFile } from "fs/promises";
import { request } from "http";
import { homedir, tmpdir } from "os";
import { basename, join } from "path";

interface Attachment { name: string; url: string; }
interface Opts { account?: string; title?: string; maintitle?: string; subtitle?: string; selection?: string; localFiles?: string[]; }
interface Conn { port: number; token: string; }
interface Drive { clientId: string; clientSecret: string; refreshToken: string; folderId?: string; }

const CDN = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//;
const MAX_FILE = 1000 * 1024 * 1024;

// where the PC tool writes its port and token
const dataDirs = () => [
    join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "PS4SaveTool"),
    join(homedir(), ".config", "ps4savetool")
];

function readConn(): Conn | null {
    for (const dir of dataDirs()) {
        try {
            const info = JSON.parse(readFileSync(join(dir, "local_server_info.json"), "utf8"));
            if (info.port && info.token) return { port: Number(info.port), token: String(info.token) };
        } catch { /* try the next folder */ }
    }
    return null;
}

function call(c: Conn, method: string, path: string, body?: object | Buffer, timeoutMs = 10 * 60 * 1000): Promise<{ status: number; data: Buffer; }> {
    return new Promise((resolve, reject) => {
        const raw = Buffer.isBuffer(body);
        const payload = body === undefined ? undefined : raw ? (body as Buffer) : Buffer.from(JSON.stringify(body));
        const req = request({
            host: "127.0.0.1",
            port: c.port,
            path,
            method,
            timeout: timeoutMs,
            agent: false,
            headers: {
                Authorization: `Bearer ${c.token}`,
                ...(payload ? { "Content-Type": raw ? "application/octet-stream" : "application/json", "Content-Length": payload.length } : {})
            }
        }, res => {
            const chunks: Buffer[] = [];
            res.on("data", d => chunks.push(d));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, data: Buffer.concat(chunks) }));
        });
        req.on("timeout", () => req.destroy(new Error("tool took too long")));
        req.on("error", () => reject(new Error("can't reach the PS4 Save Tool, is it open?")));
        if (payload) req.write(payload);
        req.end();
    });
}

async function json(c: Conn, method: string, path: string, body?: object | Buffer, timeoutMs?: number) {
    const r = await call(c, method, path, body, timeoutMs);
    try {
        return JSON.parse(r.data.toString("utf8"));
    } catch {
        throw new Error(`unexpected answer from the tool (HTTP ${r.status})`);
    }
}

async function alive(): Promise<Conn | null> {
    const c = readConn();
    if (!c) return null;
    try {
        const r = await call(c, "GET", "/api/status", undefined, 2000);
        return r.status === 200 ? c : null;
    } catch { return null; }
}

// "~/x" -> home folder
const expand = (p: string) => (p.startsWith("~/") || p === "~" ? join(homedir(), p.slice(1)) : p);

// What to start: the path from the settings; on Linux/Mac a Windows path (or nothing) means the installed
// launcher made by install_linux.sh, which also puts the Python environment first in PATH.
function resolveExe(exe: string): string {
    const given = expand((exe ?? "").trim());
    if (process.platform === "win32") return given;
    if (given && !/\.exe$/i.test(given) && existsSync(given)) return given;
    for (const c of [join(homedir(), ".local", "share", "ps4savetool", "PS4SaveTool.sh"), join(homedir(), ".local", "share", "ps4savetool", "PS4SaveTool")]) {
        if (existsSync(c)) return c;
    }
    return given;
}

function startupNote(): string {
    for (const dir of dataDirs()) {
        for (const f of ["serve_error.txt", "serve.log"]) {
            try {
                const t = readFileSync(join(dir, f), "utf8").trim();
                if (t) return ` (${f}: ${t.split("\n").slice(-6).join(" | ").slice(0, 600)})`;
            } catch { /* not there */ }
        }
    }
    return "";
}

async function ensureRunning(exeIn: string): Promise<{ c?: Conn; error?: string; }> {
    let c = await alive();
    if (c) return { c };
    const exe = resolveExe(exeIn);
    if (!exe || !existsSync(exe)) {
        return { error: process.platform === "win32"
            ? "tool is not running and the exe path is wrong"
            : `tool is not running and the launcher was not found (${exe || "no path set"}). Set the path in the plugin settings to PS4SaveTool.sh (normally ~/.local/share/ps4savetool/PS4SaveTool.sh)` };
    }
    if (process.platform !== "win32") {
        try { accessSync(exe, fsc.X_OK); } catch { return { error: `${exe} is not executable. Run: chmod +x "${exe}"` }; }
    }
    // --serve = no window: the tool only runs its local API in the background
    let spawnError = "";
    const child = spawn(exe, ["--serve"], { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", e => { spawnError = String(e?.message ?? e); }); // without this a failed start would crash Discord's main process
    child.unref();
    for (let i = 0; i < 120; i++) {
        await new Promise(r => setTimeout(r, 500));
        c = await alive();
        if (c) return { c };
        if (spawnError) return { error: `could not start the tool: ${spawnError}` };
        // the launcher ended already and wrote an error: no point waiting a minute
        if (i >= 6 && i % 4 === 0 && startupNote().includes("serve_error.txt")) break;
    }
    return { error: `tool did not start${startupNote() || " (see serve_error.txt / serve.log in the PS4SaveTool data folder)"}` };
}

async function drop(c: Conn, session: string) {
    try { await call(c, "DELETE", `/api/session/${session}`, undefined, 5000); } catch { /* nothing to clean up */ }
}

// quick codes: the list step keeps its session so the apply step does not download everything again
let qcCache: { key: string; session: string; } | null = null;

async function fillSession(c: Conn, session: string, attachments: Attachment[]) {
    const links: string[] = [];
    for (const a of attachments) {
        if (CDN.test(a.url)) {
            const r = await fetch(a.url);
            if (!r.ok) throw new Error(`could not download ${a.name} (HTTP ${r.status})`);
            const bytes = Buffer.from(await r.arrayBuffer());
            if (bytes.length > MAX_FILE) throw new Error(`${a.name} is too big`);
            const up = await json(c, "PUT", `/api/session/${session}/files/${encodeURIComponent(a.name)}`, bytes);
            if (!up.ok) throw new Error(up.error || `could not give ${a.name} to the tool`);
        } else if (/^https?:\/\//.test(a.url)) {
            links.push(a.url);
        } else {
            throw new Error("that attachment is not on Discord's CDN");
        }
    }
    if (links.length) {
        const got = await json(c, "POST", `/api/session/${session}/fetch`, { url: links.join("\n") });
        if (!got.ok) throw new Error(got.error || "could not download the link");
    }
}

// ---- Google Drive (same OAuth refresh-token setup as the Kettu plugin)
async function driveToken(gd: Drive) {
    const form = new URLSearchParams({
        client_id: gd.clientId, client_secret: gd.clientSecret, refresh_token: gd.refreshToken, grant_type: "refresh_token"
    });
    const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString()
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) {
        // what was actually sent (shortened), so a wrong or cut-off paste is easy to spot
        const seen = `id ${gd.clientId.length} chars "${gd.clientId.slice(0, 6)}…${gd.clientId.slice(-12)}", `
            + `secret ${gd.clientSecret.length} chars "${gd.clientSecret.slice(0, 6)}", `
            + `token ${gd.refreshToken.length} chars "${gd.refreshToken.slice(0, 3)}"`;
        throw new Error(`Google sign-in failed: ${j.error || "HTTP " + res.status}: ${j.error_description || ""} (${seen}; expected id ~72 chars ending apps.googleusercontent.com, secret ~35 chars GOCSPX-, token ~100 chars 1//)`);
    }
    return j.access_token as string;
}

async function uploadToDrive(gd: Drive, data: Buffer, name: string) {
    const auth = { Authorization: "Bearer " + await driveToken(gd) };
    const up = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=media&fields=id", {
        method: "POST", headers: { ...auth, "Content-Type": "application/zip" }, body: data
    });
    const uj: any = await up.json().catch(() => ({}));
    if (!up.ok || !uj.id) throw new Error(`Drive upload failed: HTTP ${up.status} ${JSON.stringify(uj).slice(0, 150)}`);
    const q = gd.folderId ? `&addParents=${encodeURIComponent(gd.folderId)}&removeParents=root` : "";
    const nr = await fetch(`https://www.googleapis.com/drive/v3/files/${uj.id}?fields=id${q}`, {
        method: "PATCH", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ name })
    });
    if (!nr.ok) throw new Error(`Drive rename/move failed: HTTP ${nr.status}`);
    const pr = await fetch(`https://www.googleapis.com/drive/v3/files/${uj.id}/permissions`, {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ role: "reader", type: "anyone" })
    });
    if (!pr.ok) throw new Error(`Drive sharing failed: HTTP ${pr.status}`);
    return `https://drive.google.com/file/d/${uj.id}/view?usp=sharing`;
}

const OPS: Record<string, string> = { qc: "qc_apply", info: "sfo" };

export async function runOp(_: IpcMainInvokeEvent, exe: string, op: string, attachments: Attachment[], opts: Opts, maxBytes: number, _npsso = "", gd: Drive | null = null) {
    let c: Conn | undefined;
    let session = "";
    try {
        const st = await ensureRunning(exe);
        if (!st.c) return { ok: false, error: st.error };
        c = st.c;

        const key = JSON.stringify(attachments.map(a => a.url));
        const cached = qcCache && qcCache.key === key ? qcCache.session : "";
        if (qcCache && !(op === "qc" && cached)) {
            await drop(c, qcCache.session);
            qcCache = null;
        }

        if (op === "qc" && cached) {
            session = cached;
            qcCache = null;
        } else {
            const s = await json(c, "POST", "/api/session", {});
            if (!s.ok) return { ok: false, error: s.error || "could not open a session" };
            session = s.session;
            await fillSession(c, session, attachments);
        }

        if (op === "qc_list") {
            const ch = await json(c, "POST", `/api/session/${session}/cheats`, {});
            if (!ch.ok) throw new Error(ch.error || "could not read the quick codes");
            const saves = (ch.saves ?? []).filter((s: any) => Array.isArray(s.cheats) && s.cheats.length).map((s: any) => ({
                key: String(s.index),
                save: s.name,
                game: s.game || s.title_id || s.name,
                titleId: s.title_id || "",
                cheats: s.cheats.map((x: any) => ({ id: x.id, name: x.group && x.group !== "General" ? `${x.group}: ${x.name}` : x.name }))
            }));
            qcCache = { key, session };
            session = "";
            return { ok: true, info: { saves } };
        }

        const params: Record<string, unknown> = { op: OPS[op] ?? op };
        if (opts.account) params.who = opts.account;
        if (opts.title) params.title_id = opts.title;
        if (opts.maintitle) params.maintitle = opts.maintitle;
        if (opts.subtitle) params.subtitle = opts.subtitle;
        if (op === "info") params.clip_only = true;
        if (op === "qc") {
            const sel: Record<string, string[]> = {};
            for (const k of JSON.parse(opts.selection || "[]") as string[]) {
                const [save, id] = k.split("\u0001");
                (sel[save] ??= []).push(id);
            }
            params.selection = sel;
        }
        if (op === "picture") {
            const file = opts.localFiles?.[0];
            if (!file) throw new Error("no picture picked");
            const name = basename(file);
            const up = await json(c, "PUT", `/api/session/${session}/aux/${encodeURIComponent(name)}`, await readFile(file));
            if (!up.ok) throw new Error(up.error || "could not give the picture to the tool");
            params.picture = name;
        }

        const res = await json(c, "POST", `/api/session/${session}/run`, params);
        if (!res.ok) return { ok: false, error: res.error ?? "failed", log: res.log };
        if (op === "info") return { ok: true, clip: res.clip ?? "" };
        if (!res.download) return res;

        const f = await call(c, "GET", res.download);
        if (f.status !== 200) return { ok: false, error: "result expired" };
        const name = String(res.zip || "result.zip").replace(/[^\w.\- ]/g, "_");
        const out = { ...res, name, size: f.data.length };
        if (f.data.length <= maxBytes) return { ...out, bytes: f.data };

        if (gd && gd.clientId && gd.clientSecret && gd.refreshToken) {
            try {
                return { ...out, link: await uploadToDrive(gd, f.data, name) };
            } catch (e: any) {
                const dir = join(homedir(), "Downloads");
                await mkdir(dir, { recursive: true });
                const path = join(dir, name);
                await writeFile(path, f.data);
                return { ok: false, error: `${e?.message ?? e} | saved to ${path}` };
            }
        }
        const dir = join(homedir(), "Downloads");
        await mkdir(dir, { recursive: true });
        const path = join(dir, name);
        await writeFile(path, f.data);
        return { ...out, path };
    } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
    } finally {
        if (c && session) await drop(c, session);
    }
}

export async function lookupHex(_: IpcMainInvokeEvent, exe: string, name: string, _npsso = "") {
    try {
        const st = await ensureRunning(exe);
        if (!st.c) return { ok: false, error: st.error };
        const r = await json(st.c, "POST", "/api/lookup", { who: name }, 60 * 1000);
        if (!r.ok) return { ok: false, error: r.error ?? "failed" };
        return { ok: true, hex: r.account_id, name: r.name || name };
    } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
    }
}

// the PC tool has no profile list in its API, so the account picker is just the typed box
export async function getProfiles(_: IpcMainInvokeEvent, _exe: string) {
    return { ok: true, profiles: [] };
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
