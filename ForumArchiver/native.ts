import { app, IpcMainInvokeEvent, shell } from "electron";
import { mkdir, writeFile } from "fs/promises";
import { dirname, join, resolve, sep } from "path";

const root = () => join(app.getPath("documents"), "ForumArchive");

function target(rel: string) {
    const base = root();
    const full = resolve(base, rel);
    if (!full.startsWith(base + sep)) throw new Error("Bad path");
    return full;
}

export async function write(_: IpcMainInvokeEvent, rel: string, data: string) {
    const full = target(rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data, "utf8");
    return full;
}

// Downloads in the main process (no CSP limits, no big buffers sent over IPC).
// Returns false if the file is over the size limit.
export async function download(_: IpcMainInvokeEvent, rel: string, url: string, maxBytes: number) {
    const res = await fetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const len = Number(res.headers.get("content-length") ?? 0);
    if (len > maxBytes) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) return false;
    const full = target(rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, buf);
    return true;
}

export async function openRoot() {
    await mkdir(root(), { recursive: true });
    return shell.openPath(root());
}
