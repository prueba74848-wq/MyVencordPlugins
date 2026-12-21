/*
 * Leave Threads - Vencord port of the Kettu plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Logger } from "@utils/Logger";
import { sleep } from "@utils/misc";
import definePlugin, { OptionType } from "@utils/types";
import { ActiveJoinedThreadsStore, ChannelStore, GuildStore, JoinedThreadsStore, RestAPI, showToast, TextInput, useState } from "@webpack/common";

const logger = new Logger("LeaveThreads");

const ID_REGEX = /^\d{15,25}$/;

let running = false;
let sweeping = false;

const getParentIds = (): string[] => settings.store.parentIds ?? [];
const plural = (n: number) => `thread${n === 1 ? "" : "s"}`;

function toast(text: string, variant: "default" | "success" | "critical" = "default") {
    showToast({ text, variant });
}

async function leaveThread(threadId: string) {
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            await RestAPI.del({ url: `/channels/${threadId}/thread-members/@me` });
            return true;
        } catch (e: any) {
            const retryAfter = e?.body?.retry_after;
            if (e?.status === 429 && retryAfter) {
                await sleep(Math.ceil(retryAfter * 1000) + 150);
                continue;
            }
            // already not a member, nothing left to do
            if (e?.status === 404) return true;

            logger.error("Failed to leave", threadId, e?.status, e?.body ?? e);
            return false;
        }
    }
    return false;
}

/** Every thread under the given parent channel that you have joined */
function collectJoinedThreads(parentId: string, into: Set<string>) {
    const parent = ChannelStore.getChannel(parentId);
    if (!parent) return;

    Object.keys(ActiveJoinedThreadsStore.getActiveJoinedThreadsForParent(parent.guild_id, parentId) ?? {})
        .forEach(id => into.add(id));

    for (const thread of ChannelStore.getAllThreadsForParent(parentId)) {
        if (JoinedThreadsStore.hasJoined(thread.id)) into.add(thread.id);
    }
}

// Runs once per click: leaves what you have joined right now under every saved parent, then stops
async function sweep() {
    const parentIds = getParentIds();
    if (!parentIds.length) {
        toast("Add at least one parent channel ID in the LeaveThreads settings first");
        return;
    }

    const found = parentIds.filter(id => ChannelStore.getChannel(id));
    const missing = parentIds.length - found.length;
    if (!found.length) {
        toast("None of the saved channels were found, check the IDs", "critical");
        return;
    }
    if (missing) toast(`${missing} saved channel${missing === 1 ? "" : "s"} not found, skipping`, "critical");

    if (sweeping) return toast("Already leaving threads...");
    sweeping = true;

    try {
        // a Set so a thread is never left twice, even if channels overlap
        const idSet = new Set<string>();
        for (const parentId of found) collectJoinedThreads(parentId, idSet);

        const ids = [...idSet];
        if (!ids.length) {
            toast("No joined threads found");
            return;
        }
        toast(`Leaving ${ids.length} ${plural(ids.length)}...`);

        let left = 0;
        for (const id of ids) {
            if (!running) break;
            if (await leaveThread(id)) left++;
            await sleep(700);
        }
        toast(`Left ${left}/${ids.length} ${plural(ids.length)}`, "success");
    } finally {
        sweeping = false;
    }
}

function describeChannel(id: string) {
    const channel = ChannelStore.getChannel(id);
    if (!channel) return `Channel not found (${id})`;
    const guild = channel.guild_id && GuildStore.getGuild(channel.guild_id);
    return `#${channel.name}${guild ? " - " + guild.name : ""}`;
}

