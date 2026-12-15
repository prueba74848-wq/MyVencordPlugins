import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { ChannelStore, Menu, RestAPI } from "@webpack/common";

const Native = VencordNative.pluginHelpers.ForumMigrator as PluginNative<typeof import("./native")>;

const settings = definePluginSettings({
    sourceDir: {
        type: OptionType.STRING, description: "Archived source forum folder (inside Documents/ForumArchive)",
        default: "HTOS-1130158543237030049/save-repository-1164334663599394907",
    },
    maxUploadMB: { type: OptionType.NUMBER, description: "Largest file you can upload in the destination server (MB)", default: 10 },
    maxChars: { type: OptionType.NUMBER, description: "Max characters per message (2000, or 4000 with Nitro)", default: 2000 },
    delaySeconds: { type: OptionType.NUMBER, description: "Pause between messages (seconds)", default: 4 },
    linksCountAsSave: { type: OptionType.BOOLEAN, description: "Count an external link (Mega, Drive...) written by the author as a save, so link-only posts are still migrated", default: true },
    limitGroups: { type: OptionType.NUMBER, description: "Run only this many games (0 = all). Use 1 to test.", default: 0 },
    tagId: { type: OptionType.STRING, description: "Forum tag ID to apply to new posts (only if the destination forum requires a tag)", default: "" },
});

const PLAN = "_migration/plan.json";
const PLAN_MD = "_migration/plan.md";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const safe = (x: any) => String(x ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 80) || "file";
let running = false, cancel = false, toastTimer: any;

function toast(message: string, kind: "info" | "ok" | "err" = "info") {
    console.log("[ForumMigrator]", message);
    let el = document.getElementById("forum-migrator-toast");
    if (!el) {
        el = document.createElement("div");
        el.id = "forum-migrator-toast";
        Object.assign(el.style, {
            position: "fixed", bottom: "24px", right: "24px", zIndex: "99999", maxWidth: "440px",
            padding: "12px 16px", borderRadius: "8px", background: "#1e1f22", color: "#fff",
            font: "14px sans-serif", boxShadow: "0 4px 14px rgba(0,0,0,.5)", whiteSpace: "pre-wrap", pointerEvents: "none",
        });
        document.body.appendChild(el);
    }
    el.style.borderLeft = `4px solid ${kind === "err" ? "#f23f43" : kind === "ok" ? "#23a559" : "#5865f2"}`;
    el.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el?.remove(), 12000);
}

async function call(method: "get" | "post", url: string, data?: any) {
    for (let i = 0; i < 8; i++) {
        try {
            const r = method === "get" ? await RestAPI.get({ url, query: data }) : await RestAPI.post({ url, body: data });
            return r.body;
        } catch (e: any) {
            const ra = e?.body?.retry_after ?? (e?.status === 429 ? 2 : null);
            if (ra != null) { await sleep(ra * 1000 + 300); continue; }
            throw new Error(`${method.toUpperCase()} ${url} -> ${e?.status ?? ""} ${e?.body?.message ?? e?.message ?? ""} (code ${e?.body?.code ?? "?"})`);
        }
    }
    throw new Error("Rate limited too many times");
}

// ---------- title cleaning / matching ----------
const NOISE = [
    /\bmodded\b/g, /\bstarter\b/g, /\bplatinum\b/g, /\bcomplete\b(?=.*\bsave)/g, /\btrophy\b/g, /\btrophies\b/g,
    /\bsave\s*sets?\b/g, /\bsaves?\b/g, /\bmax level\b/g, /\b100%?\b/g, /\boffline\b/g, /\bautopop\b/g,
    /\bps[45]\b/g, /\bcusa\s*\d+\b/g, /\bppsa\s*\d+\b/g, /\bversion\s*[\d.]+\b/g, /\bv\d+(\.\d+)+\b/g,
    /\bby\s+\w+\b/g, /\ball dlc\b/g, /\bno dlc needed\b/g, /\bdlc\b/g,
];
const REGION = /(^|\s)(eu|us|usa|jp|ntsc|pal|asia|eur)(\s*(?:&|\+|and|,|\/)?\s*(?:eu|us|usa|jp))*(?=\s|$)/gi;

