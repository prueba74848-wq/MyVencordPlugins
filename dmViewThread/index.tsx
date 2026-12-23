/*
 * DmViewThread (Vencord userplugin)
 * From a DM with someone, jump to their thread in your configured thread channels.
 * Right-click a message or the person in a DM and pick "View thread", or type /thread.
 */

import { ApplicationCommandInputType, sendBotMessage } from "@api/Commands";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import * as Common from "@webpack/common";
import {
    ChannelStore,
    FluxDispatcher,
    GuildMemberStore,
    Menu,
    NavigationRouter,
    RestAPI,
    SelectedChannelStore,
    UserStore
} from "@webpack/common";

interface Person { id: string; username?: string; globalName?: string | null; }
interface Reply { ok: boolean; status: number | string; body: any; }

const THREAD_TYPES = [10, 11, 12];
let lastDebug = "";
let busy = false;

const settings = definePluginSettings({
    threadChannelIds: {
        type: OptionType.STRING,
        description: "Thread channel ID(s). Several per server and several servers allowed, separated by commas, spaces or new lines. If a channel can't be matched to its server, write serverId:channelId.",
        default: ""
    },
    debug: {
        type: OptionType.COMPONENT,
        component: () => (
            <button
                type="button"
                style={{ padding: "8px 14px", borderRadius: 4, border: "none", cursor: "pointer", background: "var(--brand-500, #5865f2)", color: "#fff" }}
                onClick={() => copyWithToast(lastDebug || "nothing yet", "Lookup details copied")}
            >
                Copy last lookup details
            </button>
        )
    }
});

// Vencord moves these exports around between versions, so look them up at runtime
const C: any = Common;
const toast = (message: string, failure = false) => {
    try {
        if (C.Toasts?.show) {
            C.Toasts.show({
                message,
                id: C.Toasts.genId(),
                type: failure ? C.Toasts.Type.FAILURE : C.Toasts.Type.MESSAGE
            });
        } else if (C.showToast) {
            C.showToast(message, failure ? C.Toasts?.Type?.FAILURE : undefined);
        } else {
            console.log("[DmViewThread]", message);
        }
    } catch {
        console.log("[DmViewThread]", message);
    }
};

const copyWithToast = (text: string, message: string) => {
    try {
        if (C.Clipboard?.copy) C.Clipboard.copy(text);
        else navigator.clipboard.writeText(text);
        toast(message);
    } catch {
        toast("Couldn't copy", true);
    }
};

// ---------- REST ----------

async function get(url: string, query?: Record<string, any>): Promise<Reply> {
    try {
        const res: any = await RestAPI.get({ url, query });
        return { ok: true, status: res.status, body: res.body };
    } catch (e: any) {
        return { ok: false, status: e?.status ?? "ERR", body: e?.body ?? { message: e?.message ?? String(e) } };
    }
}

const norm = (s: unknown) => String(s ?? "").toLowerCase();
const clean = (s: unknown) => norm(s).replace(/[^a-z0-9À-￿]/g, "");
const st = (r: Reply) => String(r.status ?? "?");

// ---------- configured channels ----------

function parseEntries(raw: string) {
    const out: { guildId?: string; channelId: string; }[] = [];
    for (const tok of String(raw ?? "").split(/[\s,;]+/)) {
        if (!tok) continue;
        const pair = /^(\d{15,25})[:=](\d{15,25})$/.exec(tok);
        if (pair) out.push({ guildId: pair[1], channelId: pair[2] });
        else if (/^\d{15,25}$/.test(tok)) out.push({ channelId: tok });
    }
    return out;
}

const guildCache = new Map<string, string>();
async function channelGuild(channelId: string) {
    const cached = guildCache.get(channelId);
    if (cached) return cached;
    let g: string | undefined = ChannelStore.getChannel(channelId)?.guild_id;
    if (!g) g = (await get(`/channels/${channelId}`)).body?.guild_id;
    if (g) guildCache.set(channelId, g);
    return g;
}

