import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { findStoreLazy } from "@webpack";
import { ChannelStore, FluxDispatcher, RestAPI, UserStore } from "@webpack/common";

const ReadStateStore = findStoreLazy("ReadStateStore");

const settings = definePluginSettings({
    everyone: { type: OptionType.BOOLEAN, description: "Auto-read @everyone pings", default: true },
    here: { type: OptionType.BOOLEAN, description: "Auto-read @here pings", default: true },
    direct: { type: OptionType.BOOLEAN, description: "Auto-read direct @you mentions", default: false },
    roles: {
        type: OptionType.STRING,
        description: "Role IDs to auto-read, separated by commas (Developer Mode > right-click role > Copy Role ID)",
        default: ""
    },
    delay: { type: OptionType.NUMBER, description: "Delay before marking read (ms)", default: 500 },
    scanOnStart: { type: OptionType.BOOLEAN, description: "Also clear existing pings when Discord starts", default: true }
});

const pending = new Map<string, ReturnType<typeof setTimeout>>();
let startTimer: ReturnType<typeof setTimeout> | undefined;

const roleIds = () => settings.store.roles.split(/[\s,]+/).filter(Boolean);
const idGreater = (a: string, b?: string | null) => !b || BigInt(a) > BigInt(b);

function isWatchedPing(msg: any, me: string | undefined): boolean {
    const content: string = msg.content || "";
    const s = settings.store;

    if (msg.mention_everyone) {
        const hasEveryone = content.includes("@everyone");
        const hasHere = content.includes("@here");
        if (hasEveryone && s.everyone) return true;
        if (hasHere && s.here) return true;
        if (!hasEveryone && !hasHere && s.everyone) return true;
    }
    if (s.direct && me && (msg.mentions || []).some((m: any) => (m?.id ?? m) === me)) return true;

    const wanted = roleIds();
    if (wanted.length && (msg.mention_roles || []).some((r: string) => wanted.includes(String(r)))) return true;
    return false;
}

// Marks the channel read up to messageId, locally and on Discord's servers.
function ack(channelId: string, messageId: string) {
    FluxDispatcher.dispatch({
        type: "BULK_ACK",
        context: "APP",
        channels: [{ channelId, messageId, readStateType: 0 }]
    });
    RestAPI.post({
        url: `/channels/${channelId}/messages/${messageId}/ack`,
        body: { manual: true, mention_count: 0 }
    }).catch(() => { });
}

async function fetchUnread(channelId: string, afterId?: string | null): Promise<any[]> {
    const all: any[] = [];
    let before: string | undefined;
    for (let i = 0; i < 10; i++) {
        const res = await RestAPI.get({
            url: `/channels/${channelId}/messages`,
            query: before ? { limit: 100, before } : { limit: 100 }
        }).catch(() => null);
        const batch: any[] | undefined = res?.body;
        if (!batch?.length) break;
        all.push(...batch);
        if (batch.length < 100) break;
        let oldest = batch[0].id;
        for (const m of batch) if (BigInt(m.id) < BigInt(oldest)) oldest = m.id;
        if (afterId && !idGreater(oldest, afterId)) break;
        before = oldest;
    }
    return all;
}

async function scanExisting() {
    const me = UserStore.getCurrentUser()?.id;
    for (const id of Array.from(ReadStateStore.getMentionChannelIds?.() ?? []) as string[]) {
        try {
            const channel = ChannelStore.getChannel(id);
            if (!channel?.guild_id) continue; // servers only, never DMs
            const ackPtr = ReadStateStore.ackMessageId?.(id);
            const msgs = await fetchUnread(id, ackPtr);
            let best: string | null = null;
            for (const m of msgs) {
                if (m.author?.id === me || !isWatchedPing(m, me)) continue;
                if (!best || BigInt(m.id) > BigInt(best)) best = m.id;
            }
            if (best && idGreater(best, ackPtr)) ack(id, best);
        } catch (e) {
            console.error("[AutoReadPings] scan failed", e);
        }
    }
}

export default definePlugin({
    name: "AutoReadPings",
    description: "Automatically marks a channel as read when you get pinged by @everyone, @here or roles you choose (never DMs)",
    authors: [{ name: "you", id: 0n }],
    settings,

    flux: {
        MESSAGE_CREATE({ message, optimistic, isPushNotification, channelId, guildId }: any) {
            try {
                if (optimistic || isPushNotification || !message) return;
                const cid: string = channelId ?? message.channel_id;
                const gid = guildId ?? message.guild_id ?? ChannelStore.getChannel(cid)?.guild_id;
                if (!cid || !gid) return; // never touch DMs

                const me = UserStore.getCurrentUser()?.id;
                if (message.author?.id === me || !isWatchedPing(message, me)) return;

                clearTimeout(pending.get(cid));
                pending.set(cid, setTimeout(() => {
                    pending.delete(cid);
                    ack(cid, message.id);
                }, Math.max(0, Number(settings.store.delay) || 0)));
            } catch (e) {
                console.error("[AutoReadPings]", e);
            }
        }
    },

    start() {
        if (settings.store.scanOnStart) startTimer = setTimeout(scanExisting, 5000);
    },

    stop() {
        clearTimeout(startTimer);
        pending.forEach(clearTimeout);
        pending.clear();
    }
});
