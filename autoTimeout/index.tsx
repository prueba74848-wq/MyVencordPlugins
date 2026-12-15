import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, GuildStore, PermissionsBits, PermissionStore, RestAPI, showToast } from "@webpack/common";

// Times a listed user out every time they send a message.
//
// Doesn't chain into a permanent mute: while timed out they can't post, so
// nothing re-triggers until the timeout lapses and they speak again.
// Fires in whichever server the message was sent in, provided you hold
// Moderate Members there and the server isn't in the exclusion list.

const MAX_MS = 28 * 24 * 60 * 60 * 1000; // Discord's 28 day cap
const UNITS: Record<string, number> = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };

const settings = definePluginSettings({
    rules: {
        type: OptionType.STRING,
        description:
            'Comma-separated rules: "userId:duration". Duration is like 60s, 5m, 2h, 7d, or "random" (1s–28d). ' +
            'Omit the duration to use the default below. Example: 123456789012345678:5m, 987654321098765432:random',
        default: "",
    },
    defaultDuration: {
        type: OptionType.STRING,
        description: "Default duration when a rule doesn't specify one (e.g. 60s, 5m, 2h, 7d)",
        default: "60s",
    },
    excludedGuilds: {
        type: OptionType.STRING,
        description: "Comma-separated server IDs to skip (all other servers you can moderate are covered)",
        default: "",
    },
});

// Short in-flight guard per (guild, user). Stops a burst of messages sent
// before Discord applies the first timeout from firing one PATCH each and
// extending the mute past the configured duration. It deliberately does NOT
// last for the whole timeout: a timed-out user can't post, so any message that
// arrives after this window means the timeout is no longer active (expired or
// lifted by a mod) and they should be timed out again.
const GUARD_MS = 5000;
const mutedUntil = new Map<string, number>();

function parseDuration(s: string): number | null {
    const m = /^\s*(\d+)\s*([smhd])\s*$/i.exec(s);
    if (!m) return null;
    return Math.min(parseInt(m[1], 10) * UNITS[m[2].toLowerCase()], MAX_MS);
}

function rollDuration(spec: string): number {
    if (spec.toLowerCase() === "random") return 1e3 + Math.floor(Math.random() * (MAX_MS - 1e3));
    return parseDuration(spec) ?? parseDuration(settings.store.defaultDuration) ?? 60e3;
}

function ruleFor(userId: string): string | null {
    for (const entry of settings.store.rules.split(",")) {
        const [id, ...rest] = entry.trim().split(":");
        if (id === userId) return rest.join(":").trim() || settings.store.defaultDuration;
    }
    return null;
}

function isExcluded(guildId: string): boolean {
    return settings.store.excludedGuilds.split(",").some(g => g.trim() === guildId);
}

function canTimeout(guildId: string): boolean {
    const guild = GuildStore.getGuild(guildId);
    return !!guild && PermissionStore.can(PermissionsBits.MODERATE_MEMBERS, guild);
}

async function onMessage({ message, guildId, channelId, optimistic }: any) {
    try {
        if (optimistic || !message) return; // ignore our own local echoes
        const userId = message.author?.id;
        if (!userId) return;

        const spec = ruleFor(userId);
        if (!spec) return;

        const gid = guildId ?? ChannelStore.getChannel(channelId ?? message.channel_id)?.guild_id;
        if (!gid) return; // DM or unresolvable channel
        if (isExcluded(gid) || !canTimeout(gid)) return;

        const key = `${gid}:${userId}`;
        const now = Date.now();
        if ((mutedUntil.get(key) ?? 0) > now) return; // PATCH just sent, still applying

        const ms = rollDuration(spec);
        mutedUntil.set(key, now + GUARD_MS);

        await RestAPI.patch({
            url: `/guilds/${gid}/members/${userId}`,
            body: { communication_disabled_until: new Date(now + ms).toISOString() },
        }).catch(e => {
            mutedUntil.delete(key); // let it retry on the next message
            showToast({
                text: "AutoTimeout failed: " + (e?.body?.message ?? e?.message ?? String(e)),
                variant: "critical",
            });
        });
    } catch { /* never let one event break the listener */ }
}

export default definePlugin({
    name: "AutoTimeout",
    description: "Times listed users out every time they send a message (needs Moderate Members)",
    authors: [{ name: "you", id: 0n }],
    settings,

    flux: {
        MESSAGE_CREATE: onMessage,
    },

    start() {
        mutedUntil.clear();
        showToast({ text: "AutoTimeout: enabled", variant: "success" });
    },

    stop() {
        // Timeouts already applied are left to expire on their own.
        mutedUntil.clear();
    },
});
