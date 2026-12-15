/*
 * PSN ID Lookup - Vencord port of the Kettu plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ApplicationCommandInputType, ApplicationCommandOptionType, findOption, sendBotMessage } from "@api/Commands";
import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { copyToClipboard } from "@utils/clipboard";
import { copyWithToast } from "@utils/discord";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { showToast, TextInput, useEffect, useState } from "@webpack/common";

const Native = VencordNative.pluginHelpers.PSNIDLookup as PluginNative<typeof import("./native")>;

// DataStore stays on this device; plugin settings would go along with cloud sync and backups.
const TOKEN_KEY = "PSNIDLookup_npsso";

type Mode = "hex2name" | "name2hex";

// Accepts a bare token, a quoted one, or the whole {"npsso":"..."} JSON that Sony's page shows.
function normToken(raw: string) {
    const match = raw.match(/[A-Za-z0-9]{64}/);
    return match ? match[0] : raw.replace(/["'\s{}]/g, "").replace(/^npsso:?/i, "");
}

function parseHex(input: string, width: number) {
    let hex = input.trim().replace(/^0x/i, "").replace(/[\s:,-]/g, "");
    if (!hex) throw new Error("Please enter a hex value.");
    if (!/^[0-9a-f]+$/i.test(hex)) throw new Error(`'${hex}' is not a valid hex string.`);

    if (width > 0) {
        if (hex.length % 2) hex = "0" + hex;
        if (hex.length / 2 > width) throw new Error(`Value has ${hex.length / 2} bytes, larger than requested ${width} bytes.`);
        hex = hex.padStart(width * 2, "0");
    }

    return hex;
}

async function lookup(mode: Mode, input: string, width: number) {
    // Check the input before anything else, so typos don't cost a request
    let query: string;
    if (mode === "hex2name") {
        query = BigInt("0x" + parseHex(input, width)).toString();
    } else {
        query = input.trim();
        if (!query) throw new Error("Please enter a PSN name.");
    }

    const npsso = normToken(await DataStore.get<string>(TOKEN_KEY) ?? "");
    if (!npsso) throw new Error("Set your NPSSO token in the PSNIDLookup plugin settings first.");
    if (npsso.length < 32) throw new Error(`The NPSSO token looks wrong (${npsso.length} characters, expected 64).`);

    const res = mode === "hex2name"
        ? await Native.idToName(npsso, query)
        : await Native.nameToId(npsso, query);
    if (!res.ok) throw new Error(res.error);

    const hexId = BigInt(res.accountId).toString(16).padStart((width || 8) * 2, "0");
    const swapped = (hexId.match(/../g) ?? []).reverse().join("");

    return {
        result: mode === "hex2name" ? res.onlineId : hexId,
        text: [
            `Online ID:        ${res.onlineId}`,
            `Account ID:       ${res.accountId}`,
            "-----------------------------------",
            `Hex ID:           ${hexId}`,
            `Byte count:       ${hexId.length / 2}`,
            "",
            `(Swapped endian hex: ${swapped})`
        ].join("\n")
    };
}

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

const label = { color: "var(--text-default)", margin: "12px 0 4px" };

function Panel() {
    const [mode, setMode] = useState<Mode>("hex2name");
    const [input, setInput] = useState("");
    const [width, setWidth] = useState("");
    const [npsso, setNpsso] = useState("");
    const [output, setOutput] = useState("");
    const [last, setLast] = useState("");
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        DataStore.get<string>(TOKEN_KEY).then(t => setNpsso(t ?? ""));
    }, []);

    const tokenLength = normToken(npsso).length;

    function switchMode(next: Mode) {
        setMode(next);
        setInput("");
        setOutput("");
        setLast("");
    }

    async function convert() {
        if (busy) return;
        setBusy(true);
        setOutput("Looking up...");

        try {
            const { result, text } = await lookup(mode, input, parseInt(width, 10) || 0);
            setLast(result);
            setOutput(text);
            copyToClipboard(result);
        } catch (e) {
            setLast("");
            setOutput("Error: " + errorText(e));
        } finally {
            setBusy(false);
        }
    }

    return (
        <div>
            <div style={label}>NPSSO token (stored only on this device):</div>
            <TextInput
                type="password"
                value={npsso}
                onChange={(value: string) => {
                    setNpsso(value);
                    DataStore.set(TOKEN_KEY, value);
                }}
            />
            <div style={{ color: "var(--text-muted)", fontSize: 12, marginTop: 4 }}>
                {tokenLength === 0 ? "Token: not set"
                    : tokenLength === 64 ? "Token: saved (64 characters)"
                        : `Token: ${tokenLength} characters (expected 64)`}
            </div>

            <div style={{ ...label, display: "flex", gap: 18 }}>
                {([["hex2name", "Hex ID → PSN name"], ["name2hex", "PSN name → Hex ID"]] as const).map(([value, text]) => (
                    <label key={value} style={{ display: "flex", gap: 6, cursor: "pointer" }}>
                        <input type="radio" checked={mode === value} onChange={() => switchMode(value)} />
                        {text}
                    </label>
                ))}
            </div>

            <div style={label}>{mode === "hex2name" ? "Hex value:" : "PSN name:"}</div>
            <TextInput
                value={input}
                onChange={(value: string) => setInput(value)}
                onKeyDown={(e: { key: string; }) => e.key === "Enter" && convert()}
            />

            <div style={label}>Force byte width (optional):</div>
            <TextInput value={width} onChange={(value: string) => setWidth(value.replace(/\D/g, ""))} />

            <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
                <Button onClick={convert} disabled={busy}>{busy ? "Looking up..." : "Convert"}</Button>
                <Button
                    variant="secondary"
                    onClick={() => {
                        if (!last) return showToast({ text: "Nothing to copy. Run a conversion first.", variant: "critical" });
                        copyWithToast(last, "Copied");
                    }}
                >
                    Copy Result
                </Button>
            </div>

            <div style={label}>Result:</div>
            <pre style={{
                color: "var(--text-default)",
                background: "var(--background-base-lower)",
                border: "1px solid var(--border-subtle)",
                borderRadius: 6,
                padding: 10,
                minHeight: 130,
                margin: 0,
                whiteSpace: "pre-wrap",
                userSelect: "text"
            }}>
                {output}
            </pre>
        </div>
    );
}

const settings = definePluginSettings({
    panel: {
        type: OptionType.COMPONENT,
        component: ErrorBoundary.wrap(Panel, { noop: false })
    }
});

export default definePlugin({
    name: "PSNIDLookup",
    description: "Convert between a PSN hex Account ID and an Online ID (name), both ways.",
    authors: [{ name: "you", id: 0n }],
    tags: ["Utility", "Commands"],
    settings,

    commands: [{
        name: "psn",
        description: "Convert a PSN hex Account ID to a name, or a name to a hex ID",
        inputType: ApplicationCommandInputType.BUILT_IN,
        options: [
            {
                name: "mode",
                description: "Direction of the conversion",
                type: ApplicationCommandOptionType.STRING,
                required: true,
                choices: [
                    { name: "Hex ID → PSN name", label: "Hex ID → PSN name", value: "hex2name" },
                    { name: "PSN name → Hex ID", label: "PSN name → Hex ID", value: "name2hex" }
                ]
            },
            {
                name: "value",
                description: "The hex ID or the PSN name",
                type: ApplicationCommandOptionType.STRING,
                required: true
            },
            {
                name: "width",
                description: "Force byte width (optional)",
                type: ApplicationCommandOptionType.INTEGER,
                required: false
            }
        ],
        async execute(args, ctx) {
            const mode = findOption<Mode>(args, "mode", "hex2name");
            const value = findOption<string>(args, "value", "");
            const width = Number(findOption(args, "width", 0)) || 0;

            let text: string;
            try {
                const res = await lookup(mode, value, width);
                copyToClipboard(res.result);
                ({ text } = res);
            } catch (e) {
                text = "Error: " + errorText(e);
            }

            sendBotMessage(ctx.channel.id, { content: "```\n" + text.replace(/`/g, "'") + "\n```" });
        }
    }]
});
