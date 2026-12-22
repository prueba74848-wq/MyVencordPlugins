import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import type { RenderModalProps } from "@vencord/discord-types";
import { CloudUpload as TCloudUpload } from "@vencord/discord-types";
import { CloudUploadPlatform } from "@vencord/discord-types/enums";
import { findLazy } from "@webpack";
import { ChannelStore, ConfirmModal, Constants, DraftType, Menu, NavigationRouter, openModal, React, RestAPI, SelectedGuildStore, showToast, SnowflakeUtils, TextInput, UploadHandler } from "@webpack/common";

const CloudUpload: typeof TCloudUpload = findLazy(m => m.prototype?.trackUploadFinished);

const Native = VencordNative.pluginHelpers.PS4SaveToolPC as PluginNative<typeof import("./native")>;

const settings = definePluginSettings({
    exePath: {
        type: OptionType.STRING,
        description: "path to the PC tool (PS4SaveTool.exe on Windows, PS4SaveTool.sh on Linux), only used to start it if it is not already running. Linux: empty or the Windows path = ~/.local/share/ps4savetool/PS4SaveTool.sh",
        default: "C:/resign_tool/PS4SaveTool.exe"
    },
    accountId: {
        type: OptionType.STRING,
        description: "default account for resign: hex id or PSN username",
        default: ""
    },
    forumChannelId: {
        type: OptionType.STRING,
        description: "forum channel to search for a user's threads",
        default: "1146892703028760696"
    },
    maxUploadMB: {
        type: OptionType.NUMBER,
        description: "biggest result to attach (your Discord upload limit). Bigger ones go to Google Drive if it is set up below, otherwise to Downloads",
        default: 10
    },
    gdClientId: { type: OptionType.STRING, description: "Google client ID", default: "" },
    gdClientSecret: { type: OptionType.STRING, description: "Google client secret", default: "" },
    gdRefreshToken: { type: OptionType.STRING, description: "Google refresh token", default: "" },
    gdFolderId: { type: OptionType.STRING, description: "Drive folder ID or link (optional, empty = Drive root)", default: "" }
});

