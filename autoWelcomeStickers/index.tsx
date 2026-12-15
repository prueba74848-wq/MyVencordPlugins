/*
 * AutoWelcomeStickers - Vencord user plugin
 * Replies to Discord's "X just joined" welcome message with a sticker of your choice.
 */

import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, FluxDispatcher, RestAPI, SnowflakeUtils, UserStore } from "@webpack/common";

const logger = new Logger("AutoWelcomeStickers");

// Discord's "member joined" system message type
const USER_JOIN = 7;

// Sticker used until you set your own in the plugin settings
const DEFAULT_STICKER_ID = "1561728568227012685";

const settings = definePluginSettings({
    stickerIds: {
        type: OptionType.STRING,
        description: "Sticker ID to send. Separate several IDs with commas to pick one at random each time",
        default: DEFAULT_STICKER_ID
    },
    guildIds: {
        type: OptionType.STRING,
        description: "Only greet in these server IDs, separated by commas (leave empty for all servers)",
        default: ""
    },
    minDelay: {
        type: OptionType.NUMBER,
        description: "Minimum delay before sending, in milliseconds",
        default: 1000
    },
    maxDelay: {
        type: OptionType.NUMBER,
        description: "Maximum delay before sending, in milliseconds",
        default: 3000
    },
    debug: {
        type: OptionType.BOOLEAN,
        description: "Log every step to the console (Ctrl+Shift+I > Console, filter: AutoWelcomeStickers)",
        default: true
    }
});

const greeted = new Set<string>();

function dbg(...args: any[]) {
    if (settings.store.debug) logger.info(...args);
}

function parseIds(value: string): string[] {
    return (value ?? "")
        .split(/[\s,;]+/)
        .map(s => s.trim())
        .filter(s => /^\d{15,25}$/.test(s));
}

async function sendSticker(channelId: string, guildId: string | undefined, messageId: string) {
    const stickerIds = parseIds(settings.store.stickerIds);
    if (!stickerIds.length) {
        logger.error("No valid sticker ID set in the plugin settings");
        return;
    }
    const stickerId = stickerIds[Math.floor(Math.random() * stickerIds.length)];

    const reference: Record<string, string> = { channel_id: channelId, message_id: messageId };
    if (guildId) reference.guild_id = guildId;

    dbg("Sending sticker", stickerId, "to", channelId, "replying to", messageId);

    try {
        const res = await RestAPI.post({
            url: `/channels/${channelId}/messages`,
            body: {
                content: "",
                tts: false,
                flags: 0,
                nonce: SnowflakeUtils.fromTimestamp(Date.now()),
                sticker_ids: [stickerId],
                message_reference: reference,
                allowed_mentions: { parse: ["users"], replied_user: true }
            }
        });
        dbg("Sent OK, status", res?.status);
    } catch (e: any) {
        // e.body usually holds Discord's explanation (e.g. "Cannot use this sticker")
        logger.error("Failed to send sticker", e?.status, e?.body ?? e?.message ?? e);
    }
}

function onMessageCreate(event: any) {
    try {
        const message = event?.message;
        if (!message) return;

        // Log every system message type so we can confirm joins arrive at all
        if (message.type !== 0 && message.type !== 19) dbg("MESSAGE_CREATE type", message.type, "in", event.channelId ?? message.channel_id);

        if (event.optimistic || message.type !== USER_JOIN) return;

        const channelId: string | undefined = event.channelId ?? message.channel_id;
        if (!channelId || !message.id) return dbg("Skipped: missing channel/message id");

        const guildId: string | undefined = event.guildId ?? message.guild_id ?? ChannelStore.getChannel(channelId)?.guild_id;

        const allowedGuilds = parseIds(settings.store.guildIds);
        if (allowedGuilds.length && (!guildId || !allowedGuilds.includes(guildId)))
            return dbg("Skipped: guild", guildId, "not in allowed list", allowedGuilds);

        if (greeted.has(message.id)) return dbg("Skipped: already greeted", message.id);
        greeted.add(message.id);

        const authorId = message.author?.id;
        if (!authorId) return dbg("Skipped: no author on join message");
        if (authorId === UserStore.getCurrentUser()?.id) return dbg("Skipped: it's your own join");

        const min = Math.max(0, Number(settings.store.minDelay) || 0);
        const max = Math.max(min, Number(settings.store.maxDelay) || 0);
        const delay = min + Math.random() * (max - min);

        dbg("Join detected for", authorId, "- sending in", Math.round(delay), "ms");
        setTimeout(() => sendSticker(channelId, guildId, message.id), delay);
    } catch (e) {
        logger.error("Failed to handle join message", e);
    }
}

export default definePlugin({
    name: "AutoWelcomeStickers",
    description: "Replies to new member join messages with a sticker of your choice",
    authors: [{ name: "you", id: 0n }],
    settings,

    // Subscribing manually is more reliable than the `flux` field for this event
    start() {
        FluxDispatcher.subscribe("MESSAGE_CREATE", onMessageCreate);
        logger.info("Started, listening for join messages");
    },

    stop() {
        FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessageCreate);
        greeted.clear();
    }
});
