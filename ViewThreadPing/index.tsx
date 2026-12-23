/*
 * ViewThreadPing - Vencord user plugin
 * Right-click a message and choose "Ping in thread" to jump to that author's thread
 * inside the thread channel(s) (forum/text channels) you configured for the server.
 * After opening the thread, it pings the author there.
 * Several thread channels per server can be listed; every one is searched and the author's thread where they were most recently active wins.
 * Based on the ViewThread plugin.
 */

import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import {
    ChannelStore,
    GuildMemberStore,
    Menu,
    NavigationRouter,
    RestAPI,
    SnowflakeUtils,
    UserStore
} from "@webpack/common";

const logger = new Logger("ViewThreadPing");

// public thread, private thread, announcement thread
const THREAD_TYPES = [10, 11, 12];

const settings = definePluginSettings({
    threadChannelId: {
        type: OptionType.STRING,
        description:
            "Thread channel ID(s), separated by commas, spaces or new lines (e.g. 123456789012345678, 234567890123456789). " +
            "You can add several channels per server and channels for several servers. Every channel of the server you are in " +
            "is searched, and if the author has a thread in more than one, the one where the author posted most recently is used (plugin pings don't count; threads with no posts from the author count by creation time). " +
            "If a channel can't be matched to its server automatically, write it as serverId:channelId. " +
            "Enable Developer Mode and use Copy Channel ID to get IDs.",
        default: ""
    },
    pingText: {
        type: OptionType.STRING,
        description: "Optional text sent after the ping (the message is \"@user <text>\"). Leave empty to send just the ping.",
        default: ""
    },
    pingDelayMs: {
        type: OptionType.NUMBER,
        description: "Delay (ms) after opening the thread before the ping is sent",
        default: 500
    }
});

// Self-contained toast, so the plugin doesn't depend on Vencord's toast exports
// (those change between Vencord versions).
function toast(message: string) {
    try {
        const el = document.createElement("div");
        el.textContent = message;
        Object.assign(el.style, {
            position: "fixed",
            bottom: "80px",
            left: "50%",
            transform: "translateX(-50%)",
            maxWidth: "70vw",
            padding: "10px 16px",
            borderRadius: "8px",
            background: "var(--background-floating, #111)",
            color: "var(--text-normal, #fff)",
            boxShadow: "0 4px 16px rgba(0,0,0,.4)",
            fontSize: "14px",
            zIndex: "99999",
            pointerEvents: "none"
        });
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 3500);
    } catch (e) {
        logger.log("toast failed: " + String(e));
    }
}

// Self-contained clipboard helper (same reason as above)
async function copyWithToast(text: string, message: string) {
    try {
        await navigator.clipboard.writeText(text);
        toast(message);
    } catch (e) {
        logger.log("clipboard failed: " + String(e));
        toast("Couldn't copy to the clipboard (see console)");
    }
}

const norm = (s: any) => String(s ?? "").toLowerCase();

function getNeedles(guildId: string, user: any): string[] {
    let nick: string | undefined;
    try {
        nick = GuildMemberStore.getNick(guildId, user.id) ?? undefined;
    } catch { }
    return [user.username, user.globalName, user.global_name, nick, user.id]
        .filter(Boolean)
        .map(norm);
}

async function safeGet(url: string, query?: Record<string, any>) {
    try {
        return await RestAPI.get({ url, query });
    } catch (e: any) {
        const status = e?.status ?? e?.response?.status ?? "ERR";
        logger.log(`GET ${url} failed (${status}): ${String(e?.body?.message ?? e?.message ?? "")}`);
        return { status, body: e?.body ?? null, error: true } as any;
    }
}

const st = (res: any) => String(res?.status ?? "?");

async function getChannelInfo(channelId: string) {
    const local: any = ChannelStore.getChannel(channelId);
    if (local) return { parent_id: local.parent_id, type: local.type, name: local.name };
    const res = await safeGet(`/channels/${channelId}`);
    const ch = res?.body;
    return ch?.id ? { parent_id: ch.parent_id, type: ch.type, name: ch.name } : null;
}