// drop quotes, spaces, line breaks and a pasted NAME= prefix, like the Kettu plugin does
const clean = (v: string) => String(v || "").replace(/\s+/g, "").replace(/^[A-Z][A-Z0-9_]*=/, "").replace(/^["'`]+|["'`,;]+$/g, "");

function drive() {
    const v = clean(settings.store.gdFolderId);
    return {
        clientId: clean(settings.store.gdClientId),
        clientSecret: clean(settings.store.gdClientSecret),
        refreshToken: clean(settings.store.gdRefreshToken),
        folderId: (v.match(/\/folders\/([\w-]+)/) || v.match(/[?&]id=([\w-]+)/) || [])[1] || v
    };
}

type Variant = "default" | "success" | "critical";

function toast(text: string, variant: Variant = "default") {
    showToast({ text, variant, position: "bottom" });
}

interface Field { label: string; placeholder?: string; optional?: boolean; value?: string; }

function AskModal({ modalProps, title, fields, resolve }: { modalProps: RenderModalProps; title: string; fields: Field[]; resolve: (v: string[] | null) => void; }) {
    const [vals, setVals] = React.useState(fields.map(f => f.value ?? ""));
    return (
        <ConfirmModal
            {...modalProps}
            title={title}
            confirmText="Go"
            cancelText="Cancel"
            onConfirm={() => {
                if (fields.every((f, i) => f.optional || vals[i].trim())) resolve(vals);
                else resolve(null);
            }}
            onCloseCallback={() => setImmediate(() => resolve(null))}
        >
            {fields.map((f, i) => (
                <div key={i} style={{ marginBottom: 12 }}>
                    <div style={{ marginBottom: 4, fontWeight: 600 }}>{f.label}</div>
                    <TextInput
                        value={vals[i]}
                        placeholder={f.placeholder}
                        onChange={(v: string) => setVals(vals.map((x, j) => (j === i ? v : x)))}
                    />
                </div>
            ))}
        </ConfirmModal>
    );
}

function ask(title: string, fields: Field[]) {
    return new Promise<string[] | null>(resolve => {
        openModal(props => <AskModal modalProps={props} title={title} fields={fields} resolve={resolve} />);
    });
}

interface Profile { name: string; accountId: string; onlineId?: string; isDefault?: boolean; }

function AccountModal({ modalProps, title, profiles, preset, allowKeep, resolve }: { modalProps: RenderModalProps; title: string; profiles: Profile[]; preset: string; allowKeep: boolean; resolve: (v: string | null) => void; }) {
    const [custom, setCustom] = React.useState(preset);
    const choose = (v: string) => { resolve(v); modalProps.onClose(); };
    return (
        <ConfirmModal
            {...modalProps}
            title={title}
            confirmText="Use typed value"
            cancelText="Cancel"
            onConfirm={() => { if (custom.trim()) choose(custom.trim()); else resolve(null); }}
            onCloseCallback={() => setImmediate(() => resolve(null))}
        >
            {allowKeep && (
                <div
                    onClick={() => choose("")}
                    style={{ padding: "8px 10px", marginBottom: 8, borderRadius: 4, cursor: "pointer", background: "var(--background-modifier-hover)", fontWeight: 600, color: "var(--text-normal)" }}
                >
                    Keep the save's current account (don't resign)
                </div>
            )}
            {profiles.length > 0 && <div style={{ marginBottom: 6, fontWeight: 600 }}>Pick a profile from the tool</div>}
            {profiles.map(p => (
                <div
                    key={p.accountId}
                    onClick={() => choose(p.accountId)}
                    style={{ padding: "8px 10px", marginBottom: 4, borderRadius: 4, cursor: "pointer", background: "var(--background-modifier-hover)" }}
                >
                    <div style={{ fontWeight: 600, color: "var(--text-normal)" }}>
                        {p.name}{p.onlineId ? ` (${p.onlineId})` : ""}{p.isDefault ? " · default" : ""}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", fontFamily: "var(--font-code)" }}>{p.accountId}</div>
                </div>
            ))}
            <div style={{ marginTop: 12, marginBottom: 4, fontWeight: 600 }}>Or type a hex ID / PSN username</div>
            <TextInput value={custom} placeholder="16 hex digits or username" onChange={(v: string) => setCustom(v)} />
        </ConfirmModal>
    );
}

interface SwSave { key: string; save: string; game: string; titleId: string; cheats: { id: string; name: string; }[]; }

function CheatsModal({ modalProps, saves, resolve }: { modalProps: RenderModalProps; saves: SwSave[]; resolve: (v: string[] | null) => void; }) {
    const [checked, setChecked] = React.useState<Set<string>>(new Set());
    const ck = (sv: SwSave, id: string) => `${sv.key}\u0001${id}`;
    const toggle = (k: string) => setChecked(s => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; });
    const toggleAll = (sv: SwSave) => setChecked(s => {
        const n = new Set(s); const all = sv.cheats.map(c => ck(sv, c.id)); const every = all.every(k => n.has(k));
        all.forEach(k => every ? n.delete(k) : n.add(k)); return n;
    });
    return (
        <ConfirmModal
            {...modalProps}
            title="PS4: Quick codes — pick cheats"
            confirmText={`Apply ${checked.size || ""}`.trim()}
            cancelText="Cancel"
            onConfirm={() => resolve([...checked])}
            onCloseCallback={() => setImmediate(() => resolve(null))}
        >
            {saves.map(sv => (
                <div key={sv.key} style={{ marginBottom: 12 }}>
                    <div style={{ fontWeight: 600, marginBottom: 4, color: "var(--text-normal)" }}>
                        {sv.game} — {sv.save}
                        <span onClick={() => toggleAll(sv)} style={{ marginLeft: 8, fontSize: 12, color: "var(--text-link)", cursor: "pointer", fontWeight: 400 }}>select all</span>
                    </div>
                    {sv.cheats.map(c => {
                        const k = ck(sv, c.id); const on = checked.has(k);
                        return (
                            <div key={k} onClick={() => toggle(k)} style={{ padding: "5px 9px", marginBottom: 3, borderRadius: 4, cursor: "pointer", background: on ? "var(--brand-experiment)" : "var(--background-modifier-hover)", color: on ? "#fff" : "var(--text-normal)" }}>
                                {on ? "☑" : "☐"} {c.name}
                            </div>
                        );
                    })}
                </div>
            ))}
        </ConfirmModal>
    );
}

