import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { ChannelStore, GuildStore, Menu, RestAPI } from "@webpack/common";

const Native = VencordNative.pluginHelpers.ForumArchiver as PluginNative<typeof import("./native")>;

const settings = definePluginSettings({
    downloadFiles: { type: OptionType.BOOLEAN, description: "Download attachments", default: true },
    maxMB: { type: OptionType.NUMBER, description: "Max attachment size (MB)", default: 50 },
    skipUnchanged: { type: OptionType.BOOLEAN, description: "Skip posts with no new messages since last run", default: true },
});

const DONE_KEY = "ForumArchiver_done";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const safe = (s: any) => String(s ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ").replace(/[. ]+$/, "").trim().slice(0, 60) || "unnamed";
// Rough "which game is this" key: drops [tags], (tags), version numbers and punctuation.
const gameKey = (name: string) => name.toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\bv?\d+(\.\d+)+\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

let running = false;
let cancel = false;

// Own tiny toast so we don't depend on Vencord's changing internal exports.
const Toasts = { Type: { MESSAGE: 0, SUCCESS: 1, FAILURE: 2 } };
let toastTimer: any;
function toast(message: string, type = Toasts.Type.MESSAGE) {
    console.log("[ForumArchiver]", message);
    let el = document.getElementById("forum-archiver-toast");
    if (!el) {
        el = document.createElement("div");
        el.id = "forum-archiver-toast";
        Object.assign(el.style, {
            position: "fixed", bottom: "24px", right: "24px", zIndex: "99999", maxWidth: "440px",
            padding: "12px 16px", borderRadius: "8px", background: "#1e1f22", color: "#fff",
            font: "14px sans-serif", boxShadow: "0 4px 14px rgba(0,0,0,.5)", whiteSpace: "pre-wrap", pointerEvents: "none",
        });
        document.body.appendChild(el);
    }
    el.style.borderLeft = `4px solid ${type === Toasts.Type.FAILURE ? "#f23f43" : type === Toasts.Type.SUCCESS ? "#23a559" : "#5865f2"}`;
    el.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el?.remove(), 10000);
}

async function api(url: string, query?: Record<string, any>) {
    for (let i = 0; i < 8; i++) {
        try {
            const r = await RestAPI.get({ url, query });
            await sleep(250);
            return r.body;
        } catch (e: any) {
            const ra = e?.body?.retry_after ?? (e?.status === 429 ? 2 : null);
            if (ra != null) { await sleep(ra * 1000 + 300); continue; }
            throw e;
        }
    }
    throw new Error("Rate limited too many times");
}

async function listThreads(channelId: string) {
    const map = new Map<string, any>();
    let offset = 0;
    for (; ;) {
        if (cancel) break;
        const b = await api(`/channels/${channelId}/threads/search`, {
            sort_by: "creation_time", sort_order: "desc", limit: 25, tag_setting: "match_some", offset
        });
        const ts: any[] = b.threads ?? [];
        ts.forEach(t => map.set(t.id, t));
        offset += ts.length;
        if (!b.has_more || !ts.length) break;
    }
    try {
        let before: string | undefined;
        for (; ;) {
            if (cancel) break;
            const b = await api(`/channels/${channelId}/threads/archived/public`, { limit: 100, ...(before ? { before } : {}) });
            const ts: any[] = b.threads ?? [];
            ts.forEach(t => map.set(t.id, t));
            if (!b.has_more || !ts.length) break;
            before = ts[ts.length - 1].thread_metadata?.archive_timestamp;
            if (!before) break;
        }
    } catch { /* no permission for archived list: fine */ }
    return [...map.values()];
}

async function fetchAllMessages(threadId: string) {
    const all: any[] = [];
    let before: string | undefined;
    for (; ;) {
        if (cancel) break;
        const page: any[] = await api(`/channels/${threadId}/messages`, { limit: 100, ...(before ? { before } : {}) });
        if (!page?.length) break;
        all.push(...page);
        before = page[page.length - 1].id;
        if (page.length < 100) break;
    }
    return all.reverse();
}

function mdMessage(m: any) {
    let c: string = m.content ?? "";
    for (const u of m.mentions ?? []) {
        const n = "@" + (u.global_name || u.username);
        c = c.split(`<@${u.id}>`).join(n).split(`<@!${u.id}>`).join(n);
    }
    const name = m.author?.global_name || m.author?.username || "unknown";
    let s = `**${name}** (${m.author?.id}) — ${m.timestamp}${m.edited_timestamp ? " (edited)" : ""}  \n`;
    if (m.message_reference?.message_id) s += `> reply to message ${m.message_reference.message_id}\n`;
    if (c) s += c + "\n";
    for (const a of m.attachments ?? []) s += `- attachment: ${a.local_path ? `[${a.filename}](${a.local_path})` : `${a.filename} (${a.url})`}\n`;
    for (const e of m.embeds ?? []) s += `- embed: ${[e.title, e.url].filter(Boolean).join(" ")}\n`;
    for (const st of m.sticker_items ?? []) s += `- sticker: ${st.name} (${st.id})\n`;
    if (m.reactions?.length) s += `- reactions: ${m.reactions.map((r: any) => `${r.emoji.name}×${r.count}`).join(" ")}\n`;
    return s;
}

