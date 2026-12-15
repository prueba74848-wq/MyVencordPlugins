/*
 * Vencord, a Discord client mod
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { useForceUpdater } from "@utils/react";
import definePlugin, { OptionType } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import { ChannelStore, EmojiStore, FluxDispatcher, GuildChannelStore, GuildStore, React, RestAPI } from "@webpack/common";

const EmojiNameUtils = findByPropsLazy("convertNameToSurrogate");
const EmojiUtils = findByPropsLazy("getURL", "getEmojiColors");

// ─── Types ────────────────────────────────────────────────────────────────────

interface UserConfig {
    label: string;
    emojis: string[];
    enabled: boolean;
}
interface UserMap { [userId: string]: UserConfig; }
interface Blacklist { servers: string[]; channels: string[]; }

// ─── Storage ──────────────────────────────────────────────────────────────────

function getUsers(): UserMap {
    try { return JSON.parse(settings.store.usersJson || "{}"); } catch { return {}; }
}
function setUsers(map: UserMap) { settings.store.usersJson = JSON.stringify(map); }

function getBlacklist(): Blacklist {
    try {
        const bl = JSON.parse(settings.store.blacklistJson || "{}");
        if (!bl.servers) bl.servers = [];
        if (!bl.channels) bl.channels = [];
        return bl;
    } catch { return { servers: [], channels: [] }; }
}
function setBlacklist(bl: Blacklist) { settings.store.blacklistJson = JSON.stringify(bl); }

// ─── Emoji resolution ─────────────────────────────────────────────────────────

function resolveCustomFull(name: string): { name: string; id: string; animated: boolean; } | null {
    try {
        const ctx = (EmojiStore as any).getDisambiguatedEmojiContext?.();
        const e = ctx?.emojisByName?.[name];
        if (e?.id) return { name: e.name, id: e.id, animated: !!e.animated };
    } catch { }
    try {
        for (const g of Object.values(GuildStore.getGuilds()) as any[]) {
            const emojis: any[] = EmojiStore.getGuildEmoji(g.id) ?? [];
            const match = emojis.find((em: any) => em?.name === name && em?.id);
            if (match) return { id: match.id, name: match.name, animated: !!match.animated };
        }
    } catch { }
    return null;
}

function toApiEmoji(raw: string): string {
    const t = raw.trim();
    const mention = /^<?a?:([^:>\s]+):(\d{15,})>?$/.exec(t);
    if (mention) return `${mention[1]}:${mention[2]}`;
    const sc = /^:?([a-zA-Z0-9_~]+):?$/.exec(t);
    if (sc) {
        const custom = resolveCustomFull(sc[1]);
        if (custom) return `${custom.name}:${custom.id}`;
        const surrogate = EmojiNameUtils.convertNameToSurrogate(sc[1]);
        if (surrogate) return encodeURIComponent(surrogate);
    }
    return encodeURIComponent(t);
}

function emojiKey(raw: string): string {
    const t = raw.trim();
    const m = /^<?a?:([^:>\s]+):(\d{15,})>?$/.exec(t);
    if (m) return "c:" + m[2];
    const sc = /^:?([a-zA-Z0-9_~]+):?$/.exec(t);
    if (sc) {
        const c = resolveCustomFull(sc[1]);
        if (c) return "c:" + c.id;
    }
    return "u:" + t;
}

// ─── Reaction engine ──────────────────────────────────────────────────────────

const MIN_INTERVAL_MS = 320;
const MAX_RETRIES = 5;
let lastReactAt = 0;

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

function reactionUrl(channelId: string, messageId: string, raw: string): string {
    return `/channels/${channelId}/messages/${messageId}/reactions/${toApiEmoji(raw)}/@me`;
}

function pacedCall(fn: () => Promise<any>, attempt: number, onPermFail?: () => void): Promise<void> {
    const gap = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastReactAt));
    return sleep(gap).then(() => {
        lastReactAt = Date.now();
        return fn().then(() => undefined, (err: any) => {
            const status = err?.status;
            const transient = status === 429 || status == null || status >= 500;
            if (transient && attempt < MAX_RETRIES) {
                const retryAfter = err?.body?.retry_after;
                const wait = retryAfter ? Math.ceil(retryAfter * 1000) + 100 : Math.min(2000, 400 * (attempt + 1));
                return sleep(wait).then(() => pacedCall(fn, attempt + 1, onPermFail));
            }
            if (!transient) onPermFail?.();
        });
    });
}

function putReaction(channelId: string, messageId: string, raw: string, failed?: Set<string>): Promise<void> {
    return pacedCall(
        () => RestAPI.put({ url: reactionUrl(channelId, messageId, raw) }),
        0,
        failed ? () => failed.add(emojiKey(raw)) : undefined,
    );
}
function reactToMessage(channelId: string, messageId: string, emojis: string[]) {
    const failed = new Set<string>();
    let chain = Promise.resolve() as Promise<void>;
    emojis.forEach(e => { chain = chain.then(() => putReaction(channelId, messageId, e, failed)); });
    chain.catch(() => { });
}

// ─── Guild/channel helpers ────────────────────────────────────────────────────

function getGuildTextChannels(guildId: string): any[] {
    try {
        const chans = GuildChannelStore.getChannels(guildId);
        if (!chans) return [];
        if (Array.isArray(chans.SELECTABLE)) {
            return chans.SELECTABLE
                .filter((c: any) => c?.channel?.type === 0)
                .map((c: any) => c.channel)
                .sort((a: any, b: any) => (a.position || 0) - (b.position || 0));
        }
        return (Object.values(chans) as any[])
            .filter((ch: any) => ch && typeof ch === "object" && ch.type === 0)
            .sort((a: any, b: any) => (a.position || 0) - (b.position || 0));
    } catch { return []; }
}

function channelInfo(channelId: string): { name: string; guildId: string | null; guildName: string; guildIcon: string | null; } {
    try {
        const ch = ChannelStore.getChannel(channelId);
        const guildId = (ch as any)?.guild_id || null;
        const g = guildId ? GuildStore.getGuild(guildId) : null;
        return { name: (ch as any)?.name || channelId, guildId, guildName: (g as any)?.name || "", guildIcon: (g as any)?.icon || null };
    } catch { return { name: channelId, guildId: null, guildName: "", guildIcon: null }; }
}

function guildInfo(guildId: string): { name: string; icon: string | null; } {
    try {
        const g = GuildStore.getGuild(guildId);
        return { name: (g as any)?.name || guildId, icon: (g as any)?.icon || null };
    } catch { return { name: guildId, icon: null }; }
}

// ─── Emoji parsing ────────────────────────────────────────────────────────────

const EMOJI_RE = /(?:<a?:[^:>\s]+:\d{15,}>)|(?:\p{Regional_Indicator}\p{Regional_Indicator})|(?:[\d#*]️?⃣)|(?:\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|️)?(?:‍\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|️)?)*)/gu;

function parseEmojis(text: string): string[] {
    const out: string[] = [];
    for (const tok of text.trim().split(/[\s,]+/).filter(Boolean)) {
        if (/^:?[^:>\s]+:\d{15,}$/.test(tok)) { out.push(tok); continue; }
        const matches = tok.match(EMOJI_RE);
        if (matches?.length) matches.forEach(e => out.push(e));
        else out.push(tok);
    }
    return out;
}

// ─── Emoji rendering ──────────────────────────────────────────────────────────

// Returns rendering info for a raw emoji token.
// For custom emoji: CDN image URL.
// For unicode/shortcode: returns { url: null, char } so EmojiToken renders as text.
function emojiImageInfo(raw: string): { url: string | null; char: string | null; alt: string; } | null {
    const t = raw.trim();

    // Custom emoji mention <:name:id> or <a:name:id>
    const mention = /^<?(?:a)?:([^:>\s]+):(\d{15,})>?$/.exec(t);
    if (mention) {
        const animated = t.startsWith("<a:");
        return { url: `https://cdn.discordapp.com/emojis/${mention[2]}.${animated ? "gif" : "png"}?size=64`, char: null, alt: mention[1] };
    }

    // Shortcode :name: or name
    const sc = /^:?([a-zA-Z0-9_~]+):?$/.exec(t);
    if (sc) {
        // Try custom server emoji first
        const custom = resolveCustomFull(sc[1]);
        if (custom) return { url: `https://cdn.discordapp.com/emojis/${custom.id}.${custom.animated ? "gif" : "png"}?size=64`, char: null, alt: custom.name };
        // Built-in unicode — convert to char and render as text
        const surrogate = EmojiNameUtils.convertNameToSurrogate(sc[1]);
        if (surrogate) return { url: null, char: surrogate, alt: sc[1] };
    }

    // Raw unicode emoji char — render as text
    if (/\p{Extended_Pictographic}/u.test(t)) {
        return { url: null, char: t, alt: t };
    }

    return null;
}

function EmojiToken({ raw, onRemove }: { raw: string; onRemove?: () => void; }) {
    const info = emojiImageInfo(raw);
    const cursor = onRemove ? "pointer" : "default";
    return (
        <div style={{ position: "relative", display: "inline-flex", alignItems: "center", justifyContent: "center" }} title={raw} onClick={onRemove}>
            {info?.url
                ? <img src={info.url} alt={info.alt} style={{ width: 28, height: 28, objectFit: "contain", cursor, borderRadius: 4 }} />
                : <span style={{ fontSize: 22, lineHeight: "1", cursor }}>{info?.char ?? raw}</span>
            }
            {onRemove && (
                <div style={{ position: "absolute", top: -5, right: -5, width: 14, height: 14, borderRadius: "50%", background: "var(--button-danger-background)", color: "#fff", fontSize: 10, lineHeight: "14px", textAlign: "center", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>×</div>
            )}
        </div>
    );
}

// ─── Built-in emoji data ──────────────────────────────────────────────────────

const BUILTIN_EMOJIS: Record<string, [string, string][]> = {
    "Smileys": [
        ["grinning","😀"],["smiley","😃"],["smile","😄"],["grin","😁"],["laughing","😆"],
        ["sweat_smile","😅"],["rofl","🤣"],["joy","😂"],["slightly_smiling_face","🙂"],
        ["upside_down_face","🙃"],["wink","😉"],["blush","😊"],["innocent","😇"],
        ["heart_eyes","😍"],["kissing_heart","😘"],["kissing_smiling_eyes","😙"],["yum","😋"],
        ["stuck_out_tongue_winking_eye","😜"],["money_mouth_face","🤑"],["hugs","🤗"],
        ["thinking","🤔"],["zipper_mouth_face","🤐"],["raised_eyebrow","🤨"],
        ["neutral_face","😐"],["expressionless","😑"],["no_mouth","😶"],["smirk","😏"],
        ["unamused","😒"],["roll_eyes","🙄"],["grimacing","😬"],["lying_face","🤥"],
        ["relieved","😌"],["pensive","😔"],["sleepy","😪"],["sleeping","😴"],
        ["mask","😷"],["face_with_thermometer","🤒"],["face_with_head_bandage","🤕"],
        ["nauseated_face","🤢"],["sneezing_face","🤧"],["hot_face","🥵"],["cold_face","🥶"],
        ["woozy_face","🥴"],["dizzy_face","😵"],["exploding_head","🤯"],["cowboy_hat_face","🤠"],
        ["partying_face","🥳"],["sunglasses","😎"],["nerd_face","🤓"],["monocle_face","🧐"],
        ["confused","😕"],["worried","😟"],["slightly_frowning_face","🙁"],["open_mouth","😮"],
        ["hushed","😯"],["astonished","😲"],["flushed","😳"],["pleading_face","🥺"],
        ["fearful","😨"],["cold_sweat","😰"],["cry","😢"],["sob","😭"],["scream","😱"],
        ["confounded","😖"],["persevere","😣"],["disappointed","😞"],["weary","😩"],
        ["tired_face","😫"],["yawning_face","🥱"],["triumph","😤"],["rage","😡"],["angry","😠"],
        ["skull","💀"],["ghost","👻"],["alien","👽"],["robot","🤖"],["poop","💩"],
        ["clown_face","🤡"],["smiling_imp","😈"],["imp","👿"],["see_no_evil","🙈"],
        ["hear_no_evil","🙉"],["speak_no_evil","🙊"],["kiss","💋"],["heart","❤️"],
        ["orange_heart","🧡"],["yellow_heart","💛"],["green_heart","💚"],["blue_heart","💙"],
        ["purple_heart","💜"],["brown_heart","🤎"],["black_heart","🖤"],["white_heart","🤍"],
        ["broken_heart","💔"],["sparkling_heart","💖"],["two_hearts","💕"],["100","💯"],
        ["anger","💢"],["boom","💥"],["dizzy","💫"],["zzz","💤"],["sparkles","✨"],
    ],
    "People": [
        ["wave","👋"],["raised_back_of_hand","🤚"],["hand","✋"],["vulcan_salute","🖖"],
        ["ok_hand","👌"],["crossed_fingers","🤞"],["v","✌️"],["metal","🤘"],
        ["call_me_hand","🤙"],["point_left","👈"],["point_right","👉"],["point_up_2","👆"],
        ["fu","🖕"],["point_down","👇"],["thumbsup","👍"],["thumbsdown","👎"],
        ["fist","✊"],["facepunch","👊"],["left_facing_fist","🤛"],["right_facing_fist","🤜"],
        ["clap","👏"],["raised_hands","🙌"],["open_hands","👐"],["pray","🙏"],
        ["handshake","🤝"],["muscle","💪"],["eyes","👀"],["ear","👂"],["nose","👃"],
        ["brain","🧠"],["tongue","👅"],["lips","👄"],["baby","👶"],["boy","👦"],
        ["girl","👧"],["man","👨"],["woman","👩"],["older_man","👴"],["older_woman","👵"],
        ["person_gesturing_no","🙅"],["person_gesturing_ok","🙆"],["person_tipping_hand","💁"],
        ["person_raising_hand","🙋"],["face_palm","🤦"],["shrug","🤷"],
        ["police_officer","👮"],["construction_worker","👷"],["princess","👸"],
        ["santa","🎅"],["mrs_claus","🤶"],["superhero","🦸"],["supervillain","🦹"],
        ["mage","🧙"],["fairy","🧚"],["vampire","🧛"],["zombie","🧟"],["genie","🧞"],
        ["angel","👼"],["crown","👑"],["ring","💍"],["gem","💎"],
    ],
    "Nature": [
        ["dog","🐶"],["cat","🐱"],["mouse","🐭"],["hamster","🐹"],["rabbit","🐰"],
        ["fox_face","🦊"],["bear","🐻"],["panda_face","🐼"],["koala","🐨"],["tiger","🐯"],
        ["lion","🦁"],["cow","🐮"],["pig","🐷"],["frog","🐸"],["monkey_face","🐵"],
        ["chicken","🐔"],["penguin","🐧"],["bird","🐦"],["duck","🦆"],["eagle","🦅"],
        ["owl","🦉"],["bat","🦇"],["wolf","🐺"],["horse","🐴"],["unicorn","🦄"],
        ["bee","🐝"],["bug","🐛"],["butterfly","🦋"],["snail","🐌"],["ladybug","🐞"],
        ["ant","🐜"],["spider","🕷️"],["turtle","🐢"],["snake","🐍"],["lizard","🦎"],
        ["dragon_face","🐲"],["whale","🐳"],["dolphin","🐬"],["fish","🐟"],
        ["tropical_fish","🐠"],["shark","🦈"],["octopus","🐙"],["crab","🦀"],
        ["lobster","🦞"],["shrimp","🦐"],["rose","🌹"],["sunflower","🌻"],["bouquet","💐"],
        ["cherry_blossom","🌸"],["hibiscus","🌺"],["tulip","🌷"],["blossom","🌼"],
        ["seedling","🌱"],["evergreen_tree","🌲"],["deciduous_tree","🌳"],["palm_tree","🌴"],
        ["cactus","🌵"],["herb","🌿"],["shamrock","☘️"],["four_leaf_clover","🍀"],
        ["maple_leaf","🍁"],["fallen_leaf","🍂"],["leaves","🍃"],["mushroom","🍄"],
        ["earth_americas","🌎"],["full_moon","🌕"],["sunny","☀️"],["star","⭐"],
        ["star2","🌟"],["cloud","☁️"],["rainbow","🌈"],["snowflake","❄️"],
        ["fire","🔥"],["droplet","💧"],["ocean","🌊"],["zap","⚡"],
    ],
    "Food": [
        ["grapes","🍇"],["watermelon","🍉"],["tangerine","🍊"],["lemon","🍋"],["banana","🍌"],
        ["pineapple","🍍"],["apple","🍎"],["green_apple","🍏"],["pear","🍐"],["peach","🍑"],
        ["cherries","🍒"],["strawberry","🍓"],["blueberries","🫐"],["kiwi_fruit","🥝"],
        ["tomato","🍅"],["coconut","🥥"],["avocado","🥑"],["eggplant","🍆"],["carrot","🥕"],
        ["corn","🌽"],["hot_pepper","🌶️"],["cucumber","🥒"],["broccoli","🥦"],["peanuts","🥜"],
        ["bread","🍞"],["croissant","🥐"],["bagel","🥯"],["pancakes","🥞"],["waffle","🧇"],
        ["cheese","🧀"],["hamburger","🍔"],["fries","🍟"],["pizza","🍕"],["hotdog","🌭"],
        ["taco","🌮"],["burrito","🌯"],["salad","🥗"],["egg","🥚"],["fried_egg","🍳"],
        ["spaghetti","🍝"],["ramen","🍜"],["sushi","🍣"],["bento","🍱"],["dumpling","🥟"],
        ["rice","🍚"],["curry","🍛"],["icecream","🍦"],["ice_cream","🍨"],["doughnut","🍩"],
        ["cookie","🍪"],["birthday","🎂"],["cake","🍰"],["cupcake","🧁"],["pie","🥧"],
        ["chocolate_bar","🍫"],["candy","🍬"],["lollipop","🍭"],["honey_pot","🍯"],
        ["coffee","☕"],["tea","🍵"],["beer","🍺"],["beers","🍻"],["wine_glass","🍷"],
        ["cocktail","🍸"],["tropical_drink","🍹"],["milk_glass","🥛"],["bubble_tea","🧋"],
    ],
    "Travel": [
        ["car","🚗"],["taxi","🚕"],["bus","🚌"],["racing_car","🏎️"],["police_car","🚓"],
        ["ambulance","🚑"],["fire_engine","🚒"],["truck","🚚"],["bike","🚲"],
        ["motorcycle","🏍️"],["train","🚋"],["bullettrain_front","🚅"],["airplane","✈️"],
        ["rocket","🚀"],["flying_saucer","🛸"],["boat","⛵"],["speedboat","🚤"],
        ["ship","🚢"],["house","🏠"],["office","🏢"],["hospital","🏥"],["school","🏫"],
        ["european_castle","🏰"],["mount_fuji","🗻"],["sunrise","🌅"],["night_with_stars","🌃"],
        ["milky_way","🌌"],["fireworks","🎆"],["sparkler","🎇"],
    ],
    "Activities": [
        ["soccer","⚽"],["basketball","🏀"],["football","🏈"],["baseball","⚾"],["tennis","🎾"],
        ["volleyball","🏐"],["8ball","🎱"],["ping_pong","🏓"],["badminton","🏸"],["golf","⛳"],
        ["fishing_pole_and_fish","🎣"],["boxing_glove","🥊"],["martial_arts_uniform","🥋"],
        ["trophy","🏆"],["medal_sports","🏅"],["1st_place_medal","🥇"],["2nd_place_medal","🥈"],
        ["3rd_place_medal","🥉"],["ticket","🎫"],["circus_tent","🎪"],["art","🎨"],
        ["game_die","🎲"],["jigsaw","🧩"],["teddy_bear","🧸"],["spades","♠️"],["hearts","♥️"],
        ["video_game","🎮"],["dart","🎯"],["guitar","🎸"],["musical_keyboard","🎹"],
        ["trumpet","🎺"],["violin","🎻"],["drum","🥁"],["microphone","🎤"],["headphones","🎧"],
        ["iphone","📱"],["computer","💻"],["tv","📺"],["camera","📷"],["bulb","💡"],
        ["money_with_wings","💸"],["dollar","💵"],["moneybag","💰"],["credit_card","💳"],
        ["chart_with_upwards_trend","📈"],["clipboard","📋"],["calendar","📅"],
        ["books","📚"],["book","📖"],["memo","📝"],["pencil","✏️"],["email","📧"],
        ["package","📦"],["newspaper","📰"],["pushpin","📌"],["paperclip","📎"],
        ["scissors","✂️"],["lock","🔒"],["unlock","🔓"],["key","🔑"],["hammer","🔨"],
        ["wrench","🔧"],["gear","⚙️"],["microscope","🔬"],["telescope","🔭"],
        ["syringe","💉"],["pill","💊"],["door","🚪"],["toilet","🚽"],["shopping_cart","🛒"],
        ["warning","⚠️"],["white_check_mark","✅"],["x","❌"],["question","❓"],
        ["exclamation","❗"],["red_circle","🔴"],["green_circle","🟢"],["blue_circle","🔵"],
        ["tada","🎉"],["confetti_ball","🎊"],["balloon","🎈"],["gift","🎁"],
        ["ribbon","🎀"],["christmas_tree","🎄"],["jack_o_lantern","🎃"],
    ],
};

// ─── Emoji picker ─────────────────────────────────────────────────────────────

function EmojiPicker({ onPick, onClose }: { onPick: (token: string) => void; onClose: () => void; }) {
    const [tab, setTab] = React.useState<"builtin" | "server">("builtin");
    const [query, setQuery] = React.useState("");
    const [expandedGuild, setExpandedGuild] = React.useState<string | null>(null);
    const [builtinCategory, setBuiltinCategory] = React.useState("Smileys");

    const serverGroups = React.useMemo(() => {
        try {
            return Object.values(GuildStore.getGuilds())
                .map((g: any) => ({ g, emojis: EmojiStore.getGuildEmoji(g.id) ?? [] }))
                .filter(({ emojis }) => emojis.length > 0)
                .map(({ g, emojis }) => ({ id: g.id, name: g.name ?? "Unknown", icon: g.icon ?? null, emojis }))
                .sort((a, b) => a.name.localeCompare(b.name));
        } catch { return []; }
    }, []);

    const q = query.trim().toLowerCase();
    const builtinResults = q ? Object.values(BUILTIN_EMOJIS).flat().filter(([name]) => name.includes(q)).slice(0, 200) : null;
    const serverResults = q ? serverGroups.flatMap(g => g.emojis).filter((e: any) => e.name.toLowerCase().includes(q)).slice(0, 200) : null;

    const builtinBtn = ([name, char]: [string, string]) => (
        <div key={name} title={`:${name}:`} onClick={() => onPick(char)}
            style={{ width: 40, height: 40, borderRadius: 6, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 24, lineHeight: "1" }}
            onMouseEnter={ev => (ev.currentTarget.style.background = "var(--background-modifier-hover)")}
            onMouseLeave={ev => (ev.currentTarget.style.background = "transparent")}
        >{char}</div>
    );

    const serverBtn = (e: any) => (
        <div key={e.id} title={`:${e.name}:`} onClick={() => onPick(`<${e.animated ? "a" : ""}:${e.name}:${e.id}>`)}
            style={{ width: 40, height: 40, borderRadius: 6, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
            onMouseEnter={ev => (ev.currentTarget.style.background = "var(--background-modifier-hover)")}
            onMouseLeave={ev => (ev.currentTarget.style.background = "transparent")}
        >
            <img src={`https://cdn.discordapp.com/emojis/${e.id}.${e.animated ? "gif" : "png"}?size=48`} alt={e.name} style={{ width: 28, height: 28, objectFit: "contain" }} />
        </div>
    );

    const tabStyle = (active: boolean): React.CSSProperties => ({
        flex: 1, padding: "8px 0", border: "none", cursor: "pointer", fontWeight: 600, fontSize: 13,
        background: active ? "var(--background-primary)" : "var(--background-secondary)",
        color: active ? "var(--text-normal)" : "var(--text-muted)",
        borderBottom: active ? "2px solid var(--brand-experiment)" : "2px solid transparent",
    });

    return (
        <div style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center" }}
            onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
            <div style={{ background: "var(--background-primary)", borderRadius: 8, width: 440, maxHeight: "72vh", display: "flex", flexDirection: "column", boxShadow: "0 8px 32px rgba(0,0,0,0.4)", overflow: "hidden" }}>
                <div style={{ padding: "10px 16px", borderBottom: "1px solid var(--background-modifier-accent)", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <span style={{ color: "var(--header-primary)", fontWeight: 700, fontSize: 15 }}>Pick an emoji</span>
                    <button onClick={onClose} style={{ background: "none", border: "none", color: "var(--interactive-normal)", fontSize: 20, cursor: "pointer", lineHeight: 1 }}>×</button>
                </div>
                <div style={{ display: "flex", borderBottom: "1px solid var(--background-modifier-accent)" }}>
                    <button style={tabStyle(tab === "builtin")} onClick={() => setTab("builtin")}>😀 Standard</button>
                    <button style={tabStyle(tab === "server")} onClick={() => setTab("server")}>🖼️ Server</button>
                </div>
                <div style={{ padding: "8px 12px", borderBottom: "1px solid var(--background-modifier-accent)" }}>
                    <input autoFocus placeholder="Search emojis..." value={query} onChange={e => setQuery(e.currentTarget.value)}
                        style={{ width: "100%", boxSizing: "border-box", background: "var(--input-background)", color: "var(--text-normal)", border: "1px solid var(--input-border)", borderRadius: 4, padding: "6px 10px", fontSize: 13 }} />
                </div>
                <div style={{ overflowY: "auto", flex: 1, padding: 8 }}>
                    {tab === "builtin" ? (
                        q ? (
                            builtinResults!.length === 0
                                ? <div style={{ color: "var(--text-muted)", padding: 16, textAlign: "center" }}>No results</div>
                                : <div style={{ display: "flex", flexWrap: "wrap", gap: 2 }}>{builtinResults!.map(builtinBtn)}</div>
                        ) : (
                            <>
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 8 }}>
                                    {Object.keys(BUILTIN_EMOJIS).map(cat => (
                                        <button key={cat} onClick={() => setBuiltinCategory(cat)}
                                            style={{ padding: "3px 10px", borderRadius: 12, border: "none", cursor: "pointer", fontSize: 12, fontWeight: 600, background: builtinCategory === cat ? "var(--brand-experiment)" : "var(--background-secondary)", color: builtinCategory === cat ? "#fff" : "var(--text-muted)" }}
                                        >{cat}</button>
                                    ))}
                                </div>
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 2 }}>
                                    {(BUILTIN_EMOJIS[builtinCategory] ?? []).map(builtinBtn)}
                                </div>
                            </>
                        )
                    ) : (
                        q ? (
                            serverResults!.length === 0
                                ? <div style={{ color: "var(--text-muted)", padding: 16, textAlign: "center" }}>No results</div>
                                : <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>{serverResults!.map(serverBtn)}</div>
                        ) : (
                            serverGroups.length === 0
                                ? <div style={{ color: "var(--text-muted)", padding: 16, textAlign: "center" }}>No servers with custom emojis</div>
                                : serverGroups.map(g => (
                                    <div key={g.id}>
                                        <div onClick={() => setExpandedGuild(expandedGuild === g.id ? null : g.id)}
                                            style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 4px", cursor: "pointer", borderRadius: 4 }}
                                            onMouseEnter={ev => (ev.currentTarget.style.background = "var(--background-modifier-hover)")}
                                            onMouseLeave={ev => (ev.currentTarget.style.background = "transparent")}
                                        >
                                            {g.icon
                                                ? <img src={`https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=32`} style={{ width: 24, height: 24, borderRadius: 12 }} alt="" />
                                                : <div style={{ width: 24, height: 24, borderRadius: 12, background: "var(--background-secondary)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, color: "var(--text-muted)", fontWeight: 700 }}>{g.name[0]}</div>
                                            }
                                            <span style={{ flex: 1, color: "var(--text-normal)", fontSize: 13, fontWeight: 600 }}>{g.name}</span>
                                            <span style={{ color: "var(--text-muted)", fontSize: 12 }}>{g.emojis.length} {expandedGuild === g.id ? "▲" : "▼"}</span>
                                        </div>
                                        {expandedGuild === g.id && (
                                            <div style={{ display: "flex", flexWrap: "wrap", gap: 4, padding: "4px 0 8px 0" }}>
                                                {g.emojis.map(serverBtn)}
                                            </div>
                                        )}
                                    </div>
                                ))
                        )
                    )}
                </div>
            </div>
        </div>
    );
}

// ─── Blacklist picker ─────────────────────────────────────────────────────────

function BlacklistPicker({ onDone }: { onDone: () => void; }) {
    const [query, setQuery] = React.useState("");
    const [expanded, setExpanded] = React.useState<Record<string, boolean>>({});
    const [tick, setTick] = React.useState(0);
    const refresh = () => setTick(n => n + 1);

    const guilds = React.useMemo(() =>
        (Object.values(GuildStore.getGuilds()) as any[]).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        []);

    const bl = getBlacklist();
    const q = query.trim().toLowerCase();

    const toggleServer = (guildId: string) => {
        const idx = bl.servers.indexOf(guildId);
        if (idx === -1) bl.servers.push(guildId); else bl.servers.splice(idx, 1);
        setBlacklist(bl); refresh();
    };
    const toggleChannel = (channelId: string) => {
        const idx = bl.channels.indexOf(channelId);
        if (idx === -1) bl.channels.push(channelId); else bl.channels.splice(idx, 1);
        setBlacklist(bl); refresh();
    };

    const btn: React.CSSProperties = { border: "none", borderRadius: 6, padding: "6px 14px", cursor: "pointer", fontWeight: 600, fontSize: 13 };
    const inp: React.CSSProperties = { width: "100%", boxSizing: "border-box", background: "var(--input-background)", color: "var(--text-normal)", border: "1px solid var(--input-border)", borderRadius: 4, padding: "6px 10px", fontSize: 13, margin: "8px 0" };

    const guildRow = (g: any) => {
        const serverBlocked = bl.servers.includes(g.id);
        const channels = getGuildTextChannels(g.id);
        return (
            <div key={g.id} style={{ borderBottom: "1px solid var(--background-modifier-accent)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 4px", cursor: "pointer" }}
                    onClick={() => setExpanded(x => ({ ...x, [g.id]: !x[g.id] }))}
                    onMouseEnter={ev => (ev.currentTarget.style.background = "var(--background-modifier-hover)")}
                    onMouseLeave={ev => (ev.currentTarget.style.background = "transparent")}
                >
                    {g.icon
                        ? <img src={`https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=32`} style={{ width: 24, height: 24, borderRadius: 12 }} alt="" />
                        : <div style={{ width: 24, height: 24, borderRadius: 12, background: "var(--background-secondary)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, color: "var(--text-muted)", fontWeight: 700 }}>{g.name[0]}</div>
                    }
                    <span style={{ flex: 1, color: serverBlocked ? "var(--status-danger)" : "var(--text-normal)", fontWeight: 600, fontSize: 13 }}>{g.name}</span>
                    {serverBlocked && <span style={{ color: "var(--status-danger)", fontSize: 12, fontWeight: 700 }}>✕ blocked</span>}
                    <span style={{ color: "var(--text-muted)", fontSize: 12 }}>{expanded[g.id] ? "▲" : "▼"}</span>
                </div>
                {expanded[g.id] && (
                    <div style={{ paddingLeft: 12, paddingBottom: 4 }}>
                        <div onClick={() => toggleServer(g.id)}
                            style={{ padding: "6px 8px", cursor: "pointer", color: serverBlocked ? "var(--status-danger)" : "var(--text-muted)", fontSize: 13, fontWeight: 600, fontStyle: "italic" }}
                            onMouseEnter={ev => (ev.currentTarget.style.background = "var(--background-modifier-hover)")}
                            onMouseLeave={ev => (ev.currentTarget.style.background = "transparent")}
                        >{serverBlocked ? "✓ Unblock entire server" : "Block entire server"}</div>
                        {channels.length === 0
                            ? <div style={{ color: "var(--text-muted)", fontSize: 12, padding: "4px 8px" }}>No text channels</div>
                            : channels.map((ch: any) => {
                                const blocked = bl.channels.includes(ch.id);
                                return (
                                    <div key={ch.id} onClick={() => toggleChannel(ch.id)}
                                        style={{ display: "flex", alignItems: "center", padding: "5px 8px", cursor: "pointer", color: blocked ? "var(--text-link)" : "var(--text-normal)", fontSize: 13 }}
                                        onMouseEnter={ev => (ev.currentTarget.style.background = "var(--background-modifier-hover)")}
                                        onMouseLeave={ev => (ev.currentTarget.style.background = "transparent")}
                                    >
                                        <span style={{ flex: 1 }}># {ch.name}</span>
                                        {blocked && <span style={{ color: "var(--text-link)", fontWeight: 700 }}>✕</span>}
                                    </div>
                                );
                            })
                        }
                    </div>
                )}
            </div>
        );
    };

    const filtered = q ? guilds.filter((g: any) => g.name.toLowerCase().includes(q) || getGuildTextChannels(g.id).some((ch: any) => ch.name.toLowerCase().includes(q))) : guilds;

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <button onClick={onDone} style={{ ...btn, background: "var(--background-secondary)", color: "var(--text-normal)", alignSelf: "flex-start" }}>← Back</button>
            <div style={{ color: "var(--header-primary)", fontWeight: 700, fontSize: 15 }}>Server blacklist</div>
            <div style={{ color: "var(--text-muted)", fontSize: 13 }}>Block entire servers or individual channels — no reactions will fire there.</div>
            <input placeholder="Search servers or channels..." value={query} onChange={e => setQuery(e.currentTarget.value)} style={inp} />
            <div style={{ overflowY: "auto", maxHeight: 400, border: "1px solid var(--background-modifier-accent)", borderRadius: 6 }}>
                {filtered.length === 0
                    ? <div style={{ color: "var(--text-muted)", padding: 16, textAlign: "center" }}>No matches</div>
                    : filtered.map(guildRow)
                }
            </div>
        </div>
    );
}

// ─── EmojiRow — top-level so it never remounts on parent re-render ────────────

interface EmojiRowProps {
    emojis: string[];
    onRemove: (i: number) => void;
    onAdd: () => void;
    onCommit: (raw: string) => void;
}

function EmojiRow({ emojis, onRemove, onAdd, onCommit }: EmojiRowProps) {
    const [input, setInput] = React.useState("");

    const commit = () => {
        const parsed = parseEmojis(input);
        if (!parsed.length) return;
        parsed.forEach(e => onCommit(e));
        setInput("");
    };

    const inp: React.CSSProperties = {
        background: "var(--input-background)", color: "var(--text-normal)",
        border: "1px solid var(--input-border)", borderRadius: 4,
        padding: "6px 10px", fontSize: 14, flex: 1,
    };
    const btn: React.CSSProperties = {
        border: "none", borderRadius: 4, padding: "7px 14px",
        cursor: "pointer", fontWeight: 600, fontSize: 13,
        background: "var(--background-tertiary)", color: "var(--text-normal)",
    };

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", minHeight: 36 }}>
                {emojis.map((e, i) => <EmojiToken key={i} raw={e} onRemove={() => onRemove(i)} />)}
                <div onClick={onAdd} title="Browse emoji picker"
                    style={{ width: 28, height: 28, borderRadius: 4, cursor: "pointer", background: "var(--background-secondary)", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--interactive-normal)", fontSize: 18, fontWeight: 700 }}
                    onMouseEnter={ev => (ev.currentTarget.style.background = "var(--background-modifier-hover)")}
                    onMouseLeave={ev => (ev.currentTarget.style.background = "var(--background-secondary)")}
                >+</div>
                {emojis.length === 0 && <span style={{ color: "var(--text-muted)", fontSize: 12 }}>Click + to browse, or type below</span>}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
                <input
                    value={input}
                    onChange={e => setInput(e.currentTarget.value)}
                    onKeyDown={e => { if (e.key === "Enter") { commit(); e.preventDefault(); } }}
                    placeholder=":sob: :fire: 👍 or paste emoji"
                    style={inp}
                />
                <button onClick={commit} style={btn}>Add</button>
            </div>
            <div style={{ color: "var(--text-muted)", fontSize: 11 }}>Type :shortcode: or paste emoji, then Enter or Add</div>
        </div>
    );
}

// ─── Settings UI ──────────────────────────────────────────────────────────────

function AutoReactSettings() {
    const [users, setUsersState] = React.useState<UserMap>(getUsers);
    const [newId, setNewId] = React.useState("");
    const [newLabel, setNewLabel] = React.useState("");
    const [newEmojis, setNewEmojis] = React.useState<string[]>([]);
    const [editTarget, setEditTarget] = React.useState<string | null>(null);
    const [editEmojis, setEditEmojis] = React.useState<string[]>([]);
    const [adding, setAdding] = React.useState(false);
    const [showPicker, setShowPicker] = React.useState<"new" | "edit" | null>(null);
    const [showBlacklist, setShowBlacklist] = React.useState(false);
    const [blTick, setBlTick] = React.useState(0);

    const persist = (next: UserMap) => { setUsers(next); setUsersState({ ...next }); };

    const addUser = () => {
        const uid = newId.trim();
        if (!uid) return;
        persist({ ...users, [uid]: { label: newLabel.trim() || uid, emojis: newEmojis, enabled: true } });
        setNewId(""); setNewLabel(""); setNewEmojis([]); setAdding(false);
    };
    const removeUser = (uid: string) => { const next = { ...users }; delete next[uid]; persist(next); };
    const toggleUser = (uid: string) => persist({ ...users, [uid]: { ...users[uid], enabled: !users[uid].enabled } });
    const saveEmojis = () => {
        if (!editTarget) return;
        persist({ ...users, [editTarget]: { ...users[editTarget], emojis: editEmojis } });
        setEditTarget(null);
    };

    const handlePickerPick = (token: string) => {
        if (showPicker === "new") setNewEmojis(prev => [...prev, token]);
        else if (showPicker === "edit") setEditEmojis(prev => [...prev, token]);
    };

    const inp: React.CSSProperties = { background: "var(--input-background)", color: "var(--text-normal)", border: "1px solid var(--input-border)", borderRadius: 4, padding: "6px 10px", width: "100%", boxSizing: "border-box", fontSize: 14 };
    const btn = (extra?: React.CSSProperties): React.CSSProperties => ({ border: "none", borderRadius: 4, padding: "7px 14px", cursor: "pointer", fontWeight: 600, fontSize: 13, ...extra });


    const bl = getBlacklist();
    const blCount = bl.servers.length + bl.channels.length;

    if (showBlacklist) {
        return <BlacklistPicker onDone={() => { setShowBlacklist(false); setBlTick(n => n + 1); }} />;
    }

    if (showPicker) {
        return (
            <div>
                <EmojiPicker onPick={handlePickerPick} onClose={() => setShowPicker(null)} />
                {editTarget && users[editTarget] ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                        <button onClick={() => setEditTarget(null)} style={btn({ background: "var(--background-secondary)", color: "var(--text-normal)", alignSelf: "flex-start" })}>← Back</button>
                    </div>
                ) : null}
            </div>
        );
    }

    if (editTarget && users[editTarget]) {
        return (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <button onClick={() => setEditTarget(null)} style={btn({ background: "var(--background-secondary)", color: "var(--text-normal)", alignSelf: "flex-start" })}>← Back</button>
                <div style={{ color: "var(--header-primary)", fontWeight: 700, fontSize: 15 }}>Editing: {users[editTarget].label || editTarget}</div>
                <div style={{ color: "var(--text-muted)", fontSize: 12 }}>Click an emoji to remove. Click + to add.</div>
                <EmojiRow emojis={editEmojis} onRemove={i => setEditEmojis(prev => prev.filter((_, idx) => idx !== i))} onAdd={() => setShowPicker("edit")} onCommit={e => setEditEmojis(prev => [...prev, e])} />
                <button onClick={saveEmojis} style={btn({ background: "var(--button-positive-background)", color: "#fff", alignSelf: "flex-start" })}>Save</button>
            </div>
        );
    }

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {adding ? (
                <div style={{ background: "var(--background-secondary)", borderRadius: 6, padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ color: "var(--text-muted)", fontSize: 12, textTransform: "uppercase", letterSpacing: "0.05em" }}>Display name (optional)</div>
                    <input value={newLabel} onChange={e => setNewLabel(e.currentTarget.value)} placeholder="John Doe" style={inp} />
                    <div style={{ color: "var(--text-muted)", fontSize: 12, textTransform: "uppercase", letterSpacing: "0.05em" }}>User ID</div>
                    <input value={newId} onChange={e => setNewId(e.currentTarget.value)} placeholder="123456789012345678" style={inp} />
                    <div style={{ color: "var(--text-muted)", fontSize: 12, textTransform: "uppercase", letterSpacing: "0.05em" }}>Emojis</div>
                    <EmojiRow emojis={newEmojis} onRemove={i => setNewEmojis(prev => prev.filter((_, idx) => idx !== i))} onAdd={() => setShowPicker("new")} onCommit={e => setNewEmojis(prev => [...prev, e])} />
                    <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                        <button onClick={addUser} style={btn({ background: "var(--button-positive-background)", color: "#fff" })}>Add</button>
                        <button onClick={() => { setAdding(false); setNewId(""); setNewLabel(""); setNewEmojis([]); }} style={btn({ background: "var(--background-tertiary)", color: "var(--text-normal)" })}>Cancel</button>
                    </div>
                </div>
            ) : (
                <button onClick={() => setAdding(true)} style={btn({ background: "var(--button-positive-background)", color: "#fff", alignSelf: "flex-start" })}>+ Add user</button>
            )}

            {/* Blacklist button */}
            <button onClick={() => setShowBlacklist(true)} style={btn({ background: blCount > 0 ? "rgba(242,63,67,0.15)" : "var(--background-secondary)", color: blCount > 0 ? "var(--status-danger)" : "var(--text-muted)", alignSelf: "flex-start" })}>
                🚫 Blacklist {blCount > 0 ? `(${blCount} blocked)` : ""}
            </button>

            <div style={{ color: "var(--header-primary)", fontWeight: 700, fontSize: 13, textTransform: "uppercase", letterSpacing: "0.05em", marginTop: 4 }}>
                Watched users ({Object.keys(users).length})
            </div>
            {Object.keys(users).length === 0 && <div style={{ color: "var(--text-muted)", fontSize: 13 }}>No users added yet.</div>}
            {Object.entries(users).map(([uid, cfg]) => (
                <div key={uid} style={{ background: "var(--background-secondary)", borderRadius: 6, padding: 12, display: "flex", flexDirection: "column", gap: 8, opacity: cfg.enabled ? 1 : 0.6 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <div>
                            <div style={{ color: "var(--text-normal)", fontWeight: 600 }}>{cfg.label || uid}</div>
                            <div style={{ color: "var(--text-muted)", fontSize: 12 }}>{uid}</div>
                        </div>
                        <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", color: "var(--text-muted)", fontSize: 13 }}>
                            <input type="checkbox" checked={cfg.enabled} onChange={() => toggleUser(uid)} />
                            {cfg.enabled ? "On" : "Off"}
                        </label>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", minHeight: 28 }}>
                        {cfg.emojis.length > 0 ? cfg.emojis.map((e, i) => <EmojiToken key={i} raw={e} />) : <span style={{ color: "var(--text-muted)", fontSize: 12 }}>No emojis set</span>}
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                        <button onClick={() => { setEditTarget(uid); setEditEmojis([...cfg.emojis]); }} style={btn({ background: "var(--background-tertiary)", color: "var(--text-normal)" })}>✏ Edit emojis</button>
                        <button onClick={() => removeUser(uid)} style={btn({ background: "var(--button-danger-background)", color: "#fff" })}>Remove</button>
                    </div>
                </div>
            ))}
        </div>
    );
}

