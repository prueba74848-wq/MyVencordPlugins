/*
 * Vencord userplugin: ThreadFileReply
 * Port of the Vendetta/Kettu plugin "Thread File Reply".
 * Any number of parent channels can be watched, in any number of servers (several per server too).
 */

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import definePlugin, { OptionType } from "@utils/types";
import { ChannelStore, GuildStore, RestAPI, showToast, SnowflakeUtils, TextInput, useState, UserStore } from "@webpack/common";

const DRIVE_RE = /https?:\/\/(?:drive|docs|drive\.usercontent)\.google\.com\/\S+/i;
const MENTION_RE = /<@[!&]?\d+>|@everyone|@here/;
const ID_RE = /^\d{15,25}$/;

interface Rule {
    enabled: boolean;
    channelId: string;
    reply: string;
}

const handled = new Set<string>();
const timers = new Set<ReturnType<typeof setTimeout>>();

function toast(text: string, variant: "default" | "success" | "critical" = "default") {
    showToast({ text, variant });
}

// ---- rules storage ----
// The rules are kept as one JSON string. A plain string is the most reliable thing to persist
// (nested objects inside the settings proxy don't always get written to disk).
function parseRules(raw: unknown): Rule[] {
    try {
        const data = JSON.parse(String(raw ?? "[]"));
        if (!Array.isArray(data)) return [];
        return data
            .filter(r => r && typeof r.channelId === "string" && r.channelId)
            .map(r => ({
                enabled: r.enabled !== false,
                channelId: String(r.channelId),
                reply: String(r.reply ?? "")
            }));
    } catch {
        return [];
    }
}

function describeChannel(id: string) {
    const channel: any = ChannelStore.getChannel(id);
    if (!channel) return `Channel not found (${id})`;
    const guild = channel.guild_id && GuildStore.getGuild(channel.guild_id);
    return `#${channel.name}${guild ? " - " + guild.name : ""}`;
}

function RuleRow({ rule, onSave, onRemove }: {
    rule: Rule;
    onSave: (rule: Rule) => void;
    onRemove: () => void;
}) {
    const [reply, setReply] = useState(rule.reply);
    const dirty = reply !== rule.reply;

    return (
        <div
            style={{
                display: "flex",
                flexDirection: "column",
                gap: 6,
                padding: 8,
                borderRadius: 6,
                background: "var(--background-base-low)"
            }}
        >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ color: "var(--text-default)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {describeChannel(rule.channelId)}
                </span>
                <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                    <Button
                        size="small"
                        variant={rule.enabled ? "primary" : "secondary"}
                        onClick={() => onSave({ ...rule, enabled: !rule.enabled })}
                    >
                        {rule.enabled ? "Enabled" : "Disabled"}
                    </Button>
                    <Button size="small" variant="dangerSecondary" onClick={onRemove}>Remove</Button>
                </div>
            </div>
            <TextInput
                value={reply}
                placeholder="Reply message"
                onChange={(value: string) => setReply(value)}
                onKeyDown={(e: { key: string; }) => e.key === "Enter" && dirty && onSave({ ...rule, reply })}
            />
            {dirty && (
                <div>
                    <Button size="small" onClick={() => onSave({ ...rule, reply })}>Save reply</Button>
                </div>
            )}
        </div>
    );
}

