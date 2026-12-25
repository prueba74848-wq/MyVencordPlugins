/*
 * SendGuide - Vencord user plugin
 * Right-click any message -> "Send guide" -> PS4 or PS5 -> pick one, and that guide message is
 * forwarded into the channel you are in.
 */

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, Constants, Menu, RestAPI, showToast, SnowflakeUtils } from "@webpack/common";

type Platform = "ps4" | "ps5";

const PLATFORMS: { id: Platform; label: string }[] = [
    { id: "ps4", label: "PS4" },
    { id: "ps5", label: "PS5" }
];

// ps4Id here is only the default; the IDs in the plugin settings win.
// A guide without ps5Setting doesn't exist for PS5 (Quick codes).
const GUIDES = [
    { key: "resign", label: "Resign", ps4Setting: "resignId", ps5Setting: "ps5ResignId", ps4Id: "1581777699628650658" },
    { key: "reregion", label: "Reregion", ps4Setting: "reregionId", ps5Setting: "ps5ReregionId", ps4Id: "1581777637947215883" },
    { key: "decrypt", label: "Decrypt", ps4Setting: "decryptId", ps5Setting: "ps5DecryptId", ps4Id: "1581777541012656369" },
    { key: "encrypt", label: "Encrypt", ps4Setting: "encryptId", ps5Setting: "ps5EncryptId", ps4Id: "1581777471727083713" },
    { key: "account-id", label: "Account ID (hex)", ps4Setting: "accountIdId", ps5Setting: "ps5AccountIdId", ps4Id: "1581776858217713742" },
    { key: "quick-codes", label: "Quick codes (gundawg)", ps4Setting: "quickCodesId", ps5Setting: undefined, ps4Id: "1581776792128061573" }
] as const;

type Guide = typeof GUIDES[number];

const guidesFor = (platform: Platform) => GUIDES.filter(g => platform === "ps4" || g.ps5Setting);

// The message ID for a guide: an empty PS4 box falls back to the original ID, an empty PS5 box means "not set yet".
const idOf = (g: Guide, platform: Platform): string => {
    const store = settings.store as any;
    if (platform === "ps4") return String(store[g.ps4Setting] ?? "").trim() || g.ps4Id;
    return g.ps5Setting ? String(store[g.ps5Setting] ?? "").trim() : "";
};

const settings = definePluginSettings({
    resignId: { type: OptionType.STRING, description: "PS4 Resign guide: message ID", default: GUIDES[0].ps4Id },
    reregionId: { type: OptionType.STRING, description: "PS4 Reregion guide: message ID", default: GUIDES[1].ps4Id },
    decryptId: { type: OptionType.STRING, description: "PS4 Decrypt guide: message ID", default: GUIDES[2].ps4Id },
    encryptId: { type: OptionType.STRING, description: "PS4 Encrypt guide: message ID", default: GUIDES[3].ps4Id },
    accountIdId: { type: OptionType.STRING, description: "PS4 Account ID (hex) guide: message ID", default: GUIDES[4].ps4Id },
    quickCodesId: { type: OptionType.STRING, description: "PS4 Quick codes (gundawg) guide: message ID", default: GUIDES[5].ps4Id },
    ps5ResignId: { type: OptionType.STRING, description: "PS5 Resign guide: message ID", default: "" },
    ps5ReregionId: { type: OptionType.STRING, description: "PS5 Reregion guide: message ID", default: "" },
    ps5DecryptId: { type: OptionType.STRING, description: "PS5 Decrypt guide: message ID", default: "" },
    ps5EncryptId: { type: OptionType.STRING, description: "PS5 Encrypt guide: message ID", default: "" },
    ps5AccountIdId: { type: OptionType.STRING, description: "PS5 Account ID (hex) guide: message ID", default: "" },
    guideChannelId: {
        type: OptionType.STRING,
        description:
            "Channel ID of the DM that holds the guide messages. Optional: if empty, the plugin looks " +
            "through your open DMs the first time.",
        default: ""
    }
});

// where each guide message lives, remembered after the first lookup
const CACHE_KEY = "SendGuide_channels";

type Variant = "default" | "success" | "critical";