// ─── Plugin definition ────────────────────────────────────────────────────────

const settings = definePluginSettings({
    usersJson: {
        type: OptionType.STRING,
        description: "Watched users (managed by UI)",
        default: "{}",
        hidden: true,
    },
    blacklistJson: {
        type: OptionType.STRING,
        description: "Blacklisted servers/channels (managed by UI)",
        default: "{}",
        hidden: true,
    },
    ui: {
        type: OptionType.COMPONENT,
        description: "Manage watched users, emojis, and blacklist",
        component: AutoReactSettings,
    },
});

function onMessageCreate(payload: any) {
    if (payload.optimistic) return;
    const msg = payload.message;
    if (!msg) return;
    const authorId: string = msg.author?.id;
    if (!authorId) return;
    const channelId: string = msg.channel_id;
    const guildId: string | undefined = ChannelStore.getChannel(channelId)?.guild_id;
    const bl = getBlacklist();
    if (guildId && bl.servers.includes(guildId)) return;
    if (channelId && bl.channels.includes(channelId)) return;
    const cfg = getUsers()[authorId];
    if (cfg?.enabled && cfg.emojis.length > 0) {
        reactToMessage(channelId, msg.id, cfg.emojis);
    }
}

export default definePlugin({
    name: "AutoReact",
    description: "Automatically reacts to messages from watched users. Supports server/channel blacklist.",
    authors: [{ name: "brotherguns", id: 877502759404974110n }],
    tags: ["Reactions", "Utility"],
    settings,
    start() { FluxDispatcher.subscribe("MESSAGE_CREATE", onMessageCreate); },
    stop() { FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessageCreate); },
});