async function findThread(guildId: string, parentId: string, userIn: any, diag: string[], deep: boolean): Promise<string | null> {
    let user = userIn;
    try {
        const real: any = UserStore.getUser(user.id);
        if (real?.username) user = { ...user, username: real.username, globalName: real.globalName ?? user.globalName };
    } catch { }

    diag.push(`@username=${user.username} display=${user.globalName ?? user.global_name ?? "?"}`);

    const clean = (s: any) => norm(s).replace(/[^a-z0-9À-￿]/g, "");
    const needles = getNeedles(guildId, user).map(clean).filter(n => n.length >= 3);
    const nameMatches = (t: any) => {
        const name = clean(t?.name);
        return !!name && needles.some(n => name === n || (n.length >= 5 && name.includes(n)));
    };
    const stripEdge = (s: string) => s.replace(/^[^\w]+|[^\w]+$/g, "");
    const searchNames = [...new Set(
        [user.username, user.globalName ?? user.global_name]
            .filter(Boolean)
            .map(s => stripEdge(String(s)))
            .filter(s => s.length >= 2)
    )];

    // 1) channels already known locally
    try {
        const all: any[] = Object.values((ChannelStore as any).getMutableGuildChannelsForGuild?.(guildId) ?? {});
        diag.push(`local channels: ${all.length}`);
        const t = all.find(c => c?.parent_id === parentId && nameMatches(c));
        if (t) return t.id;
    } catch (e) {
        logger.log("local lookup failed: " + String(e));
    }

    // 2) + 4) thread search by name (active, then archived) and the server's active threads, all requested at once
    const combos = [false, true].flatMap(archived => searchNames.map(q => ({ archived, q })));
    const [searches, active] = await Promise.all([
        Promise.all(combos.map(({ archived, q }) =>
            safeGet(`/channels/${parentId}/threads/search`, {
                name: q,
                limit: 25,
                sort_by: "last_message_time",
                sort_order: "desc",
                archived
            }))),
        safeGet(`/guilds/${guildId}/threads/active`)
    ]);
    let byName: string | undefined;
    searches.forEach((res, i) => {
        const threads: any[] = res?.body?.threads ?? [];
        diag.push(`thread search "${combos[i].q}" archived=${combos[i].archived}: status ${st(res)}, ${threads.length} results`);
        byName ??= threads.find(nameMatches)?.id;
    });
    if (byName) return byName;

    const activeThreads: any[] = active?.body?.threads ?? [];
    diag.push(`active threads: status ${st(active)}, ${activeThreads.length} results`);
    const a = activeThreads.find(t => t.parent_id === parentId && nameMatches(t));
    if (a) return a.id;

    // everything below is slow, so it only runs in the second pass
    if (!deep) return null;

    // 3) page through archived threads
    for (const kind of ["public", "private"]) {
        let beforeTs: string | undefined;
        for (let page = 0; page < 10; page++) {
            const query: Record<string, any> = { limit: 100 };
            if (beforeTs) query.before = beforeTs;
            const res = await safeGet(`/channels/${parentId}/threads/archived/${kind}`, query);
            const threads: any[] = res?.body?.threads ?? [];
            if (page === 0) {
                diag.push(`archived ${kind}: status ${st(res)}, ${threads.length} on page 1`);
                if (threads.length) diag.push(`  sample names: ${threads.slice(0, 5).map(t => t.name).join(" | ")}`);
            }
            const t = threads.find(nameMatches);
            if (t) return t.id;
            if (!res?.body?.has_more || !threads.length) break;
            beforeTs = threads[threads.length - 1]?.thread_metadata?.archive_timestamp;
            if (!beforeTs) break;
        }
    }

    // 5) message search for mentions of the user
    for (const withChannel of [true, false]) {
        const query: Record<string, any> = { mentions: user.id, include_nsfw: true };
        if (withChannel) query.channel_id = parentId;

        let res: any = null;
        for (let attempt = 0; attempt < 3; attempt++) {
            res = await safeGet(`/guilds/${guildId}/messages/search`, query);
            if (res?.status === 202) {
                await new Promise(r => setTimeout(r, (res.body?.retry_after ?? 1) * 1000));
                continue;
            }
            break;
        }
        const hits: any[] = (res?.body?.messages ?? []).flat();
        diag.push(`message search${withChannel ? " in channel" : ""}: status ${st(res)}, ${hits.length} hits`);

        for (const m of hits) {
            if (m.thread?.id && m.thread.parent_id === parentId && nameMatches(m.thread)) return m.thread.id;
        }
        for (const m of hits.slice(0, 10)) {
            const info = await getChannelInfo(m.channel_id);
            diag.push(`  hit channel ${m.channel_id} parent=${info?.parent_id ?? "?"} type=${info?.type ?? "?"} name=${info?.name ?? "?"}`);
            if (m.channel_id !== parentId && info?.parent_id === parentId && THREAD_TYPES.includes(info.type) && nameMatches(info)) {
                return m.channel_id;
            }
            if (m.channel_id === parentId) {
                // forum posts: the thread id equals its starter message id
                const startInfo = await getChannelInfo(m.id);
                if (startInfo && startInfo.parent_id === parentId && THREAD_TYPES.includes(startInfo.type) && nameMatches(startInfo)) return m.id;
            }
        }
    }

    return null;
}