function stripTags(name: string) {
    return name
        .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")  // [US] (EU) [SA-CUSA16579] (no dlc needed)
        .replace(/_/g, " ");
}
function cleanTitle(name: string) {
    let s = stripTags(name);
    s = s.replace(REGION, " ");
    for (const n of NOISE) s = s.replace(new RegExp(n.source, "gi"), " ");
    s = s.replace(/["“”]/g, "").replace(/\s{2,}/g, " ").replace(/^[\s&+,\/|:–—-]+|[\s&+,\/|:–—-]+$/g, "").trim();
    return s || name.trim();
}
function keyOf(name: string) {
    return cleanTitle(name).toLowerCase()
        .normalize("NFD").replace(/[̀-ͯ]/g, "")
        .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim()
        .replace(/^the /, "").replace(/(\s+the)?\s+(definitive|complete|gold|goty|remastered|remaster)\s+edition$/, "")
        .replace(/ +/g, " ");
}
function prettyName(names: string[]) {
    const cleaned = names.map(cleanTitle);
    const mixed = cleaned.filter(n => n !== n.toLowerCase() && n !== n.toUpperCase());
    const pool = mixed.length ? mixed : cleaned;
    return pool.sort((a, b) => a.length - b.length)[0].slice(0, 100);
}

// ---------- discord helpers ----------
async function listThreads(channelId: string) {
    const map = new Map<string, any>();
    let offset = 0;
    for (; ;) {
        const b = await call("get", `/channels/${channelId}/threads/search`, {
            sort_by: "creation_time", sort_order: "desc", limit: 25, tag_setting: "match_some", offset
        });
        const ts: any[] = b.threads ?? [];
        ts.forEach(t => map.set(t.id, t));
        offset += ts.length;
        await sleep(250);
        if (!b.has_more || !ts.length) break;
    }
    try {
        let before: string | undefined;
        for (; ;) {
            const b = await call("get", `/channels/${channelId}/threads/archived/public`, { limit: 100, ...(before ? { before } : {}) });
            const ts: any[] = b.threads ?? [];
            ts.forEach(t => map.set(t.id, t));
            await sleep(250);
            if (!b.has_more || !ts.length) break;
            before = ts[ts.length - 1].thread_metadata?.archive_timestamp;
            if (!before) break;
        }
    } catch { /* ignore */ }
    return [...map.values()];
}

// ---------- plan ----------
async function buildPlan(dest: any) {
    if (running) return;
    running = true; cancel = false;
    try {
        toast("Reading source archive…");
        const idx = JSON.parse(await Native.readText(`${settings.store.sourceDir}/index.json`));
        const posts: any[] = idx.posts;
        toast(`Source: ${posts.length} posts. Reading destination forum…`);
        const destThreads = await listThreads(dest.id);

        const groups = new Map<string, any>();
        for (const p of posts) {
            const k = keyOf(p.name);
            const g = groups.get(k) ?? { key: k, names: [], sources: [] };
            g.names.push(p.name);
            g.sources.push({ id: p.id, name: p.name, dir: p.dir, created: p.created ?? "" });
            groups.set(k, g);
        }
        const destByKey = new Map<string, any>();
        for (const t of destThreads) destByKey.set(keyOf(t.name), t);

        const keys = [...groups.keys()];
        const destKeys = [...destByKey.keys()];
        const related = (a: string, b: string) => a !== b && (a.startsWith(b + " ") || b.startsWith(a + " "));

        const out: any[] = [];
        for (const g of groups.values()) {
            g.sources.sort((a: any, b: any) => a.created.localeCompare(b.created));
            const dt = destByKey.get(g.key);
            const hints = [
                ...keys.filter(k => related(k, g.key)).map(k => `source group "${groups.get(k).names[0]}"`),
                ...(dt ? [] : destKeys.filter(k => related(k, g.key)).map(k => `destination post "${destByKey.get(k).name}" (${destByKey.get(k).id})`)),
            ];
            out.push({
                game: prettyName(g.names),
                target: dt ? dt.id : "new",
                target_name: dt?.name ?? null,
                status: "pending",
                thread_id: dt ? dt.id : null,
                maybe_same_as: hints,
                sources: g.sources.map((s: any) => ({ ...s, done: false })),
            });
        }
        out.sort((a, b) => a.game.localeCompare(b.game));

        await Native.writeText(PLAN, JSON.stringify({
            dest_channel: dest.id, built_at: new Date().toISOString(), source_dir: settings.store.sourceDir, groups: out,
        }, null, 2));

        const md = [`# Migration plan: ${posts.length} source posts → ${out.length} games\n`];
        const existing = out.filter(g => g.target !== "new").length;
        md.push(`${existing} games already have a post in the destination, ${out.length - existing} will get a new post.\n`);
        for (const g of out) {
            md.push(`## ${g.game}  —  ${g.target === "new" ? "NEW post" : `existing post "${g.target_name}" (${g.target})`}`);
            for (const s of g.sources) md.push(`- ${s.name}`);
            for (const h of g.maybe_same_as) md.push(`- ⚠ maybe the same game as ${h}`);
            md.push("");
        }
        await Native.writeText(PLAN_MD, md.join("\n"));
        toast(`Plan ready: ${posts.length} posts → ${out.length} games (${existing} into existing posts).\nReview Documents/ForumArchive/_migration/plan.md and edit plan.json if needed.`, "ok");
    } catch (e: any) {
        console.error("[ForumMigrator]", e);
        toast("Plan failed: " + (e?.message ?? e), "err");
    } finally { running = false; }
}

// ---------- posting ----------
const sanitize = (m: any) => {
    let c: string = m.content ?? "";
    for (const u of m.mentions ?? []) {
        const n = "@" + (u.global_name || u.username);
        c = c.split(`<@${u.id}>`).join(n).split(`<@!${u.id}>`).join(n);
    }
    return c.replace(/<@&\d+>/g, "@role").replace(/@everyone/g, "@​everyone").replace(/@here/g, "@​here");
};

function chunkText(text: string, max: number) {
    const out: string[] = [];
    while (text.length > max) {
        let cut = text.lastIndexOf("\n", max);
        if (cut < max / 2) cut = text.lastIndexOf(" ", max);
        if (cut < max / 2) cut = max;
        out.push(text.slice(0, cut));
        text = text.slice(cut).replace(/^\s+/, "");
    }
    if (text.length) out.push(text);
    return out;
}

async function uploadFiles(channelId: string, files: { path: string; filename: string; size: number }[]) {
    if (!files.length) return [];
    const r = await call("post", `/channels/${channelId}/attachments`, {
        files: files.map((f, i) => ({ filename: f.filename, file_size: f.size, id: String(i) })),
    });
    const atts: any[] = r.attachments;
    const result: any[] = [];
    for (let i = 0; i < files.length; i++) {
        await Native.putFile(files[i].path, atts[i].upload_url);
        result.push({ id: String(i), filename: files[i].filename, uploaded_filename: atts[i].upload_filename });
    }
    return result;
}

// Builds the list of messages (text + files) that represent one source post.
async function buildMessages(src: any, withCover: boolean) {
    const post = JSON.parse(await Native.readText(`${src.dir}/post.json`));
    const t = post.thread;
    const isImg = (a: any) => /^image\//.test(a.content_type ?? "");
    // A few archived posts are missing the message the post was created with (it holds the cover). Fetch it live.
    let allMsgs: any[] = post.messages;
    if (!allMsgs.some((m: any) => m.id === t.id)) {
        try {
            const st = await call("get", `/channels/${t.id}/messages/${t.id}`);
            const keep: any[] = [];
            for (const a of st.attachments ?? []) {
                if (isImg(a) && !withCover) continue;
                try {
                    const rel = `_migration/covers/${t.id}_${safe(a.filename)}`;
                    await Native.download(rel, a.url);
                    keep.push({ ...a, _abs: rel });
                } catch { /* skip this file */ }
            }
            st.attachments = keep;
            allMsgs = [st, ...allMsgs];
            console.log("[ForumMigrator] fetched missing starter message for", src.name, keep.length, "files");
        } catch (e) { console.warn("[ForumMigrator] could not fetch starter message for", src.name, e); }
    }
    // Keep the author's messages, plus other people's replies only if they carry a file that isn't just an image/video.
    const isSave = (a: any) => !/^(image|video)\//.test(a.content_type ?? "");
    const isOwner = (m: any) => m.author?.id === t.owner_id;
    const msgs: any[] = allMsgs.filter((m: any) => isOwner(m) || (m.attachments ?? []).some(isSave));
    const maxBytes = (Number(settings.store.maxUploadMB) || 10) * 1_000_000; // decimal MB: safer than MiB
    const maxChars = Number(settings.store.maxChars) || 2000;
    const isImage = (a: any) => /^image\//.test(a.content_type ?? "");
    let coverTaken = false;
    const header = `## ${src.name}`; // original title only (keeps region tags); no author or date

    const out: { content: string; files: any[] }[] = [];
    const skipped: string[] = [];
    let first = true;
    for (const m of msgs) {
        const owner = isOwner(m);
        let text = sanitize(m);
        const files: any[] = [];
        // Images: only the cover (first image of the message the post was created with), and only when this source creates the thread.
        const wanted = (m.attachments ?? []).filter((a: any) => {
            if (isImage(a)) {
                if (withCover && !coverTaken && m.id === t.id) { coverTaken = true; return true; }
                return false;
            }
            return owner || isSave(a);
        }).sort((a: any, b: any) => Number(isImage(b)) - Number(isImage(a))); // cover first
        for (const a of wanted) {
            const path = a._abs ?? (a.local_path ? `${src.dir}/${a.local_path}` : null);
            const size = path ? await Native.fileSize(path) : -1;
            if (path && size >= 0 && size <= maxBytes) files.push({ path, filename: a.filename, size, save: !/^(image|video)\//.test(a.content_type ?? "") });
            else {
                skipped.push(a.filename);
                text += `\n⚠ File not uploaded (${size > maxBytes ? `${(size / 1048576).toFixed(1)} MB, over the limit` : "not downloaded"}): ${a.filename}`;
            }
        }
        if (first) { text = header + (text ? "\n\n" + text : ""); first = false; }
        if (!text.trim() && !files.length) continue;
        const chunks = chunkText(text, maxChars);
        if (!chunks.length) chunks.push("​");
        chunks.forEach((c, i) => out.push({ content: c, files: i === 0 ? files.splice(0, 10) : [] }));
        while (files.length) out.push({ content: "​", files: files.splice(0, 10) });
    }
    if (first) out.push({ content: header, files: [] });
    // A new thread is created by its first message. Put the first save file in that same message, so a failed
    // upload can never leave behind a post that has a cover but no save.
    if (withCover) {
        const k = out.findIndex(m => m.files.some((f: any) => f.save));
        if (k > 0) {
            const a = out[0], b = out[k];
            const text = [a.content, b.content].filter(c => c && c !== "\u200b").join("\n\n");
            const files = [...a.files, ...b.files];
            if (text.length <= maxChars && files.length <= 10) { out.splice(k, 1); out[0] = { content: text || "\u200b", files }; }
        }
    }
    const hasLink = msgs.some((m: any) => isOwner(m) && /https?:\/\/(?!(?:cdn|media)\.discordapp\.(?:com|net)\b)\S+/i.test(m.content ?? ""));
    return { out, skipped, hasLink };
}

async function savePlan(plan: any) { await Native.writeText(PLAN, JSON.stringify(plan, null, 2)); }

async function runPlan(dest: any) {
    if (running) return;
    running = true; cancel = false;
    try {
        const plan = JSON.parse(await Native.readText(PLAN));
        if (plan.dest_channel !== dest.id) throw new Error("plan.json was built for a different destination forum");
        const delay = (Number(settings.store.delaySeconds) || 4) * 1000;
        const limit = Number(settings.store.limitGroups) || 0;
        const todo = plan.groups.filter((g: any) => !["done", "skipped"].includes(g.status));
        const batch = limit ? todo.slice(0, limit) : todo;
        let doneGames = 0, doneSources = 0, skippedGames = 0, skippedSources = 0;

        for (const g of batch) {
            if (cancel) break;
            // Never post something without a save file: check every source first and skip the ones that have none
            // (a "save file" is any attachment that is not an image/video and fits the upload limit).
            for (const src of g.sources) {
                if (src.done || src.has_save !== undefined) continue;
                toast(`Checking: ${src.name}`);
                const b = await buildMessages(src, true);
                src.has_save = b.out.some(m => m.files.some((f: any) => f.save)) || (!!settings.store.linksCountAsSave && b.hasLink);
                if (!src.has_save) {
                    src.done = true; skippedSources++;
                    src.skipped_reason = b.skipped.length
                        ? `save file(s) not uploadable (over the ${settings.store.maxUploadMB} MB limit or not downloaded): ${b.skipped.join(", ")}`
                        : "no save file and no link";
                }
            }
            await savePlan(plan);
            for (const src of g.sources) {
                if (cancel) break;
                if (src.done) continue;
                toast(`Posting ${doneGames + 1}/${batch.length}: ${g.game}\n(${src.name})`);
                if (src.with_cover === undefined) { // decided once, so resuming a half-posted source stays consistent
                    src.with_cover = !g.thread_id && !g.cover_given;
                    if (src.with_cover) g.cover_given = true;
                }
                const { out, skipped } = await buildMessages(src, src.with_cover);
                for (let i = src.sent ?? 0; i < out.length; i++) {
                    if (cancel) break;
                    const m = out[i];
                    if (g.thread_id) {
                        const atts = await uploadFiles(g.thread_id, m.files);
                        await call("post", `/channels/${g.thread_id}/messages`, { content: m.content, attachments: atts, tts: false, flags: 0 });
                    } else {
                        const atts = await uploadFiles(dest.id, m.files);
                        const th = await call("post", `/channels/${dest.id}/threads`, {
                            name: g.game, auto_archive_duration: 10080,
                            ...(settings.store.tagId ? { applied_tags: [settings.store.tagId] } : {}),
                            message: { content: m.content, attachments: atts },
                        });
                        g.thread_id = th.id;
                        await savePlan(plan); // never lose the new thread's id
                    }
                    src.sent = i + 1;
                    await savePlan(plan);
                    await sleep(delay);
                }
                if ((src.sent ?? 0) < out.length) break; // stopped mid-source: re-run continues from the next message
                src.done = true;
                if (skipped.length) src.skipped_files = skipped;
                doneSources++;
                await savePlan(plan);
            }
            if (g.sources.every((s: any) => s.done)) {
                if (g.sources.some((s: any) => s.has_save)) { g.status = "done"; doneGames++; }
                else { g.status = "skipped"; skippedGames++; }
                await savePlan(plan);
            }
        }
        const lines = ["# Posts NOT migrated (no save file could be uploaded)\n"];
        for (const g of plan.groups) for (const sx of g.sources) if (sx.skipped_reason) lines.push(`- **${sx.name}** (game: ${g.game}) — ${sx.skipped_reason}`);
        await Native.writeText("_migration/skipped.md", lines.join("\n"));
        const left = plan.groups.filter((g: any) => !["done", "skipped"].includes(g.status)).length;
        toast(`${cancel ? "Stopped" : "Finished this run"}: ${doneGames} games (${doneSources} source posts) posted. ${skippedSources} source posts skipped because they have no save file (${skippedGames} whole games; list in _migration/skipped.md). ${left} games left.`, "ok");
    } catch (e: any) {
        console.error("[ForumMigrator]", e);
        toast("Migration failed: " + (e?.message ?? e) + "\nProgress is saved; running again continues.", "err");
    } finally { running = false; }
}

export default definePlugin({
    name: "ForumMigrator",
    description: "Copies archived forum posts into another forum, one post per game, merging into existing posts (uses your ForumArchiver archive)",
    authors: [{ name: "prueba74848-wq", id: 0n }],
    settings,
    contextMenus: {
        "channel-context"(children, { channel }: any) {
            if (!channel || ![15, 16].includes(channel.type)) return;
            const ch = () => ChannelStore.getChannel(channel.id);
            children.push(
                <Menu.MenuItem id="forum-migrator" label="Forum migration (this is the DESTINATION)">
                    <Menu.MenuItem id="fm-plan" label="1. Build plan" action={() => buildPlan(ch())} />
                    <Menu.MenuItem id="fm-run" label="2. Run plan / continue" action={() => runPlan(ch())} />
                    <Menu.MenuItem id="fm-stop" label="Stop" action={() => { cancel = true; }} />
                </Menu.MenuItem>
            );
        },
    },
});