async function archive(channel: any) {
    if (running) return;
    running = true; cancel = false;
    try {
        const guild = GuildStore.getGuild(channel.guild_id);
        const root = `${safe(guild?.name)}-${channel.guild_id}/${safe(channel.name)}-${channel.id}`;
        const maxBytes = (Number(settings.store.maxMB) || 50) * 1024 * 1024;
        const done: Record<string, string> = (await DataStore.get(DONE_KEY)) ?? {};

        toast("Listing posts…");
        const threads = await listThreads(channel.id);
        toast(`Found ${threads.length} posts. Archiving…`);

        let saved = 0, skipped = 0, files = 0, failed = 0;
        const index: any[] = [];
        for (let i = 0; i < threads.length; i++) {
            if (cancel) break;
            const t = threads[i];
            const dir = `${root}/${safe(t.name)}-${t.id}`;
            index.push({
                id: t.id, name: t.name, game_key: gameKey(t.name), dir,
                created: t.thread_metadata?.create_timestamp, message_count: t.message_count,
                applied_tags: t.applied_tags, owner_id: t.owner_id,
            });
            if (settings.store.skipUnchanged && done[t.id] && done[t.id] === t.last_message_id) { skipped++; continue; }
            try {
                const msgs = await fetchAllMessages(t.id);
                if (cancel) break;
                if (settings.store.downloadFiles) {
                    for (const m of msgs) for (const a of m.attachments ?? []) {
                        try {
                            const rel = `files/${m.id}_${safe(a.filename)}`;
                            if (await Native.download(`${dir}/${rel}`, a.url, maxBytes)) { a.local_path = rel; files++; }
                        } catch { failed++; }
                    }
                }
                await Native.write(`${dir}/post.json`, JSON.stringify({ thread: t, messages: msgs }, null, 2));
                const head = `# ${t.name}\n\nPost ID: ${t.id}  \nCreated: ${t.thread_metadata?.create_timestamp ?? ""}  \nMessages: ${msgs.length}\n\n---\n\n`;
                await Native.write(`${dir}/post.md`, head + msgs.map(mdMessage).join("\n"));
                done[t.id] = t.last_message_id;
                saved++;
            } catch (e) { failed++; console.error("[ForumArchiver]", t.name, e); }
            if ((i + 1) % 10 === 0) toast(`Forum archive: ${i + 1}/${threads.length}`);
        }
        await DataStore.set(DONE_KEY, done);

        // Posts grouped by guessed game name, to help with merging later.
        const groups: Record<string, string[]> = {};
        for (const p of index) (groups[p.game_key] ??= []).push(p.id);
        const duplicates = Object.fromEntries(Object.entries(groups).filter(([, ids]) => ids.length > 1));
        await Native.write(`${root}/index.json`, JSON.stringify({
            channel: { id: channel.id, name: channel.name, guild: channel.guild_id },
            archived_at: new Date().toISOString(), posts: index, duplicate_game_groups: duplicates,
        }, null, 2));

        toast(`${cancel ? "Stopped" : "Done"}: ${saved} saved, ${skipped} unchanged, ${files} files, ${failed} errors`,
            failed ? Toasts.Type.FAILURE : Toasts.Type.SUCCESS);
        Native.openRoot();
    } catch (e: any) {
        console.error("[ForumArchiver]", e);
        toast("Archive failed: " + (e?.message ?? e), Toasts.Type.FAILURE);
    } finally { running = false; }
}

// Dry run: walks every post and sums attachment sizes (as reported by Discord) without downloading anything.
async function countSize(channel: any) {
    if (running) return;
    running = true; cancel = false;
    try {
        const maxBytes = (Number(settings.store.maxMB) || 50) * 1024 * 1024;
        toast("Counting… listing posts");
        const threads = await listThreads(channel.id);
        let msgs = 0, files = 0, total = 0, tooBig = 0, tooBigBytes = 0, biggest = 0;
        for (let i = 0; i < threads.length; i++) {
            if (cancel) break;
            const list = await fetchAllMessages(threads[i].id);
            msgs += list.length;
            for (const m of list) for (const a of m.attachments ?? []) {
                const size = a.size ?? 0;
                files++; biggest = Math.max(biggest, size);
                if (size > maxBytes) { tooBig++; tooBigBytes += size; } else total += size;
            }
            if ((i + 1) % 10 === 0) toast(`Counting: ${i + 1}/${threads.length} posts, ${(total / 1e9).toFixed(2)} GB so far`);
        }
        const gb = (b: number) => (b / 1e9).toFixed(2) + " GB";
        const summary = `${cancel ? "Stopped early. " : ""}${threads.length} posts, ${msgs} messages, ${files} attachments. `
            + `Download size: ${gb(total)} (limit ${settings.store.maxMB} MB/file). `
            + `${tooBig} files over the limit would be skipped (${gb(tooBigBytes)}). Largest: ${(biggest / 1e6).toFixed(1)} MB.`;
        console.log("[ForumArchiver]", summary);
        toast(summary, Toasts.Type.SUCCESS);
    } catch (e: any) {
        console.error("[ForumArchiver]", e);
        toast("Count failed: " + (e?.message ?? e), Toasts.Type.FAILURE);
    } finally { running = false; }
}

export default definePlugin({
    name: "ForumArchiver",
    description: "Right-click a forum channel to save every post and reply (plus attachments) to your Documents/ForumArchive folder",
    authors: [{ name: "prueba74848-wq", id: 0n }],
    settings,
    contextMenus: {
        "channel-context"(children, { channel }: any) {
            if (!channel || ![15, 16].includes(channel.type)) return;
            children.push(
                <Menu.MenuItem
                    id="forum-archiver"
                    label={running ? "Stop forum archive" : "Archive forum posts"}
                    action={() => running ? (cancel = true) : archive(ChannelStore.getChannel(channel.id))}
                />,
                !running && (
                    <Menu.MenuItem
                        id="forum-archiver-count"
                        label="Count forum size (no download)"
                        action={() => countSize(ChannelStore.getChannel(channel.id))}
                    />
                )
            );
        },
    },
});
