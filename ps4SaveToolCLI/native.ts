/*
 * PS4SaveToolCLI (native side, runs in Discord's main process).
 * Downloads the attachments of a message into a fixed temp folder, runs ps4cli.py on them, keeps the result zip
 * in memory only, and deletes every file it created as soon as the job is over.
 * Nothing is sent to Discord from here: the renderer asks for the bytes (right away with autoSend, or when you click "send").
 */

import type { IpcMainInvokeEvent } from "electron";
import { spawn } from "child_process";
import { existsSync } from "fs";
import { mkdir, readFile, rm, writeFile } from "fs/promises";
import { homedir, tmpdir } from "os";
import { basename, join } from "path";

interface Att { name: string; url: string; }
interface Job {
    id: string;
    python: string;
    cli: string;
    args: string[];          // ps4cli arguments after "OP", e.g. ["--who", "name"]
    op: string;
    attachments: Att[];
    npsso: string;
    maxDownloadMB: number;
}

const CDN = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//;
const ROOT = join(tmpdir(), "ps4savetool_cli");      // same fixed folders ps4cli.py uses
const DL = join(ROOT, "donor");                      // downloaded saves
const OUT = join(ROOT, "final");                     // ps4cli leaves the result zip here

interface Held { bytes: Buffer; name: string; timer: ReturnType<typeof setTimeout>; }
const held = new Map<string, Held>();

// ps4cli uses one fixed work folder, so jobs run one after another
let chain: Promise<unknown> = Promise.resolve();

async function wipe() {
    await rm(ROOT, { recursive: true, force: true }).catch(() => { });
}

function run(python: string, argv: string[], npsso: string): Promise<{ code: number; out: string; }> {
    return new Promise(resolve => {
        const env = { ...process.env, PYTHONIOENCODING: "utf-8" } as NodeJS.ProcessEnv;
        if (npsso) env.PS4ST_NPSSO = npsso;
        let out = "";
        let p;
        try {
            p = spawn(python, argv, { env, windowsHide: true });
        } catch (e: any) {
            return resolve({ code: -1, out: String(e?.message ?? e) });
        }
        p.stdout.on("data", d => { out += d; });
        p.stderr.on("data", d => { out += d; });
        p.on("error", e => resolve({ code: -1, out: `could not start "${python}": ${e.message}` }));
        p.on("close", code => resolve({ code: code ?? -1, out }));
    });
}

async function job(j: Job) {
    const python = (j.python || "").trim() || (process.platform === "win32" ? "python" : "python3");
    let cli = (j.cli || "").trim();
    if (cli === "~" || cli.startsWith("~/")) cli = join(homedir(), cli.slice(1));
    if (!cli || !existsSync(cli)) return { ok: false, error: "ps4cli.py not found. Set its path in the plugin settings." };

    await wipe();
    try {
        await mkdir(DL, { recursive: true });
        await mkdir(OUT, { recursive: true });
                let total = 0;
        for (const [i, a] of j.attachments.entries()) {
            if (!CDN.test(a.url)) return { ok: false, error: "an attachment is not on Discord's CDN" };
            const r = await fetch(a.url);
            if (!r.ok) return { ok: false, error: `could not download ${a.name} (HTTP ${r.status})` };
            const bytes = Buffer.from(await r.arrayBuffer());
            total += bytes.length;
            if (total > j.maxDownloadMB * 1048576) return { ok: false, error: `attachments are bigger than ${j.maxDownloadMB} MB` };
            const safe = basename(a.name).replace(/[\\/:*?"<>|]/g, "_") || "file";
            let path = join(DL, safe);
            if (existsSync(path)) path = join(DL, `${i}_${safe}`);
            await writeFile(path, bytes);
        }

        const outZip = join(OUT, "result.zip");
        // no input paths: ps4cli takes what is in donor and leaves the zip in final
        const res = await run(python, [cli, j.op, "--keep-final", ...j.args], j.npsso);
        const lines = res.out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (res.code !== 0 || !existsSync(outZip)) {
            const why = lines.filter(l => !/^(Temporary files deleted|Donor and work)/.test(l)).slice(-3).join(" | ");
            return { ok: false, error: why || `ps4cli exited with code ${res.code}` };
        }
        const bytes = await readFile(outZip);
        const name = `${j.op}_${j.id}.zip`;
        const old = held.get(j.id);
        if (old) clearTimeout(old.timer);
        held.set(j.id, { bytes, name, timer: setTimeout(() => held.delete(j.id), 30 * 60 * 1000) });
        const summary = lines.filter(l => !/^(Result:|Temporary files deleted|Donor and work)/.test(l)).slice(-1)[0] ?? "Done";
        return { ok: true, summary, size: bytes.length, name };
    } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
    } finally {
        await wipe();      // the downloaded saves and the result file are gone from the disk here
    }
}

export function processJob(_: IpcMainInvokeEvent, j: Job) {
    const next = chain.then(() => job(j), () => job(j));
    chain = next.catch(() => { });
    return next;
}

// the renderer calls this when you click "send"; the bytes stay in memory until then (30 minutes at most)
export async function takeResult(_: IpcMainInvokeEvent, id: string) {
    const h = held.get(id);
    if (!h) return { ok: false, error: "the result expired, run it again" };
    return { ok: true, bytes: h.bytes, name: h.name };
}

export async function discardResult(_: IpcMainInvokeEvent, id: string) {
    const h = held.get(id);
    if (h) clearTimeout(h.timer);
    held.delete(id);
}

export async function saveToDownloads(_: IpcMainInvokeEvent, id: string) {
    const h = held.get(id);
    if (!h) return { ok: false, error: "the result expired, run it again" };
    const dir = join(homedir(), "Downloads");
    await mkdir(dir, { recursive: true });
    const path = join(dir, h.name);
    await writeFile(path, h.bytes);
    return { ok: true, path };
}