async function groupByGuild(raw: string, diag: string[]) {
    const out = new Map<string, string[]>();
    for (const e of parseEntries(raw)) {
        const g = e.guildId ?? await channelGuild(e.channelId);
        diag.push(`  channel ${e.channelId} -> server ${g ?? "?"}`);
        if (!g) continue;
        const list = out.get(g) ?? [];
        if (!list.includes(e.channelId)) list.push(e.channelId);
        out.set(g, list);
    }
    return out;
}

// ---------- thread search ----------

async function channelInfo(id: string) {
    const local: any = ChannelStore.getChannel(id);
    if (local) return { parent_id: local.parent_id as string | undefined, type: local.type as number, name: local.name as string | undefined };
    const ch = (await get(`/channels/${id}`)).body;
    return ch?.id ? { parent_id: ch.parent_id as string | undefined, type: ch.type as number, name: ch.name as string | undefined } : null;
}

async function lastActivityId(threadId: string, userId: string) {
    const r = await get(`/channels/${threadId}/messages`, { limit: 100 });
    const messages: any[] = Array.isArray(r.body) ? r.body : [];
    for (const m of messages) if (m?.author?.id === userId) return String(m.id);
    return threadId;
}

// A thread matches when its name equals, or (for 5+ letters) contains, the username, display name, nickname or ID.
async function findThreads(guildId: string, parentId: string, person: Person, diag: string[], deep: boolean): Promise<string[]> {
    const real: any = UserStore.getUser(person.id);
    const user: Person = real?.username
        ? { ...person, username: real.username, globalName: real.globalName ?? person.globalName }
        : person;
    diag.push(`@username=${user.username} display=${user.globalName ?? "?"}`);

    let nick: string | null | undefined;
    try { nick = GuildMemberStore.getNick(guildId, user.id); } catch { }
    const needles = [user.username, user.globalName, nick, user.id]
        .filter(Boolean).map(clean).filter(n => n.length >= 3);
    const nameMatches = (t: { name?: string; } | null | undefined) => {
        const name = clean(t?.name);
        return !!name && needles.some(n => name === n || (n.length >= 5 && name.includes(n)));
    };
    const stripEdge = (x: string) => x.replace(/^[^\w]+|[^\w]+$/g, "");
    const searchNames = [...new Set([user.username, user.globalName]
        .filter(Boolean).map(x => stripEdge(String(x))).filter(x => x.length >= 2))];

    // 1) channels already known locally
    try {
        const all = Object.values((ChannelStore as any).getMutableGuildChannelsForGuild?.(guildId) ?? {}) as any[];
        diag.push(`local channels: ${all.length}`);
        const t = all.find(c => c?.parent_id === parentId && nameMatches(c));
        if (t) return [t.id];
    } catch (e: any) { diag.push(`local lookup failed: ${e?.message ?? e}`); }

    // 2) thread search by name (active, then archived) and the server's active threads, all at once
    const combos = [false, true].flatMap(archived => searchNames.map(q => ({ archived, q })));
    const [searches, active] = await Promise.all([
        Promise.all(combos.map(({ archived, q }) =>
            get(`/channels/${parentId}/threads/search`, {
                name: q, limit: 25, sort_by: "last_message_time", sort_order: "desc", archived
            }))),
        get(`/guilds/${guildId}/threads/active`)
    ]);
    let byName: string | undefined;
    searches.forEach((r, i) => {
        const threads: any[] = r.body?.threads ?? [];
        diag.push(`thread search "${combos[i].q}" archived=${combos[i].archived}: status ${st(r)}, ${threads.length} results`);
        byName ??= threads.find(nameMatches)?.id;
    });
    if (byName) return [byName];

    const activeThreads: any[] = active.body?.threads ?? [];
    diag.push(`active threads: status ${st(active)}, ${activeThreads.length} results`);
    const a = activeThreads.find(t => t.parent_id === parentId && nameMatches(t));
    if (a) return [a.id];

    // the rest is slow, so it only runs in the second pass
    if (!deep) return [];

    // 3) page through archived threads
    for (const kind of ["public", "private"]) {
        let before: string | undefined;
        for (let page = 0; page < 10; page++) {
            const r = await get(`/channels/${parentId}/threads/archived/${kind}`, { limit: 100, before });
            const threads: any[] = r.body?.threads ?? [];
            if (page === 0) diag.push(`archived ${kind}: status ${st(r)}, ${threads.length} on page 1`);
            const t = threads.find(nameMatches);
            if (t) return [t.id];
            if (!r.body?.has_more || !threads.length) break;
            before = threads[threads.length - 1]?.thread_metadata?.archive_timestamp;
            if (!before) break;
        }
    }

    // 4) message search for mentions of the user
    for (const withChannel of [true, false]) {
        const query: Record<string, any> = { mentions: user.id, include_nsfw: true };
        if (withChannel) query.channel_id = parentId;
        let r = await get(`/guilds/${guildId}/messages/search`, query);
        for (let attempt = 0; attempt < 2 && r.status === 202; attempt++) {
            await new Promise(res => setTimeout(res, (r.body?.retry_after || 1) * 1000));
            r = await get(`/guilds/${guildId}/messages/search`, query);
        }
        const hits = ((r.body?.messages ?? []) as any[]).flat();
        diag.push(`message search${withChannel ? " in channel" : ""}: status ${st(r)}, ${hits.length} hits`);
        for (const m of hits)
            if (m.thread?.id && m.thread.parent_id === parentId && nameMatches(m.thread)) return [m.thread.id];
        for (const m of hits.slice(0, 10)) {
            const info = await channelInfo(m.channel_id);
            if (m.channel_id !== parentId && info?.parent_id === parentId && THREAD_TYPES.includes(info.type) && nameMatches(info))
                return [m.channel_id];
            if (m.channel_id === parentId) {
                const start = await channelInfo(m.id); // forum posts: thread id equals its starter message id
                if (start?.parent_id === parentId && THREAD_TYPES.includes(start.type) && nameMatches(start)) return [m.id];
            }
        }
    }
    return [];
}

