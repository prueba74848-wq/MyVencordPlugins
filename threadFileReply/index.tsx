/*
 * Vencord userplugin: ThreadFileReply
 * Port of the Vendetta/Kettu plugin "Thread File Reply".
 */

import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, RestAPI, SnowflakeUtils, UserStore } from "@webpack/common";

const DRIVE_RE = /https?:\/\/(?:drive|docs|drive\.usercontent)\.google\.com\/\S+/i;
const MENTION_RE = /<@[!&]?\d+>|@everyone|@here/;

const handled = new Set<string>();
const timers = new Set<ReturnType<typeof setTimeout>>();

const settings = definePluginSettings({
    enabled1: { type: OptionType.BOOLEAN, description: "Server 1: enabled", default: true },
    channelId1: { type: OptionType.STRING, description: "Server 1: forum/parent channel ID whose threads are watched", default: "" },
    reply1: { type: OptionType.STRING, description: "Server 1: reply message", default: "" },

    enabled2: { type: OptionType.BOOLEAN, description: "Server 2: enabled", default: true },
    channelId2: { type: OptionType.STRING, description: "Server 2: forum/parent channel ID whose threads are watched", default: "" },
    reply2: { type: OptionType.STRING, description: "Server 2: reply message", default: "" },

    delayMs: { type: OptionType.NUMBER, description: "Delay before replying (ms)", default: 1000 },
    includeFirstPost: { type: OptionType.BOOLEAN, description: "Include the thread's first post", default: true },
    replyToMessage: { type: OptionType.BOOLEAN, description: "Send as a reply to the message", default: false },
});

function getRules() {
    const s = settings.store;
    return [
        { enabled: s.enabled1, channelId: s.channelId1?.trim(), reply: s.reply1 },
        { enabled: s.enabled2, channelId: s.channelId2?.trim(), reply: s.reply2 },
    ];
}

function isMatch(msg: any) {
    // normal message only (type 0), not a reply/forward
    if (msg.type !== 0) return false;
    if (msg.message_reference || msg.messageReference || msg.referenced_message || msg.referencedMessage) return false;

    // no pings of any kind
    if (msg.mention_everyone || msg.mentionEveryone) return false;
    if (msg.mentions?.length) return false;
    if (msg.mention_roles?.length || msg.mentionRoles?.length) return false;
    const content: string = msg.content || "";
    if (MENTION_RE.test(content)) return false;

    // attachment or Google Drive link
    return !!msg.attachments?.length || DRIVE_RE.test(content);
}

function onMessage({ message, optimistic }: { message: any; optimistic?: boolean; }) {
    try {
        if (optimistic || !message?.id || !message.channel_id) return;
        if (handled.has(message.id)) return;

        const me = UserStore.getCurrentUser();
        if (!me || !message.author || message.author.id === me.id || message.author.bot) return;

        const channel: any = ChannelStore.getChannel(message.channel_id);
        if (!channel?.parent_id) return; // must be a thread

        const rule = getRules().find(r => r.enabled && r.channelId && r.reply && r.channelId === channel.parent_id);
        if (!rule) return;

        // forum posts: the opening message shares its id with the thread
        if (!settings.store.includeFirstPost && message.id === message.channel_id) return;

        if (!isMatch(message)) return;

        handled.add(message.id);
        if (handled.size > 500) handled.delete(handled.values().next().value!);

        const send = () => {
            const body: any = {
                content: rule.reply,
                nonce: SnowflakeUtils.fromTimestamp(Date.now()),
            };
            if (settings.store.replyToMessage) {
                body.message_reference = {
                    channel_id: message.channel_id,
                    message_id: message.id,
                };
            }
            RestAPI.post({ url: `/channels/${message.channel_id}/messages`, body }).catch(() => { });
        };

        const delay = Math.max(0, Number(settings.store.delayMs) || 0);
        if (delay === 0) return send();
        const t = setTimeout(() => {
            timers.delete(t);
            send();
        }, delay);
        timers.add(t);
    } catch (e) {
        console.error("[ThreadFileReply]", e);
    }
}

export default definePlugin({
    name: "ThreadFileReply",
    description: "Watches threads under one channel per server and replies with a custom message when a normal message (no pings, not a reply) has an attachment or Google Drive link.",
    authors: [{ name: "prueba74848-wq", id: 0n }],
    settings,

    flux: {
        MESSAGE_CREATE: onMessage,
    },

    stop() {
        timers.forEach(clearTimeout);
        timers.clear();
        handled.clear();
    },
});
