/*
 * SendGuide - Vencord user plugin
 * Right-click any message -> "Send guide" -> pick one, and that guide message is
 * forwarded into the channel you are in.
 */

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, Constants, Menu, RestAPI, showToast, SnowflakeUtils } from "@webpack/common";

// messageId here is only the default; the IDs in the plugin settings win
const GUIDES = [
    { key: "resign", label: "Resign", setting: "resignId", messageId: "1581777699628650658" },
    { key: "reregion", label: "Reregion", setting: "reregionId", messageId: "1581777637947215883" },
    { key: "decrypt", label: "Decrypt", setting: "decryptId", messageId: "1581777541012656369" },
    { key: "encrypt", label: "Encrypt", setting: "encryptId", messageId: "1581777471727083713" },
    { key: "account-id", label: "Account ID (hex)", setting: "accountIdId", messageId: "1581776858217713742" },
    { key: "quick-codes", label: "Quick codes (gundawg)", setting: "quickCodesId", messageId: "1581776792128061573" }
] as const;

type Guide = typeof GUIDES[number];

// the ID currently set in the plugin settings (falls back to the default if left empty)
const idOf = (g: Guide): string => String((settings.store as any)[g.setting] ?? "").trim() || g.messageId;

const settings = definePluginSettings({
    resignId: { type: OptionType.STRING, description: "Resign guide: message ID", default: GUIDES[0].messageId },
    reregionId: { type: OptionType.STRING, description: "Reregion guide: message ID", default: GUIDES[1].messageId },
    decryptId: { type: OptionType.STRING, description: "Decrypt guide: message ID", default: GUIDES[2].messageId },
    encryptId: { type: OptionType.STRING, description: "Encrypt guide: message ID", default: GUIDES[3].messageId },
    accountIdId: { type: OptionType.STRING, description: "Account ID (hex) guide: message ID", default: GUIDES[4].messageId },
    quickCodesId: { type: OptionType.STRING, description: "Quick codes (gundawg) guide: message ID", default: GUIDES[5].messageId },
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
            for (const g of GUIDES)
                if (ids.includes(idOf(g))) cache[idOf(g)] = dm.id;
            await DataStore.set(CACHE_KEY, cache);
            return dm.id;
        }
        await sleep(300); // go easy on Discord's rate limit
    }

    return null;
}

async function sendGuide(guide: Guide, targetId: string) {
    try {
        const messageId = idOf(guide);
        if (!/^\d{15,25}$/.test(messageId)) {
            return toast(`The ${guide.label} message ID in the plugin settings isn't a valid ID`, "critical");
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
        toast(`Couldn't send the ${guide.label} guide: ${e?.body?.message ?? e?.message ?? e}`, "critical");
    }
}

const patch: NavContextMenuPatchCallback = (children, { message }: any) => {
    if (!message?.channel_id) return;
    children.push(
        <Menu.MenuGroup id="vc-send-guide-group">
            <Menu.MenuItem id="vc-send-guide" label="Send guide">
                {GUIDES.map(g => (
                    <Menu.MenuItem
                        key={g.key}
                        id={`vc-send-guide-${g.key}`}
                        label={g.label}
                        action={() => sendGuide(g, message.channel_id)}
                    />
                ))}
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
};

export default definePlugin({
    name: "SendGuide",
    description: "Adds a \"Send guide\" option to the message right-click menu that forwards a saved guide message into the current channel",
    authors: [{ name: "zxijz", id: 0n }],
    settings,
    contextMenus: {
        message: patch
    }
});