// ---- multi-server / multi-channel support: the setting can hold any number of thread channels ----
const channelGuildCache = new Map<string, string>();

async function getChannelGuild(channelId: string): Promise<string | undefined> {
    if (channelGuildCache.has(channelId)) return channelGuildCache.get(channelId);
    let guild: string | undefined;
    try {
        const local: any = ChannelStore.getChannel(channelId);
        if (local?.guild_id) guild = local.guild_id;
    } catch { }
    if (!guild) {
        const res = await safeGet(`/channels/${channelId}`);
        if (res?.body?.guild_id) guild = res.body.guild_id;
    }
    if (guild) channelGuildCache.set(channelId, guild);
    return guild;
}

// accepts "channelId" or "serverId:channelId", separated by commas, spaces or new lines
function parseChannelEntries(raw: string) {
    const out: { guildId?: string; channelId: string; }[] = [];
    for (const tok of String(raw ?? "").split(/[\s,;]+/)) {
        if (!tok) continue;
        const pair = /^(\d{15,25})[:=](\d{15,25})$/.exec(tok);
        if (pair) out.push({ guildId: pair[1], channelId: pair[2] });
        else if (/^\d{15,25}$/.test(tok)) out.push({ channelId: tok });
    }
    return out;
}

/**
 * The ID of the author's latest message in a thread, ignoring this plugin's own pings
 * (otherwise every ping would make that thread look like the most recent one).
 * Snowflakes grow over time, so a bigger ID means more recent. Falls back to the thread's own ID
 * (its creation time) when the author hasn't written anything there.
 */
async function lastActivityId(threadId: string, userId: string): Promise<string> {
    const extra = String(settings.store.pingText ?? "").trim();
    const pings = new Set([`<@${userId}>`, `<@${userId}>${extra ? " " + extra : ""}`]);

    const res = await safeGet(`/channels/${threadId}/messages`, { limit: 100 });
    const messages: any[] = Array.isArray(res?.body) ? res.body : [];

    // newest first
    for (const m of messages) {
        if (m?.author?.id !== userId) continue;
        if (pings.has(String(m.content ?? "").trim())) continue;
        return String(m.id);
    }
    return threadId;
}

/** Every configured thread channel that belongs to this server */
async function resolveParentIds(guildId: string, raw: string, diag: string[]): Promise<string[]> {
    const entries = parseChannelEntries(raw);
    diag.push(`configured thread channels: ${entries.length}`);

    const matched = new Set<string>();
    const unresolved: string[] = [];

    const guilds = await Promise.all(entries.map(e => e.guildId ? Promise.resolve(e.guildId) : getChannelGuild(e.channelId)));
    entries.forEach((e, i) => {
        const g = guilds[i];
        if (e.guildId) {
            if (e.guildId === guildId) matched.add(e.channelId);
            return;
        }
        diag.push(`  channel ${e.channelId} -> server ${g ?? "?"}`);
        if (g === guildId) matched.add(e.channelId);
        else if (!g) unresolved.push(e.channelId);
    });

    // channels whose server could not be determined are only used when nothing else matched
    return matched.size ? [...matched] : unresolved;
}

function openChannel(guildId: string, channelId: string): boolean {
    try {
        NavigationRouter.transitionTo(`/channels/${guildId}/${channelId}`);
        return true;
    } catch (e) {
        logger.log("transitionTo failed: " + String(e));
        return false;
    }
}

async function pingInThread(threadId: string, user: any) {
    try {
        const extra = String(settings.store.pingText ?? "").trim();
        const delay = Math.max(0, Number(settings.store.pingDelayMs) || 0);
        if (delay) await new Promise(r => setTimeout(r, delay));
        await RestAPI.post({
            url: `/channels/${threadId}/messages`,
            body: {
                content: `<@${user.id}>${extra ? " " + extra : ""}`,
                nonce: SnowflakeUtils.fromTimestamp(Date.now()),
                allowed_mentions: { parse: ["users"] }
            }
        });
    } catch (e: any) {
        const msg = String(e?.body?.message ?? e?.message ?? e);
        logger.log("ping failed: " + msg);
        toast("View Thread: couldn't send the ping (" + msg + ")");
    }
}

