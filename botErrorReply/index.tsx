/*
 * BotErrorReply (Vencord userplugin)
 * Replies with your own text when the PSN bot posts one of its two account-ID errors:
 *   "Error: PSN username / Account ID fetcher is unavailable. You have 300 seconds to reply with your account ID instead."
 *   "Error: PSN username / Invalid username. You have 300 seconds to reply with your account ID instead."
 */

import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, FluxDispatcher, RestAPI, UserStore } from "@webpack/common";

const settings = definePluginSettings({
    enabled: { type: OptionType.BOOLEAN, description: "Enabled", default: true },
    reply: {
        type: OptionType.STRING,
        description: "Reply for both errors (e.g. your account ID)",
        default: ""
    },
    replyFetcher: {
        type: OptionType.STRING,
        description: "Reply only for \"Account ID fetcher is unavailable\" (optional, blank = use the reply above)",
        default: ""
    },
    replyInvalid: {
        type: OptionType.STRING,
        description: "Reply only for \"Invalid username\" (optional, blank = use the reply above)",
        default: ""
    },
    onlyMine: {
        type: OptionType.BOOLEAN,
        description: "Only for my own commands (ignored when the message shows no owner)",
        default: true
    },
    replyToMessage: {
        type: OptionType.BOOLEAN,
        description: "Send it as a reply to the bot's message (off = plain message)",
        default: false
    },
    channelIds: {
        type: OptionType.STRING,
        description: "Channel IDs to watch (optional). Blank = everywhere. Threads count under their parent channel.",
        default: ""
    },
    botIds: {
        type: OptionType.STRING,
        description: "Bot IDs (optional). Blank = any bot.",
        default: ""
    },
    delayMs: { type: OptionType.STRING, description: "Delay before replying (ms)", default: "500" }
});

const parseIds = (raw: string) => [...new Set(String(raw ?? "").split(/[\s,;]+/).filter(s => /^\d{15,25}$/.test(s)))];
const handled = new Set<string>();
const timers = new Set<ReturnType<typeof setTimeout>>();

function textOf(m: any): string {
    const parts: any[] = [m.content ?? ""];
    for (const e of m.embeds ?? []) {
        parts.push(e?.rawTitle, e?.title, e?.rawDescription, e?.description, e?.footer?.text, e?.author?.name);
        for (const f of e?.fields ?? []) parts.push(f?.rawName ?? f?.name, f?.rawValue ?? f?.value);
    }
    return parts.filter(Boolean).join("\n").replace(/[*_`~]/g, "").replace(/\s+/g, " ").toLowerCase();
}

function kindOf(text: string): "fetcher" | "invalid" | null {
    if (!text.includes("psn username") && !text.includes("reply with your account id")) return null;
    if (text.includes("account id fetcher is unavailable")) return "fetcher";
    if (text.includes("invalid username")) return "invalid";
    return null;
}

function isMine(m: any, selfId: string) {
    const owners: string[] = [];
    const u = m.interaction_metadata?.user?.id ?? m.interactionMetadata?.user?.id ?? m.interaction?.user?.id;
    if (u) owners.push(String(u));
    const ref = m.referenced_message ?? m.referencedMessage;
    if (ref?.author?.id) owners.push(String(ref.author.id));
    for (const x of m.mentions ?? []) if (x?.id) owners.push(String(x.id));
    return !owners.length || owners.includes(selfId);
}

async function send(channelId: string, messageId: string, content: string, asReply: boolean) {
    const body: any = { content, nonce: String((Date.now() - 1420070400000) * 4194304) };
    if (asReply) body.message_reference = { channel_id: channelId, message_id: messageId };
    try {
        await RestAPI.post({ url: `/channels/${channelId}/messages`, body });
    } catch (e) {
        console.error("[BotErrorReply] send failed", e);
    }
}

function onMessage(evt: any) {
    try {
        const message = evt?.message;
        if (evt?.optimistic || !message?.id || !message.channel_id) return;
        if (handled.has(message.id)) return;
        const self = UserStore.getCurrentUser();
        if (!self?.id || !message.author?.bot || message.author.id === self.id) return;

        const s = settings.store;
        if (!s.enabled) return;
        const bots = parseIds(s.botIds);
        if (bots.length && !bots.includes(String(message.author.id))) return;
        const watched = parseIds(s.channelIds);
        if (watched.length) {
            const parent = (ChannelStore.getChannel(message.channel_id) as any)?.parent_id;
            if (!watched.includes(message.channel_id) && !(parent && watched.includes(parent))) return;
        }

        const kind = kindOf(textOf(message));
        if (!kind) return;
        if (s.onlyMine && !isMine(message, self.id)) return;
        const reply = (kind === "fetcher" ? s.replyFetcher : s.replyInvalid).trim() || s.reply.trim();
        if (!reply) return;

        handled.add(message.id);
        if (handled.size > 500) handled.delete(handled.values().next().value as string);

        const { id, channel_id } = message;
        const run = () => send(channel_id, id, reply, s.replyToMessage);
        const delay = Math.max(0, Number(s.delayMs) || 0);
        if (!delay) run();
        else {
            const t = setTimeout(() => { timers.delete(t); run(); }, delay);
            timers.add(t);
        }
    } catch (e) {
        console.error("[BotErrorReply]", e);
    }
}

export default definePlugin({
    name: "BotErrorReply",
    description: "Replies with your own text when the PSN bot posts its 'Account ID fetcher is unavailable' or 'Invalid username' error",
    authors: [{ name: "you", id: 0n }],
    settings,

    start() {
        FluxDispatcher.subscribe("MESSAGE_CREATE", onMessage);
        FluxDispatcher.subscribe("MESSAGE_UPDATE", onMessage);
    },
    stop() {
        FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessage);
        FluxDispatcher.unsubscribe("MESSAGE_UPDATE", onMessage);
        timers.forEach(clearTimeout);
        timers.clear();
        handled.clear();
    }
});