// ---------- jumping ----------

function dmPerson(channel: any): Person | null {
    if (!channel || channel.type !== 1) return null;
    const id = channel.recipients?.[0];
    if (!id) return null;
    const u: any = UserStore.getUser(id);
    return { id, username: u?.username, globalName: u?.globalName };
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

async function openThread(threadId: string, guildId: string, diag: string[]) {
    // a thread Discord hasn't loaded isn't in the channel store; load it first
    if (!ChannelStore.getChannel(threadId)) {
        const body = (await get(`/channels/${threadId}`)).body;
        diag.push(`thread not loaded, fetched: ${body?.id ? "ok" : "failed"}`);
        if (body?.id) {
            try { FluxDispatcher.dispatch({ type: "THREAD_CREATE", channel: body, isNewlyCreated: false } as any); } catch (e: any) { diag.push(`THREAD_CREATE threw: ${e?.message ?? e}`); }
            await wait(200);
        }
    }
    const channel = ChannelStore.getChannel(threadId);
    try {
        if (channel) (NavigationRouter as any).transitionToThread(channel);
        else NavigationRouter.transitionTo(`/channels/${guildId}/${threadId}`);
    } catch (e: any) { diag.push(`transitionToThread threw: ${e?.message ?? e}`); }
    await wait(700);
    if (SelectedChannelStore.getChannelId() !== threadId) {
        diag.push(`still on ${SelectedChannelStore.getChannelId()}, using the URL`);
        try { NavigationRouter.transitionTo(`/channels/${guildId}/${threadId}`); } catch { }
        await wait(500);
    }
    return SelectedChannelStore.getChannelId() === threadId;
}

async function jumpToThread(user: Person) {
    const raw = settings.store.threadChannelIds;
    if (!raw.trim()) return toast("View thread: set the thread channel ID(s) in the plugin settings", true);
    if (busy) return;
    busy = true;
    const diag: string[] = [];
    try {
        const groups = await groupByGuild(raw, diag);
        if (!groups.size) {
            lastDebug = `No usable thread channels\n${diag.join("\n")}`;
            return toast("View thread: none of the thread channels could be matched to a server", true);
        }
        const jobs = [...groups].flatMap(([guildId, parents]) => parents.map(parentId => ({ guildId, parentId })));
        const found: { id: string; guildId: string; }[] = [];

        // resolves shortly after the first hit instead of waiting for the slowest channel
        const pass = (deep: boolean) => new Promise<void>(resolve => {
            let left = jobs.length;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = () => { if (timer) clearTimeout(timer); resolve(); };
            for (const { guildId, parentId } of jobs) {
                const log = [`--- ${deep ? "deep" : "fast"}: server ${guildId}, thread channel ${parentId}`];
                findThreads(guildId, parentId, user, log, deep)
                    .catch(e => { log.push(`failed: ${e?.message ?? e}`); return [] as string[]; })
                    .then(ids => {
                        log.push(`  found ${ids.length}: ${ids.join(", ")}`);
                        diag.push(...log);
                        for (const id of ids) if (!found.some(f => f.id === id)) found.push({ id, guildId });
                        if (ids.length && !timer) timer = setTimeout(finish, 600);
                        if (--left === 0) finish();
                    });
            }
        });

        toast("Looking for their thread…");
        await pass(false);
        if (!found.length) {
            toast("Not in the quick search, searching older threads…");
            await pass(true);
        }

        let pick = found[0];
        if (found.length > 1) {
            const activity = await Promise.all(found.map(f => lastActivityId(f.id, user.id)));
            let best: string | null = null;
            found.forEach((f, n) => {
                diag.push(`  thread ${f.id} last activity id ${activity[n]}`);
                if (best === null || BigInt(activity[n]) > BigInt(best)) { best = activity[n]; pick = f; }
            });
        }
        if (!pick) {
            lastDebug = `No thread for ${user.username} (${user.id})\n${diag.join("\n")}`;
            return toast(`No thread for ${user.username ?? user.id} (details in the plugin settings)`, true);
        }

        const info = await channelInfo(pick.id);
        toast(`Thread: ${info?.name ?? pick.id}`);
        const ok = await openThread(pick.id, pick.guildId, diag);
        lastDebug = `${ok ? "Opened" : "Found but could not open"} ${pick.id} for ${user.username} (${user.id})\n${diag.join("\n")}`;
        if (!ok) {
            copyWithToast(`https://discord.com/channels/${pick.guildId}/${pick.id}`, "Couldn't open it, thread link copied");
        }
    } catch (e: any) {
        lastDebug = `Error: ${e?.message ?? e}\n${diag.join("\n")}`;
        toast("View thread failed (details in the plugin settings)", true);
    } finally {
        busy = false;
    }
}

// ---------- menus and command ----------

function menuItem(person: Person) {
    return (
        <Menu.MenuGroup>
            <Menu.MenuItem id="dm-view-thread" label="View thread" action={() => jumpToThread(person)} />
        </Menu.MenuGroup>
    );
}

export default definePlugin({
    name: "DmViewThread",
    description: "From a DM with someone, jump to their thread in your configured thread channels (right-click a message or the person, or use /thread)",
    authors: [{ name: "you", id: 0n }],
    settings,

    contextMenus: {
        "message"(children, props: any) {
            const person = dmPerson(props?.channel ?? ChannelStore.getChannel(props?.message?.channel_id));
            if (!person) return;
            children.splice(-1, 0, menuItem(person));
        },
        "user-context"(children, props: any) {
            const person = dmPerson(props?.channel);
            if (!person) return;
            children.splice(-1, 0, menuItem(person));
        }
    },

    commands: [{
        name: "thread",
        description: "Jump to this DM user's thread",
        inputType: ApplicationCommandInputType.BUILT_IN,
        execute: (_args, ctx) => {
            const person = dmPerson(ctx.channel);
            if (!person) return sendBotMessage(ctx.channel.id, { content: "Use /thread inside a DM with the person." });
            jumpToThread(person);
        }
    }]
});
