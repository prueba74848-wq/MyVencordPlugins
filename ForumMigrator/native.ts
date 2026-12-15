import { app, IpcMainInvokeEvent } from "electron";
import { mkdir, readFile, stat, writeFile } from "fs/promises";
import { dirname, join, resolve, sep } from "path";

// Same base folder as ForumArchiver: Documents/ForumArchive
const root = () => join(app.getPath("documents"), "ForumArchive");

function target(rel: string) {
    const base = root();
    const full = resolve(base, rel);
    if (!full.startsWith(base + sep)) throw new Error("Bad path");
    return full;
}

export async function readText(_: IpcMainInvokeEvent, rel: string) {
    return readFile(target(rel), "utf8");
}

export async function writeText(_: IpcMainInvokeEvent, rel: string, data: string) {
    const full = target(rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data, "utf8");
    return full;
}

export async function fileSize(_: IpcMainInvokeEvent, rel: string) {
    try { return (await stat(target(rel))).size; } catch { return -1; }
}

// Saves a file from a URL under Documents/ForumArchive (used for starter messages missing from the archive).
export async function download(_: IpcMainInvokeEvent, rel: string, url: string) {
    const res = await fetch(url);
    if (!res.ok) throw new Error("Download HTTP " + res.status);
    const full = target(rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, Buffer.from(await res.arrayBuffer()));
    return true;
}

// Second step of Discord's own upload flow: PUT the bytes to the signed upload URL.
export async function putFile(_: IpcMainInvokeEvent, rel: string, url: string) {
    const buf = await readFile(target(rel));
    const res = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: buf });
    if (!res.ok) throw new Error("Upload HTTP " + res.status);
    return true;
}