function toast(text: string, variant: Variant = "default") {
    showToast({ text, variant, position: "bottom" });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Returns the IDs of the messages around messageId in a channel ([] if it can't be read)
async function idsAround(channelId: string, messageId: string): Promise<string[]> {
    try {
        const { body } = await RestAPI.get({
            url: Constants.Endpoints.MESSAGES(channelId),
            query: { around: messageId, limit: 100 }
        });
        return (body ?? []).map((m: any) => m.id);
    } catch {
        return [];
    }
}

// Forwarding needs the channel of the message, not only its ID. The guides are in a DM, so
// look through the DMs that have had a message since the guide was posted.
async function findSourceChannel(messageId: string): Promise<string | null> {
    const cache: Record<string, string> = (await DataStore.get(CACHE_KEY)) ?? {};

    const set = settings.store.guideChannelId.trim();
    if (set && (await idsAround(set, messageId)).includes(messageId)) return set;
    if (cache[messageId]) return cache[messageId];

    const dms = (ChannelStore.getSortedPrivateChannels() as any[])
        .filter(c => c.lastMessageId && BigInt(c.lastMessageId) >= BigInt(messageId));

    for (const dm of dms) {
        const ids = await idsAround(dm.id, messageId);
        if (ids.includes(messageId)) {
            // the other guides are usually in the same DM, so remember those too
            for (const p of PLATFORMS)
                for (const g of guidesFor(p.id)) {
                    const id = idOf(g, p.id);
                    if (id && ids.includes(id)) cache[id] = dm.id;
                }
            await DataStore.set(CACHE_KEY, cache);
            return dm.id;
        }
        await sleep(300); // go easy on Discord's rate limit
    }

    return null;
}

async function sendGuide(guide: Guide, platform: Platform, targetId: string) {
    const name = `${platform.toUpperCase()} ${guide.label}`;
    try {
        const messageId = idOf(guide, platform);
        if (!messageId) {
            return toast(`The ${name} message ID isn't set in the plugin settings`, "critical");
        }
        if (!/^\d{15,25}$/.test(messageId)) {
            return toast(`The ${name} message ID in the plugin settings isn't a valid ID`, "critical");
        }
        const sourceId = await findSourceChannel(messageId);
        if (!sourceId) {
            return toast("Guide not found in your DMs. Open that DM, or put its channel ID in the plugin settings", "critical");
        }

        const source: any = ChannelStore.getChannel(sourceId);
        await RestAPI.post({
            url: Constants.Endpoints.MESSAGES(targetId),
            body: {
                content: "",
                nonce: SnowflakeUtils.fromTimestamp(Date.now()),
                message_reference: {
                    type: 1, // 1 = forward
                    message_id: messageId,
                    channel_id: sourceId,
                    guild_id: source?.guild_id
                }
            }
        });
    } catch (e: any) {
        console.error("[SendGuide] failed", e);
        toast(`Couldn't send the ${name} guide: ${e?.body?.message ?? e?.message ?? e}`, "critical");
    }
}

const patch: NavContextMenuPatchCallback = (children, { message }: any) => {
    if (!message?.channel_id) return;
    children.push(
        <Menu.MenuGroup id="vc-send-guide-group">
            <Menu.MenuItem id="vc-send-guide" label="Send guide">
                {PLATFORMS.map(p => (
                    <Menu.MenuItem key={p.id} id={`vc-send-guide-${p.id}`} label={p.label}>
                        {guidesFor(p.id).map(g => {
                            const isSet = !!idOf(g, p.id);
                            return (
                                <Menu.MenuItem
                                    key={g.key}
                                    id={`vc-send-guide-${p.id}-${g.key}`}
                                    label={isSet ? g.label : `${g.label} (not set)`}
                                    disabled={!isSet}
                                    action={() => sendGuide(g, p.id, message.channel_id)}
                                />
                            );
                        })}
                    </Menu.MenuItem>
                ))}
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
};

export default definePlugin({
    name: "SendGuide",
    description: "Adds a \"Send guide\" option to the message right-click menu (PS4 or PS5, then the guide) that forwards a saved guide message into the current channel",
    authors: [{ name: "zxijz", id: 0n }],
    settings,
    contextMenus: {
        message: patch
    }
});
