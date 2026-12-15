import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { showNotification } from "@api/Notifications";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import type { CloudUpload as TCloudUpload } from "@vencord/discord-types";
import { CloudUploadPlatform } from "@vencord/discord-types/enums";
import { findLazy } from "@webpack";
import { ChannelStore, Constants, Menu, RestAPI, showToast, SnowflakeUtils } from "@webpack/common";

const CloudUpload: typeof TCloudUpload = findLazy(m => m.prototype?.trackUploadFinished);
const Native = VencordNative.pluginHelpers.PS4SaveToolCLI as PluginNative<typeof import("./native")>;

const settings = definePluginSettings({
    channelId: { type: OptionType.STRING, description: "channel (or thread) to watch", default: "" },
    prefix: { type: OptionType.STRING, description: "a message must start with this to be picked up, e.g. \"!ps4 decrypt\"", default: "!ps4" },
    allowedUserIds: { type: OptionType.STRING, description: "only react to these user IDs, comma separated (empty = anyone in that channel)", default: "" },
    pythonPath: { type: OptionType.STRING, description: "python that runs the tool (empty = python on Windows, python3 elsewhere)", default: "" },
    cliPath: { type: OptionType.STRING, description: "full path to ps4cli.py", default: "" },
    defaultAccount: { type: OptionType.STRING, description: "account (hex id or PSN name) used by resign/encrypt when the message does not give one", default: "" },
    npsso: { type: OptionType.STRING, description: "PSN token, only needed for PSN names (kept in memory of the helper, not printed)", default: "" },
    maxDownloadMB: { type: OptionType.NUMBER, description: "refuse messages whose attachments add up to more than this", default: 400 },
    maxUploadMB: { type: OptionType.NUMBER, description: "biggest result to attach (your Discord upload limit); bigger ones are saved to Downloads", default: 10 },
    autoSend: { type: OptionType.BOOLEAN, description: "send the finished file as a reply right away, no click needed (off = notification + right-click > Send result)", default: true }
});

type Variant = "default" | "success" | "critical";
const toast = (text: string, variant: Variant = "default") => showToast({ text, variant, position: "bottom" });

interface Pending { id: string; channelId: string; message: any; op: string; status: "running" | "ready" | "failed" | "sent"; name?: string; size?: number; summary?: string; }
const pending = new Map<string, Pending>();

// "!ps4 decrypt" | "!ps4 encrypt [who]" | "!ps4 resign [who]" | "!ps4 reregion CUSA12345 [who]"
function parse(content: string): { op: string; args: string[]; } | null {
    const prefix = settings.store.prefix.trim();
    let text = (content ?? "").trim();
    if (prefix) {
        if (!text.toLowerCase().startsWith(prefix.toLowerCase())) return null;
        text = text.slice(prefix.length);
    }
    const [word, ...rest] = text.trim().split(/\s+/).filter(Boolean);
    const dflt = settings.store.defaultAccount.trim();
    const who = (rest[0] ?? dflt ?? "").trim();
    switch ((word ?? "").toLowerCase()) {
        case "decrypt": return { op: "decrypt", args: [] };
        case "encrypt":
            return who ? { op: "encrypt", args: ["--who", who] } : { op: "encrypt_keep_psn", args: [] };
        case "resign": return who ? { op: "resign", args: ["--who", who] } : null;
        case "reregion": {
            const tid = (rest[0] ?? "").toUpperCase();
            if (!/^CUSA\d{5}$/.test(tid)) return null;
            const w = (rest[1] ?? dflt).trim();
            return { op: "reregion", args: ["--title-id", tid, ...(w ? ["--who", w] : [])] };
        }
        default: return null;
    }
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|avif|heic|svg)$/i;
function saveAttachments(message: any): { name: string; url: string; }[] {
    return (message?.attachments ?? [])
        .filter((a: any) => !(a.content_type?.startsWith("image/") || IMAGE_EXT.test(a.filename ?? "")))
        .map((a: any) => ({ name: a.filename, url: a.url }));
}

