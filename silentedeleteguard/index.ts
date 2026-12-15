import definePlugin from "@utils/types";
import { FluxDispatcher, MessageStore } from "@webpack/common";

// ---- options ----
const NOTE_TEXT = "This message was deleted silently";
const MAX_TRACKED = 300; // protected messages remembered (oldest are forgotten first)

// original messageId -> channelId
const protectedMsgs = new Map<string, string>();
let alerted = false;

function reportOnce(where: string, e: any) {
    console.error(`[SilentDeleteGuard] ${where}`, e);
    if (alerted) return;
    alerted = true;
    alert(`[SilentDeleteGuard → ${where}] died\n${e?.stack}`);
}

// the fake "automod blocked this" event that makes Discord keep the message and show a note
function placeholder(channelId: string, id: string) {
    return {
        type: "MESSAGE_EDIT_FAILED_AUTOMOD",
        messageData: {
            type: 1,
            message: { channelId, messageId: id },
        },
        errorResponseBody: {
            code: 200000,
            message: NOTE_TEXT,
        },
    };
}

// turns the event object into another event, in place (interceptors can't return a new event)
function replaceEvent(event: any, next: Record<string, any>) {
    for (const key of Object.keys(event)) delete event[key];
    Object.assign(event, next);
}

// SilentDelete signature: a MESSAGE_CREATE whose nonce equals the ID of a message that is
// already delivered (not one of our own optimistic "SENDING" messages), from the same author,
// with a different real ID. Normally this only happens for your own pending messages.
function handleCreate(event: any) {
    const msg = event.message;
    if (!msg || !msg.nonce || !msg.id) return;
    if (String(msg.nonce) === String(msg.id)) return;

    const channelId = msg.channel_id || event.channelId;
    if (!channelId) return;

    const existing: any = MessageStore.getMessage(channelId, String(msg.nonce));
    if (!existing || existing.id !== String(msg.nonce)) return;
    if (existing.state === "SENDING" || existing.state === "SEND_FAILED") return;
    if (existing.author?.id !== msg.author?.id) return;

    // remember the original so its later delete is turned into a "kept" note
    protectedMsgs.set(existing.id, channelId);
    if (protectedMsgs.size > MAX_TRACKED) protectedMsgs.delete(protectedMsgs.keys().next().value!);

    // strip the nonce so the placeholder can't overwrite the original in the store.
    // the placeholder then shows up as its own message and is removed by its own delete.
    msg.nonce = undefined;
}

function handleDelete(event: any) {
    if (!event.id || !event.channelId) return;
    if (!protectedMsgs.has(event.id)) return; // normal deletes (and the placeholder's) go through
    protectedMsgs.delete(event.id);
    replaceEvent(event, placeholder(event.channelId, event.id));
}

function handleBulkDelete(event: any) {
    const ids: string[] = Array.isArray(event.ids) ? event.ids : [];
    if (!ids.length || !event.channelId) return;

    const keep = ids.filter(id => protectedMsgs.has(id));
    if (!keep.length) return;

    const drop = ids.filter(id => !protectedMsgs.has(id));
    for (const id of keep) protectedMsgs.delete(id);

    const channelId: string = event.channelId;
    let rest: string[];
    if (drop.length) {
        event.ids = drop;
        rest = keep;
    } else {
        replaceEvent(event, placeholder(channelId, keep[0]));
        rest = keep.slice(1);
    }

    // the remaining placeholders are sent right after this dispatch finishes, never inside it
    if (rest.length) {
        setTimeout(() => {
            for (const id of rest) {
                try {
                    FluxDispatcher.dispatch(placeholder(channelId, id) as any);
                } catch (e) {
                    console.error("[SilentDeleteGuard] bulk placeholder", e);
                }
            }
        }, 0);
    }
}

function interceptor(event: any) {
    try {
        switch (event?.type) {
            case "MESSAGE_CREATE": handleCreate(event); break;
            case "MESSAGE_DELETE": handleDelete(event); break;
            case "MESSAGE_DELETE_BULK": handleBulkDelete(event); break;
        }
    } catch (e) {
        reportOnce("dispatcher interceptor", e);
    }
    // never cancel the event: we only modify it in place
    return false;
}

export default definePlugin({
    name: "SilentDeleteGuard",
    description: "Keeps messages that are removed with the nonce-swap silent delete trick, and shows a note instead.",
    authors: [{ name: "you", id: 0n }],

    start() {
        (FluxDispatcher as any).addInterceptor(interceptor);
    },

    stop() {
        const list: any[] | undefined = (FluxDispatcher as any)._interceptors;
        const i = list?.indexOf(interceptor) ?? -1;
        if (i !== -1) list!.splice(i, 1);
        protectedMsgs.clear();
    },
});
