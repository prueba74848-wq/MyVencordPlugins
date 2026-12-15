/*
 * Vencord, a Discord client mod
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { Devs } from "@utils/constants";
import definePlugin, { OptionType } from "@utils/types";
import { Constants, FluxDispatcher, RestAPI, showToast } from "@webpack/common";

interface Rule {
    userId: string;
    guildId: string;
}

const settings = definePluginSettings({
    rules: {
        type: OptionType.COMPONENT,
        description: "User/server blacklist rules",
        component: RulesComponent,
    },
});

// In-memory rule store — persisted via settings.store.rulesJson
function getRules(): Rule[] {
    try {
        return JSON.parse(settings.store.rulesJson || "[]");
    } catch {
        return [];
    }
}

function setRules(rules: Rule[]) {
    settings.store.rulesJson = JSON.stringify(rules);
}

function matches(userId: string, guildId: string): boolean {
    if (!userId || !guildId) return false;
    return getRules().some(r => r.userId === userId && r.guildId === guildId);
}

let pendingDeletes: ReturnType<typeof setTimeout>[] = [];
let deleteQueue: Array<{ channelId: string; messageId: string; }> = [];
let draining = false;

function drainQueue() {
    if (draining || deleteQueue.length === 0) return;
    draining = true;

    const next = () => {
        const item = deleteQueue.shift();
        if (!item) { draining = false; return; }

        RestAPI.del({
            url: Constants.Endpoints.MESSAGE(item.channelId, item.messageId),
        }).catch(() => { }).finally(() => {
            const t = setTimeout(next, 750);
            pendingDeletes.push(t);
        });
    };

    next();
}

function enqueueDelete(channelId: string, messageId: string) {
    deleteQueue.push({ channelId, messageId });
    drainQueue();
}

function onMessageCreate(payload: any) {
    const msg = payload?.message;
    if (!msg) return;

    const authorId: string = msg.author?.id;
    const channelId: string = payload?.channelId ?? msg.channel_id;
    const guildId: string = msg.guild_id ?? payload?.guildId;

    if (!guildId) return;
    if (matches(authorId, guildId)) {
        enqueueDelete(channelId, msg.id);
    }
}

function RulesComponent() {
    const { React } = window.Vencord?.Webpack?.Common ?? {};
    if (!React) return null;

    const [rules, setRulesState] = React.useState<Rule[]>(getRules);
    const [userId, setUserId] = React.useState("");
    const [guildId, setGuildId] = React.useState("");

    const persist = (next: Rule[]) => {
        setRules(next);
        setRulesState([...next]);
    };

    const add = () => {
        if (!userId.trim() || !guildId.trim()) return;
        persist([...rules, { userId: userId.trim(), guildId: guildId.trim() }]);
        setUserId("");
        setGuildId("");
    };

    const remove = (i: number) => {
        const next = rules.filter((_, idx) => idx !== i);
        persist(next);
    };

    // Using raw <input>/<button> because we're in a settings panel —
    // Vencord's own Forms components work here too but this keeps it simple.
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <input
                placeholder="User ID"
                value={userId}
                onChange={e => setUserId(e.currentTarget.value)}
                style={{ background: "var(--input-background)", color: "var(--text-normal)", border: "1px solid var(--input-border)", borderRadius: 4, padding: "6px 10px" }}
            />
            <input
                placeholder="Server (Guild) ID"
                value={guildId}
                onChange={e => setGuildId(e.currentTarget.value)}
                style={{ background: "var(--input-background)", color: "var(--text-normal)", border: "1px solid var(--input-border)", borderRadius: 4, padding: "6px 10px" }}
            />
            <button
                onClick={add}
                style={{ background: "var(--button-positive-background)", color: "#fff", border: "none", borderRadius: 4, padding: "8px 14px", cursor: "pointer", alignSelf: "flex-start" }}
            >
                Add rule
            </button>

            <div style={{ color: "var(--header-primary)", fontWeight: 700, marginTop: 8 }}>
                Rules ({rules.length})
            </div>

            {rules.length === 0
                ? <div style={{ color: "var(--text-muted)" }}>No rules yet.</div>
                : rules.map((r, i) => (
                    <div
                        key={`${r.userId}-${r.guildId}-${i}`}
                        style={{ background: "var(--background-secondary)", borderRadius: 4, padding: "8px 12px", display: "flex", justifyContent: "space-between", alignItems: "center" }}
                    >
                        <div>
                            <div style={{ color: "var(--text-normal)" }}>User {r.userId}</div>
                            <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Server {r.guildId}</div>
                        </div>
                        <button
                            onClick={() => remove(i)}
                            style={{ background: "var(--button-danger-background)", color: "#fff", border: "none", borderRadius: 4, padding: "4px 10px", cursor: "pointer" }}
                        >
                            Remove
                        </button>
                    </div>
                ))
            }
        </div>
    );
}

export default definePlugin({
    name: "AutoDelete",
    description: "Auto-deletes messages from blacklisted users in configured servers. Requires Manage Messages.",
    authors: [Devs.Ven], // replace with your own entry in constants.ts
    tags: ["Moderation"],
    settings,

    start() {
        FluxDispatcher.subscribe("MESSAGE_CREATE", onMessageCreate);
        showToast({ text: "AutoDelete enabled", variant: "success" });
    },

    stop() {
        FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessageCreate);
        pendingDeletes.forEach(clearTimeout);
        pendingDeletes = [];
        deleteQueue = [];
        draining = false;
    },
});