async function handle(message: any) {
    const s = settings.store;
    const watch = s.channelId.trim();
    if (!watch || message.channel_id !== watch || pending.has(message.id)) return;
    const allowed = s.allowedUserIds.split(",").map(x => x.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(String(message.author?.id))) return;
    const cmd = parse(message.content);
    if (!cmd) return;
    const attachments = saveAttachments(message);
    if (!attachments.length) return;
    if (!s.cliPath.trim()) return toast("PS4 CLI: set the path to ps4cli.py in the plugin settings", "critical");

    const p: Pending = { id: message.id, channelId: message.channel_id, message, op: cmd.op, status: "running" };
    pending.set(p.id, p);
    toast(`PS4 CLI: ${cmd.op} running...`);
    try {
        const r: any = await Native.processJob({
            id: p.id, python: s.pythonPath, cli: s.cliPath, op: cmd.op, args: cmd.args, attachments,
            npsso: s.npsso.trim(), maxDownloadMB: s.maxDownloadMB
        });
        if (!r.ok) {
            p.status = "failed";
            toast(`PS4 CLI ${cmd.op} failed: ${r.error}`, "critical");
            return;
        }
        Object.assign(p, { status: "ready", name: r.name, size: r.size, summary: r.summary });
        if (s.autoSend) {
            await sendResult(p.id);
            return;
        }
        showNotification({
            title: `PS4 result ready (${cmd.op})`,
            body: `${r.summary}\nClick here to send it as a reply, or right-click the message > PS4 CLI > Send result.`,
            onClick: () => sendResult(p.id),
            noPersist: false
        });
    } catch (e: any) {
        p.status = "failed";
        toast(`PS4 CLI failed: ${e?.message ?? e}`, "critical");
    }
}

async function sendMessage(channel: any, message: any, content: string, attachments: any[]) {
    await RestAPI.post({
        url: Constants.Endpoints.MESSAGES(channel.id),
        body: {
            content,
            channel_id: channel.id,
            nonce: SnowflakeUtils.fromTimestamp(Date.now()),
            sticker_ids: [],
            type: 0,
            attachments,
            message_reference: { message_id: message.id, channel_id: channel.id, guild_id: channel.guild_id, fail_if_not_exists: false },
            allowed_mentions: { parse: [], replied_user: false }
        }
    });
}

// Runs automatically when the job finishes (autoSend), or from a click (notification or menu) when autoSend is off.
async function sendResult(id: string) {
    const p = pending.get(id);
    if (!p || p.status !== "ready") return toast("PS4 CLI: nothing ready for that message", "critical");
    const maxBytes = Math.floor(settings.store.maxUploadMB * 1048576);
    if ((p.size ?? 0) > maxBytes) {
        const r: any = await Native.saveToDownloads(id);
        return r.ok ? toast(`PS4 CLI: result is too big for Discord, saved to ${r.path}`) : toast(r.error, "critical");
    }
    const got: any = await Native.takeResult(id);
    if (!got.ok) return toast(got.error, "critical");
    const channel = ChannelStore.getChannel(p.channelId);
    const file = new File([got.bytes], got.name, { type: "application/zip" });
    const label = `**${p.op}**\n${p.summary ?? "Done"}`.slice(0, 1900);
    const up = new CloudUpload({ file, isThumbnail: false, platform: CloudUploadPlatform.WEB }, channel.id);
    up.on("complete", async () => {
        try {
            await sendMessage(channel, p.message, label, [{ id: "0", filename: up.filename, uploaded_filename: up.uploadedFilename }]);
            p.status = "sent";
            await Native.discardResult(id);
            toast("PS4 CLI: sent", "success");
        } catch {
            toast("PS4 CLI: send failed (the result is still held, try again)", "critical");
        }
    });
    up.on("error", () => toast("PS4 CLI: upload failed (the result is still held, try again)", "critical"));
    up.upload();
}

const patch: NavContextMenuPatchCallback = (children, { message }: any) => {
    const p = message && pending.get(message.id);
    if (!p) return;
    children.push(
        <Menu.MenuGroup id="ps4-cli">
            <Menu.MenuItem id="ps4-cli-menu" label={`PS4 CLI (${p.status})`}>
                {p.status === "ready" && <Menu.MenuItem id="ps4-cli-send" label="Send result" action={() => sendResult(p.id)} />}
                {p.status === "ready" && <Menu.MenuItem id="ps4-cli-drop" label="Discard result" action={async () => { await Native.discardResult(p.id); pending.delete(p.id); toast("PS4 CLI: discarded"); }} />}
                {p.status === "failed" && <Menu.MenuItem id="ps4-cli-retry" label="Forget (so it can run again)" action={() => pending.delete(p.id)} />}
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
};

export default definePlugin({
    name: "PS4SaveToolCLI",
    description: "Watches one channel for \"!ps4 decrypt\" style messages with saves attached, runs them through ps4cli.py, and replies with the result (automatically, or on a click if autoSend is off)",
    authors: [{ name: "zxijz", id: 0n }],
    settings,
    contextMenus: { message: patch },
    flux: {
        MESSAGE_CREATE({ message, optimistic }: any) {
            if (optimistic || !message) return;
            handle(message);
        }
    }
});