function ParentChannelSettings() {
    const { parentIds } = settings.use(["parentIds"]);
    const [input, setInput] = useState("");

    function add() {
        // accepts several IDs at once, separated by spaces, commas or new lines
        const ids = input.split(/[\s,;]+/).filter(Boolean);
        if (!ids.length) return;

        const bad = ids.filter(id => !ID_REGEX.test(id));
        if (bad.length) return toast(`Not a channel ID: ${bad[0]}`, "critical");

        const next = [...new Set([...parentIds, ...ids])];
        const added = next.length - parentIds.length;
        if (!added) return toast("Already saved");

        settings.store.parentIds = next;
        setInput("");
        toast(`Added ${added} channel${added === 1 ? "" : "s"}`, "success");
    }

    function remove(id: string) {
        settings.store.parentIds = parentIds.filter(p => p !== id);
    }

    return (
        <div className="vc-leave-threads-settings">
            <div style={{ color: "var(--text-default)" }}>Parent channel IDs (forum or text channels, any server):</div>
            <TextInput
                value={input}
                placeholder="e.g. 1325923169164333178 (several IDs allowed, separated by spaces or commas)"
                onChange={(value: string) => setInput(value)}
                onKeyDown={(e: { key: string; }) => e.key === "Enter" && add()}
            />
            <div style={{ color: "var(--text-muted)" }}>
                Saved channels ({parentIds.length}):
            </div>
            {parentIds.length === 0 && (
                <div style={{ color: "var(--text-muted)" }}>No channels set</div>
            )}
            {parentIds.map(id => (
                <div key={id} className="vc-leave-threads-row">
                    <span className="vc-leave-threads-row-label">{describeChannel(id)}</span>
                    <Button size="small" variant="dangerSecondary" onClick={() => remove(id)}>Remove</Button>
                </div>
            ))}
            <div style={{ display: "flex", gap: 8 }}>
                <Button onClick={add}>Add</Button>
                <Button variant="dangerSecondary" onClick={sweep}>Leave all threads now</Button>
            </div>
        </div>
    );
}

const settings = definePluginSettings({
    parentIds: {
        type: OptionType.CUSTOM,
        default: [] as string[]
    },
    // legacy single-channel setting, only kept so it can be migrated to parentIds
    parentId: {
        type: OptionType.CUSTOM,
        default: "" as string
    },
    panel: {
        type: OptionType.COMPONENT,
        component: ErrorBoundary.wrap(ParentChannelSettings, { noop: false })
    }
});

function migrateLegacySetting() {
    const legacy = (settings.store.parentId ?? "").trim();
    if (!legacy) return;

    const current = getParentIds();
    if (!current.includes(legacy)) settings.store.parentIds = [...current, legacy];
    settings.store.parentId = "";
}

// The server list API can only add things above the servers, so this button is placed
// in the DOM by hand, as the last thing under the "Add a Server" and "Discover" buttons.
let button: HTMLButtonElement | null = null;
let observer: MutationObserver | null = null;
let frame = 0;

function createButton() {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "vc-leave-threads-button";
    el.title = "Leave all threads";
    el.setAttribute("aria-label", "Leave all threads");
    el.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M15 3.999V2H9V3.999H3V5.999H21V3.999H15Z"/><path fill="currentColor" d="M5 6.99902V18.999C5 20.101 5.897 20.999 7 20.999H17C18.103 20.999 19 20.101 19 18.999V6.99902H5ZM11 17H9V11H11V17ZM15 17H13V11H15V17Z"/></svg>';
    el.addEventListener("click", sweep);
    return el;
}

function findContainer() {
    const nav = document.querySelector('[data-list-id="guildsnav"]');
    if (!nav) return null;

    const create = nav.querySelector('[data-list-item-id*="create-join"]');
    const discover = nav.querySelector('[data-list-item-id*="discover"]');

    // the closest element holding both bottom buttons
    let container = discover?.parentElement;
    while (container && container !== nav && create && !container.contains(create))
        container = container.parentElement;

    return container ?? nav;
}

function placeButton() {
    frame = 0;
    const container = findContainer();
    if (button && container && container.lastElementChild !== button)
        container.append(button);
}

// Discord re-renders the list, so put the button back whenever it moves or disappears
function schedulePlacement() {
    frame ||= requestAnimationFrame(placeButton);
}

export default definePlugin({
    name: "LeaveThreads",
    description: "Leave every joined thread under your chosen channels with a trash button in the server list",
    authors: [{ name: "prueba74848-wq", id: 0n }],
    tags: ["Servers", "Shortcuts"],
    settings,

    start() {
        running = true;
        migrateLegacySetting();
        button = createButton();
        observer = new MutationObserver(schedulePlacement);
        observer.observe(document.body, { childList: true, subtree: true });
        placeButton();
    },

    stop() {
        running = false;
        observer?.disconnect();
        cancelAnimationFrame(frame);
        frame = 0;
        button?.remove();
        observer = button = null;
    }
});
