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

let running = false;
let sweeping = false;

const getParentId = () => settings.store.parentId.trim();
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

/** Every thread under the parent channel that you have joined */
function collectJoinedThreads(parentId: string) {
    const ids = new Set<string>();

    const parent = ChannelStore.getChannel(parentId);
    Object.keys(ActiveJoinedThreadsStore.getActiveJoinedThreadsForParent(parent.guild_id, parentId) ?? {})
        .forEach(id => ids.add(id));

    for (const thread of ChannelStore.getAllThreadsForParent(parentId)) {
        if (JoinedThreadsStore.hasJoined(thread.id)) ids.add(thread.id);
    }

    return [...ids];
}

// Runs once per click: leaves what you have joined right now, then stops
async function sweep() {
    const parentId = getParentId();
    if (!parentId) {
        toast("Set the parent channel ID in the LeaveThreads settings first");
        return;
    }
    if (!ChannelStore.getChannel(parentId)) {
        toast("Channel not found, check the ID", "critical");
        return;
    }
    if (sweeping) return toast("Already leaving threads...");
    sweeping = true;

    try {
        const ids = collectJoinedThreads(parentId);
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

function ParentChannelSettings() {
    const { parentId } = settings.use(["parentId"]);
    const [input, setInput] = useState(parentId);

    const channel = parentId ? ChannelStore.getChannel(parentId) : undefined;
    const guild = channel && GuildStore.getGuild(channel.guild_id);
    const status = !parentId ? "No channel set"
        : !channel ? `Channel not found (${parentId})`
            : `#${channel.name}${guild ? " - " + guild.name : ""}`;

    function save() {
        const id = input.trim();
        if (!/^\d{15,25}$/.test(id)) return toast("That doesn't look like a channel ID", "critical");

        settings.store.parentId = id;
        toast("Parent channel saved", "success");
    }

    return (
        <div className="vc-leave-threads-settings">
            <div style={{ color: "var(--text-default)" }}>Parent channel ID (forum or text channel):</div>
            <TextInput
                value={input}
                placeholder="e.g. 1325923169164333178"
                onChange={(value: string) => setInput(value)}
                onKeyDown={(e: { key: string; }) => e.key === "Enter" && save()}
            />
            <div style={{ color: "var(--text-muted)" }}>Saved: {status}</div>
            <div style={{ display: "flex", gap: 8 }}>
                <Button onClick={save}>Save</Button>
                <Button variant="dangerSecondary" onClick={sweep}>Leave all threads now</Button>
            </div>
        </div>
    );
}

const settings = definePluginSettings({
    parentId: {
        type: OptionType.CUSTOM,
        default: "" as string
    },
    panel: {
        type: OptionType.COMPONENT,
        component: ErrorBoundary.wrap(ParentChannelSettings, { noop: false })
    }
});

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
    description: "Leave every joined thread under a chosen channel with a trash button in the server list",
    authors: [{ name: "prueba74848-wq", id: 0n }],
    tags: ["Servers", "Shortcuts"],
    settings,

    start() {
        running = true;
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