async function viewThread(guildId: string, user: any) {
    const raw = settings.store.threadChannelId;
    if (!raw || !String(raw).trim()) {
        toast("View Thread: set the thread channel ID(s) in the plugin settings");
        return;
    }

    const diag: string[] = [];
    try {
        toast("Looking for the thread…");
        const parentIds = await resolveParentIds(guildId, raw, diag);
        if (!parentIds.length) {
            const report = `[ViewThread] No thread channel configured for server ${guildId}\n` + diag.join("\n");
            logger.log(report);
            copyWithToast(report, "View Thread: no thread channel set for this server (debug info copied)");
            return;
        }

        // Runs one pass over every thread channel at once. It finishes shortly after the first hit
        // instead of waiting for the slowest channel, so a quick match isn't held up by a slow miss.
        const found: string[] = [];
        const pass = (deep: boolean) => new Promise<void>(resolve => {
            let left = parentIds.length;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = () => { if (timer) clearTimeout(timer); resolve(); };
            for (const parentId of parentIds) {
                const log = [`--- ${deep ? "deep" : "fast"} search in thread channel ${parentId}`];
                findThread(guildId, parentId, user, log, deep)
                    .catch(e => { log.push(`failed: ${String(e)}`); return null; })
                    .then(id => {
                        diag.push(...log);
                        if (id) {
                            diag.push(`  found thread ${id} in ${parentId}`);
                            if (!found.includes(id)) found.push(id);
                            if (!timer) timer = setTimeout(finish, 600);
                        }
                        if (--left === 0) finish();
                    });
            }
        });

        await pass(false);
        if (!found.length) {
            toast("Not in the quick search, looking through older threads…");
            await pass(true);
        }

        // several matches: keep the thread where the author was most recently active
        let threadId: string | null = found[0] ?? null;
        if (found.length > 1) {
            const activities = await Promise.all(found.map(id => lastActivityId(id, user.id)));
            let bestActivity: string | null = null;
            found.forEach((id, n) => {
                const activity = activities[n];
                diag.push(`  thread ${id} last activity id ${activity}`);
                if (bestActivity === null || BigInt(activity) > BigInt(bestActivity)) {
                    bestActivity = activity;
                    threadId = id;
                }
            });
            diag.push(`${found.length} threads found, using the one with the latest activity: ${threadId}`);
        }

        if (!threadId) {
            const report =
                `[ViewThread] No thread for ${user.username} (${user.id})\n` +
                `guild ${guildId}, thread channels ${parentIds.join(", ")}\n` + diag.join("\n");
            logger.log(report);
            copyWithToast(report, `No thread for ${user.username} (debug info copied)`);
            return;
        }

        const foundInfo = await getChannelInfo(threadId);
        logger.log(`${user.username} (${user.id}) -> ${threadId} (${foundInfo?.name ?? "?"})`);
        toast(`Thread: ${foundInfo?.name ?? threadId}`);

        if (!openChannel(guildId, threadId)) {
            copyWithToast(
                `https://discord.com/channels/${guildId}/${threadId}`,
                "Couldn't open it in-app, thread link copied"
            );
        }

        await pingInThread(threadId, user);
    } catch (err) {
        const report = `[ViewThread] Error: ${String(err)}\n${diag.join("\n")}`;
        logger.log(report);
        copyWithToast(report, "View Thread failed (details copied)");
    }
}

export default definePlugin({
    name: "ViewThreadPing",
    description: "Adds a \"View thread\" option to the message right-click menu that opens the author's thread and pings them in it",
    authors: [{ name: "you", id: 0n }],
    settings,

    contextMenus: {
        "message"(children: any[], props: any) {
            const message = props?.message;
            const guildId: string | undefined = props?.channel?.guild_id ?? (message?.channel_id
                ? (ChannelStore.getChannel(message.channel_id) as any)?.guild_id
                : undefined);
            const author = message?.author;
            if (!guildId || !author?.id) return;

            children.splice(
                -1,
                0,
                <Menu.MenuGroup>
                    <Menu.MenuItem
                        id="vc-view-thread-ping"
                        label="Ping in thread"
                        action={() => viewThread(guildId, author)}
                    />
                </Menu.MenuGroup>
            );
        }
    },

    stop() {
        channelGuildCache.clear();
    }
});