function pickCheats(saves: SwSave[]): Promise<string[] | null> {
    return new Promise<string[] | null>(resolve => {
        openModal(props => <CheatsModal modalProps={props} saves={saves} resolve={resolve} />);
    });
}

// Prompt for an account: pick one of the tool's profiles, or type a hex id / PSN username.
async function pickAccount(title: string, allowKeep = false): Promise<string | null> {
    let profiles: Profile[] = [];
    try {
        const r: any = await Native.getProfiles(settings.store.exePath);
        if (r?.ok && Array.isArray(r.profiles)) profiles = r.profiles;
    } catch { /* ignore, fall back to typing */ }
    const preset = settings.store.accountId.trim();
    return new Promise<string | null>(resolve => {
        openModal(props => <AccountModal modalProps={props} title={title} profiles={profiles} preset={preset} allowKeep={allowKeep} resolve={resolve} />);
    });
}

async function run(op: string, message: any, opts: { account?: string; title?: string; maintitle?: string; subtitle?: string; selection?: string; localFiles?: string[]; } = {}) {
    const attachments = saveSources(message);
    if (!attachments.length) return toast("no save attachments or Drive links on that message", "critical");

    const maxBytes = Math.floor(settings.store.maxUploadMB * 1024 * 1024);
    toast(`PS4: ${op}...`);
    const res: any = await Native.runOp(settings.store.exePath, op, attachments, opts, maxBytes, "", drive());

    if (!res.ok) return toast(`PS4 ${op} failed: ${res.error}`, "critical");

    if (op === "info") {
        await navigator.clipboard.writeText(res.clip ?? "");
        return toast("copied param.sfo info", "success");
    }

    const label = `**${op}**\n${String(res.summary || "Done")}`.slice(0, 1900);

    if (res.link) {
        const channel = ChannelStore.getChannel(message.channel_id);
        await sendMessage(channel, message, `${label}\n(Too large for Discord) ${res.link}`.slice(0, 1990), []);
        return toast("PS4: sent download link", "success");
    }

    if (!res.bytes) {
        toast(`result is ${(res.size / 1048576).toFixed(1)} MB, too big to attach and Google Drive is not set up. saved to ${res.path}`, "default");
        return Native.reveal(res.path);
    }

    const channel = ChannelStore.getChannel(message.channel_id);
    const file = new File([res.bytes], res.name, { type: "application/zip" });
    sendFile(file, channel, message, label);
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

function sendFile(file: File, channel: any, message: any, content: string) {
    const upload = new CloudUpload({ file, isThumbnail: false, platform: CloudUploadPlatform.WEB }, channel.id);
    upload.on("complete", async () => {
        try {
            await sendMessage(channel, message, content, [{ id: "0", filename: upload.filename, uploaded_filename: upload.uploadedFilename }]);
            toast("PS4: sent", "success");
        } catch {
            toast("PS4: send failed, check the draft", "critical");
            UploadHandler.promptToUpload([file], channel, DraftType.ChannelMessage);
        }
    });
    upload.on("error", () => {
        toast("PS4: upload failed, check the draft", "critical");
        UploadHandler.promptToUpload([file], channel, DraftType.ChannelMessage);
    });
    upload.upload();
}

async function resign(message: any) {
    const account = await pickAccount("PS4: Resign — pick account");
    if (!account) return;
    run("resign", message, { account });
}

async function encrypt(message: any) {
    const account = await pickAccount("PS4: Encrypt — resign to which account?");
    if (!account) return;
    run("encrypt", message, { account });
}

async function reregion(message: any) {
    const r = await ask("PS4: Reregion", [{ label: "New title ID", placeholder: "CUSA00000" }]);
    if (!r) return;
    const title = r[0].trim();
    if (!title) return;
    const account = await pickAccount("PS4: Reregion — resign to which account?", true);
    if (account === null) return; // cancelled
    run("reregion", message, { title, account: account || undefined }); // "" = keep current
}

async function changeTitle(message: any) {
    const r = await ask("PS4: Change title", [
        { label: "Main title", placeholder: "new save title (optional)" },
        { label: "Subtitle", placeholder: "new subtitle (optional)" }
    ]);
    if (!r) return;
    const maintitle = r[0].trim(), subtitle = r[1].trim();
    if (!maintitle && !subtitle) return toast("give a main title, a subtitle, or both", "critical");
    const account = await pickAccount("PS4: Change title — resign to which account?");
    if (!account) return;
    run("title", message, { maintitle, subtitle, account });
}

async function changePicture(message: any) {
    const picked: any = await Native.pickImage();
    if (!picked?.ok) return picked?.error ? toast(`PS4: ${picked.error}`, "critical") : undefined; // cancelled
    const account = await pickAccount("PS4: Change picture — resign to which account?");
    if (!account) return;
    run("picture", message, { account, localFiles: [picked.path] });
}

// Two-step quick codes: list the save's Save-Wizard cheats, let the user tick the ones to apply.
async function quickCodes(message: any) {
    const attachments = saveSources(message);
    if (!attachments.length) return toast("no save attachments or Drive links on that message", "critical");
    const maxBytes = Math.floor(settings.store.maxUploadMB * 1024 * 1024);
    toast("PS4: reading cheats...");
    const list: any = await Native.runOp(settings.store.exePath, "qc_list", attachments, {}, maxBytes, "");
    if (!list.ok) return toast(`PS4 quick codes: ${list.error}`, "critical");
    const saves = list.info?.saves ?? [];
    if (!saves.length) return toast("no cheats available for that save", "critical");
    const selection = await pickCheats(saves);
    if (selection === null) return; // cancelled
    if (!selection.length) return toast("no cheats selected", "default");
    run("qc", message, { selection: JSON.stringify(selection) });
}

function HexModal({ modalProps, name, hex }: { modalProps: RenderModalProps; name: string; hex: string; }) {
    return (
        <ConfirmModal
            {...modalProps}
            title="PS4: Hex ID"
            confirmText="Copy"
            cancelText="Close"
            onConfirm={async () => {
                await navigator.clipboard.writeText(hex);
                toast("copied hex id", "success");
            }}
        >
            <div style={{ marginBottom: 4, fontWeight: 600 }}>{name}</div>
            <div style={{ fontFamily: "var(--font-code)", fontSize: 18, userSelect: "text" }}>{hex}</div>
        </ConfirmModal>
    );
}

async function lookupHex(user: any) {
    const r = await ask("PS4: Hex ID lookup", [
        { label: "PSN username", placeholder: "online id", value: user?.globalName ?? user?.username ?? "" }
    ]);
    if (!r) return;
    toast("PS4: looking up...");
    const res: any = await Native.lookupHex(settings.store.exePath, r[0].trim(), "");
    if (!res.ok) return toast(`PS4 lookup failed: ${res.error}`, "critical");
    await navigator.clipboard.writeText(res.hex).catch(() => { });
    openModal(props => <HexModal modalProps={props} name={res.name} hex={res.hex} />);
}

interface ForumThread { id: string; name: string; guildId: string; created: number; archived: boolean; }

function jump(t: ForumThread) {
    NavigationRouter.transitionTo(`/channels/${t.guildId}/${t.id}`);
}

async function fetchUserThreads(userId: string, guildHint?: string): Promise<ForumThread[]> {
    const forum = settings.store.forumChannelId.trim();
    const found = new Map<string, ForumThread>();
    const add = (t: any) => {
        if (!t || found.has(t.id)) return;
        found.set(t.id, {
            id: t.id,
            name: t.name,
            guildId: t.guild_id ?? ChannelStore.getChannel(forum)?.guild_id ?? guildHint ?? SelectedGuildStore.getGuildId(),
            created: Number(SnowflakeUtils.extractTimestamp(t.id)),
            archived: !!t.thread_metadata?.archived
        });
    };

    try {
        for (let offset = 0; offset < 1000; offset += 25) {
            const { body } = await RestAPI.get({
                url: `/channels/${forum}/threads/search`,
                query: { limit: 25, offset, sort_by: "creation_time", sort_order: "desc" }
            });
            for (const t of body.threads ?? []) if (String(t.owner_id) === userId) add(t);
            if (!body.has_more) break;
        }
    } catch (e) {
        console.error("[PS4SaveTool] thread search failed", e);
    }

    if (!found.size) {
        const guildId = ChannelStore.getChannel(forum)?.guild_id ?? guildHint ?? SelectedGuildStore.getGuildId();
        try {
            const { body } = await RestAPI.get({
                url: `/guilds/${guildId}/messages/search`,
                query: { author_id: userId, channel_id: forum, include_nsfw: true }
            });
            for (const group of body.messages ?? [])
                for (const m of group)
                    if (m.id === m.channel_id) {
                        const ch = ChannelStore.getChannel(m.channel_id);
                        add({ id: m.channel_id, name: ch?.name ?? `thread ${m.channel_id}`, guild_id: guildId });
                    }
            for (const t of body.threads ?? []) add({ ...t, guild_id: t.guild_id ?? guildId });
        } catch (e) {
            console.error("[PS4SaveTool] message search failed", e);
        }
    }

    return [...found.values()].sort((x, y) => y.created - x.created);
}

function ThreadsModal({ modalProps, user, threads }: { modalProps: RenderModalProps; user: any; threads: ForumThread[]; }) {
    return (
        <ConfirmModal
            {...modalProps}
            title={`Threads by ${user.globalName ?? user.username}`}
            confirmText="Close"
            cancelText="Cancel"
            onConfirm={() => { }}
        >
            <div style={{ maxHeight: 400, overflowY: "auto" }}>
                {threads.map(t => (
                    <div
                        key={t.id}
                        style={{ padding: "8px 10px", marginBottom: 4, borderRadius: 4, cursor: "pointer", background: "var(--background-modifier-hover)" }}
                        onClick={() => {
                            modalProps.onClose();
                            jump(t);
                        }}
                    >
                        <div style={{ fontWeight: 600, color: "var(--text-normal)" }}>{t.name}</div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                            {new Date(t.created).toLocaleString()}{t.archived ? " · archived" : ""}
                        </div>
                    </div>
                ))}
            </div>
        </ConfirmModal>
    );
}

async function showThreads(user: any, guildId?: string) {
    toast("PS4: searching threads...");
    try {
        const threads = await fetchUserThreads(user.id, guildId);
        if (!threads.length) return toast("no threads from that user", "default");
        if (threads.length === 1) return jump(threads[0]);
        openModal(props => <ThreadsModal modalProps={props} user={user} threads={threads} />);
    } catch (e: any) {
        toast(`thread search failed: ${e?.body?.message ?? e?.message ?? e}`, "critical");
    }
}

const userPatch: NavContextMenuPatchCallback = (children, { user, guildId }: any) => {
    if (!user) return;
    children.push(
        <Menu.MenuGroup id="ps4-save-tool-user">
            <Menu.MenuItem id="ps4-user-menu" label="PS4 Save Tool">
                <Menu.MenuItem id="ps4-hex" label="Lookup hex ID" action={() => lookupHex(user)} />
                <Menu.MenuItem id="ps4-threads" label="View their threads" action={() => showThreads(user, guildId)} />
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
};

const IMAGE_EXT =/\.(png|jpe?g|gif|webp|bmp|avif|heic|svg)$/i;
const DRIVE_RE =/https?:\/\/drive(?:\.usercontent)?\.google\.com\/[^\s<>()"'|\]]+/gi;

// The message plus the messages inside it when it was forwarded (Discord keeps those in snapshots).
function sourceMessages(message: any): any[] {
    const snaps = message?.messageSnapshots ?? message?.message_snapshots ?? [];
    const inner: any[] = [];
    for (const s of Array.isArray(snaps) ? snaps : []) {
        const m = s?.message ?? s;
        if (m) inner.push(m);
    }
    return [message, ...inner].filter(Boolean);
}

function saveAttachments(message: any): any[] {
    return sourceMessages(message).flatMap(m => m?.attachments ?? []).filter((a: any) =>
        !(a.content_type?.startsWith("image/") || IMAGE_EXT.test(a.filename ?? "")));
}

// Every string anywhere inside a message (content, embed url/title/description/fields, forwarded copies...),
// whatever the field is called, so a link in a bot's "Upload complete" card is found even in a forward.
const SKIP_KEYS = new Set(["author", "member", "mentions", "reactions", "stickerItems", "components"]);
function allStrings(o: any, out: string[] = [], seen = new WeakSet<object>(), depth = 0): string[] {
    if (typeof o === "string") { out.push(o); return out; }
    if (!o || typeof o !== "object" || depth > 8 || seen.has(o)) return out;
    seen.add(o);
    for (const k of Object.keys(o)) {
        if (SKIP_KEYS.has(k)) continue;
        let v: any;
        try { v = o[k]; } catch { continue; }
        allStrings(v, out, seen, depth + 1);
    }
    return out;
}

// Google Drive file/folder links in the message text or embeds (the tool downloads them).
function driveLinks(message: any): { name: string; url: string; }[] {
    const texts: string[] = sourceMessages(message).flatMap(m => allStrings(m));
    const seen = new Map<string, { name: string; url: string; }>();
    for (const t of texts) {
        if (typeof t !== "string") continue;
        for (const hit of t.match(DRIVE_RE) ?? []) {
            const url = hit.replace(/[.,;:!?]+$/, "");
            if (!seen.has(url)) seen.set(url, { name: "drive", url });
        }
    }
    return [...seen.values()];
}

// Everything the tool can work on in a message: real save attachments + Drive links.
function saveSources(message: any): { name: string; url: string; }[] {
    return [
        ...saveAttachments(message).map((a: any) => ({ name: a.filename, url: a.url })),
        ...driveLinks(message)
    ];
}

const patch: NavContextMenuPatchCallback = (children, { message }: any) => {
    if (!saveSources(message).length) {
        console.log("[PS4SaveTool] nothing found on this message", message);
        return;
    }
    children.push(
        <Menu.MenuGroup id="ps4-save-tool">
            <Menu.MenuItem id="ps4-menu" label="PS4 Save Tool">
                <Menu.MenuItem id="ps4-resign" label="Resign & reply" action={() => resign(message)} />
                <Menu.MenuItem id="ps4-decrypt" label="Decrypt & reply" action={() => run("decrypt", message)} />
                <Menu.MenuItem id="ps4-encrypt" label="Encrypt & reply" action={() => encrypt(message)} />
                <Menu.MenuItem id="ps4-encrypt-keep" label="Encrypt (keep PSN) & reply" action={() => run("encrypt_keep_psn", message)} />
                <Menu.MenuItem id="ps4-info" label="Read param.sfo & copy" action={() => run("info", message)} />
                <Menu.MenuItem id="ps4-reregion" label="Reregion & reply" action={() => reregion(message)} />
                <Menu.MenuItem id="ps4-title" label="Change title & reply" action={() => changeTitle(message)} />
                <Menu.MenuItem id="ps4-picture" label="Change picture & reply" action={() => changePicture(message)} />
                <Menu.MenuItem id="ps4-qc" label="Quick codes & reply" action={() => quickCodes(message)} />
            </Menu.MenuItem>
        </Menu.MenuGroup>
    );
};

export default definePlugin({
    name: "PS4SaveToolPC",
    description: "Resign, decrypt, encrypt and reregion PS4 saves from message attachments using the PS4 Save Tool (PC) local API",
    authors: [{ name: "zxijz", id: 0n }],
    settings,
    contextMenus: {
        message: patch,
        "user-context": userPatch
    }
});
