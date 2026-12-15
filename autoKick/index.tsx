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

let kickQueue: Array<{ guildId: string; userId: string; }> = [];
let pendingKicks: ReturnType<typeof setTimeout>[] = [];
let draining = false;

function drainQueue() {
    if (draining || kickQueue.length === 0) return;
    draining = true;

    const next = () => {
        const item = kickQueue.shift();
        if (!item) { draining = false; return; }

        RestAPI.del({
            url: Constants.Endpoints.GUILD_MEMBER(item.guildId, item.userId),
        }).catch(() => { }).finally(() => {
            const t = setTimeout(next, 750);
            pendingKicks.push(t);
        });
    };

    next();
}

function enqueueKick(guildId: string, userId: string) {
    kickQueue.push({ guildId, userId });
    drainQueue();
}

/** Kick every blacklisted user from every rule on load. 404s are silently ignored. */
function sweep() {
    for (const rule of getRules()) {
        enqueueKick(rule.guildId, rule.userId);
    }
}

function onMemberAdd(payload: any) {
    const guildId: string = payload?.guildId ?? payload?.guild_id;
    const userId: string = payload?.user?.id ?? payload?.member?.user?.id;
    if (matches(userId, guildId)) {
        enqueueKick(guildId, userId);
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
        persist(rules.filter((_, idx) => idx !== i));
    };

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
    name: "AutoKick",
    description: "Kicks blacklisted users on load and whenever they join configured servers. Requires Kick Members.",
    authors: [Devs.Ven], // replace with your own entry in constants.ts
    tags: ["Moderation"],
    settings,

    start() {
        sweep();
        FluxDispatcher.subscribe("GUILD_MEMBER_ADD", onMemberAdd);
        const count = getRules().length;
        showToast({ text: `AutoKick enabled (${count} rule${count === 1 ? "" : "s"})`, variant: "success" });
    },

    stop() {
        FluxDispatcher.unsubscribe("GUILD_MEMBER_ADD", onMemberAdd);
        pendingKicks.forEach(clearTimeout);
        pendingKicks = [];
        kickQueue = [];
        draining = false;
    },
});