function RulesSettings() {
    const { rulesJson } = settings.use(["rulesJson"]);
    const rules = parseRules(rulesJson);

    const [ids, setIds] = useState("");
    const [reply, setReply] = useState("");

    const save = (next: Rule[]) => {
        settings.store.rulesJson = JSON.stringify(next);
    };

    function add() {
        // one rule per channel ID, all with the same reply
        const list = [...new Set(ids.split(/[\s,;]+/).filter(Boolean))];
        if (!list.length) return toast("Enter at least one parent channel ID", "critical");

        const bad = list.find(id => !ID_RE.test(id));
        if (bad) return toast(`Not a channel ID: ${bad}`, "critical");
        if (!reply.trim()) return toast("Enter the reply message", "critical");

        const existing = new Set(rules.map(r => r.channelId));
        const fresh = list.filter(id => !existing.has(id));
        if (!fresh.length) return toast("Those channels already have a rule");

        save([...rules, ...fresh.map(channelId => ({ enabled: true, channelId, reply: reply.trim() }))]);
        setIds("");
        setReply("");
        toast(`Added ${fresh.length} rule${fresh.length === 1 ? "" : "s"}`, "success");
    }

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ color: "var(--text-default)" }}>Watched parent channels ({rules.length}):</div>
            {rules.length === 0 && <div style={{ color: "var(--text-muted)" }}>None yet, add one below</div>}

            {rules.map(r => (
                <RuleRow
                    key={r.channelId}
                    rule={r}
                    onSave={updated => save(rules.map(x => x.channelId === r.channelId ? updated : x))}
                    onRemove={() => save(rules.filter(x => x.channelId !== r.channelId))}
                />
            ))}

            <div style={{ color: "var(--text-default)", marginTop: 12 }}>Add a parent channel</div>
            <div style={{ color: "var(--text-muted)" }}>
                Any server, as many as you like. To add several channels with the same reply, put all their IDs in the first box.
            </div>
            <TextInput
                value={ids}
                placeholder="Parent channel ID(s), separated by spaces or commas"
                onChange={(value: string) => setIds(value)}
            />
            <TextInput
                value={reply}
                placeholder="Reply message"
                onChange={(value: string) => setReply(value)}
                onKeyDown={(e: { key: string; }) => e.key === "Enter" && add()}
            />
            <div>
                <Button onClick={add}>Add</Button>
            </div>
        </div>
    );
}

const settings = definePluginSettings({
    rulesJson: {
        type: OptionType.CUSTOM,
        default: "[]" as string
    },
    rulesPanel: {
        type: OptionType.COMPONENT,
        component: ErrorBoundary.wrap(RulesSettings, { noop: false })
    },

    // legacy two-server settings, only kept so they can be migrated into the rules
    enabled1: { type: OptionType.CUSTOM, default: true as boolean },
    channelId1: { type: OptionType.CUSTOM, default: "" as string },
    reply1: { type: OptionType.CUSTOM, default: "" as string },
    enabled2: { type: OptionType.CUSTOM, default: true as boolean },
    channelId2: { type: OptionType.CUSTOM, default: "" as string },
    reply2: { type: OptionType.CUSTOM, default: "" as string },

    delayMs: { type: OptionType.NUMBER, description: "Delay before replying (ms)", default: 1000 },
    includeFirstPost: { type: OptionType.BOOLEAN, description: "Include the thread's first post", default: true },
    replyToMessage: { type: OptionType.BOOLEAN, description: "Send as a reply to the message", default: false },
});

// parsed once per change instead of once per message
let cachedRaw: string | null = null;
let cachedRules: Rule[] = [];

function getRules(): Rule[] {
    const raw = String(settings.store.rulesJson ?? "[]");
    if (raw !== cachedRaw) {
        cachedRaw = raw;
        cachedRules = parseRules(raw);
    }
    return cachedRules;
}

function migrateLegacySettings() {
    const s: any = settings.store;
    const migrated: Rule[] = [];

    for (const n of [1, 2]) {
        const channelId = String(s[`channelId${n}`] ?? "").trim();
        if (!channelId) continue;
        migrated.push({
            enabled: s[`enabled${n}`] !== false,
            channelId,
            reply: String(s[`reply${n}`] ?? "")
        });
        s[`channelId${n}`] = "";
        s[`reply${n}`] = "";
    }

    if (!migrated.length) return;
    const current = parseRules(s.rulesJson);
    const existing = new Set(current.map(r => r.channelId));
    s.rulesJson = JSON.stringify([...current, ...migrated.filter(r => !existing.has(r.channelId))]);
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

        const rule = getRules().find(r => r.enabled && r.reply && r.channelId === channel.parent_id);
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
    description: "Watches threads under any number of parent channels (several per server, several servers) and replies with a custom message when a normal message (no pings, not a reply) has an attachment or Google Drive link.",
    authors: [{ name: "prueba74848-wq", id: 0n }],
    settings,

    flux: {
        MESSAGE_CREATE: onMessage,
    },

    start() {
        migrateLegacySettings();
    },

    stop() {
        timers.forEach(clearTimeout);
        timers.clear();
        handled.clear();
        cachedRaw = null;
    },
});
