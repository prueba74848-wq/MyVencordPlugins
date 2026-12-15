/*
 * PSN ID Lookup - main process side.
 * Discord's renderer can't call Sony's endpoints (CORS/CSP, no Cookie header,
 * no access to redirect headers), so every request is made from here.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { randomUUID } from "crypto";
import { IpcMainInvokeEvent } from "electron";
import { IncomingHttpHeaders } from "http";
import { request } from "https";

const CLIENT_ID = "09515159-7237-4370-9b40-3806e67c0891";
const CLIENT_AUTH = "Basic MDk1MTUxNTktNzIzNy00MzcwLTliNDAtMzgwNmU2N2MwODkxOnVjUGprYTV0bnRCMktxc1A=";
const REDIRECT = "com.scee.psxandroid.scecompcall://redirect";
const SCOPE = "psn:mobile.v2.core psn:clientapp";
const USER_AGENT = "okhttp/4.9.2";

interface Response {
    status: number;
    headers: IncomingHttpHeaders;
    body: string;
}

export type LookupResult =
    | { ok: true; onlineId: string; accountId: string; }
    | { ok: false; error: string; };

let session: { npsso: string; access: string; expires: number; } | null = null;

// Never follows redirects: the auth code is read from the Location header.
function send(url: string, headers: Record<string, string>, body?: string) {
    return new Promise<Response>((resolve, reject) => {
        const req = request(url, {
            method: body == null ? "GET" : "POST",
            headers: { "User-Agent": USER_AGENT, ...headers }
        }, res => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", chunk => data += chunk);
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
            res.on("error", reject);
        });

        req.setTimeout(15_000, () => req.destroy(new Error("PSN request timed out.")));
        req.on("error", reject);
        req.end(body);
    });
}

function parseJson(res: Response): any {
    try {
        return JSON.parse(res.body);
    } catch {
        throw new Error(`PSN returned an unreadable response (HTTP ${res.status}).`);
    }
}

async function accessToken(npsso: string) {
    if (session && session.npsso === npsso && session.expires > Date.now() + 60_000)
        return session.access;

    const cid = randomUUID();
    const query = new URLSearchParams({
        access_type: "offline", cid, client_id: CLIENT_ID,
        device_base_font_size: "10", device_profile: "mobile", elements_visibility: "no_aclink",
        enable_scheme_error_code: "true", no_captcha: "true", PlatformPrivacyWs1: "minimal",
        redirect_uri: REDIRECT, response_type: "code", scope: SCOPE,
        service_entity: "urn:service-entity:psn", service_logo: "ps", smcid: "psapp:signin",
        support_scheme: "sneiprls", turnOnTrustedBrowser: "true", ui: "pr"
    });

    const auth = await send(`https://ca.account.sony.com/api/authz/v3/oauth/authorize?${query}`, {
        Cookie: `npsso=${npsso}`,
        "X-Requested-With": "com.scee.psxandroid"
    });

    const location = auth.headers.location ?? "";
    if (/[?&]error=/.test(location))
        throw new Error(/error_code=4165/.test(location) ? "NPSSO token is expired or incorrect." : "PSN authentication failed.");

    const code = /[?&]code=([^&]+)/.exec(location)?.[1];
    if (!code)
        throw new Error(`PSN did not accept the NPSSO token (HTTP ${auth.status}). It is most likely expired or invalid: sign in at playstation.com, open ca.account.sony.com/api/v1/ssocookie, and paste the fresh 64-character token in the plugin settings.`);

    const res = await send("https://ca.account.sony.com/api/authz/v3/oauth/token", {
        Authorization: CLIENT_AUTH,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "com.sony.snei.np.android.sso.share.oauth.versa.USER_AGENT",
        "X-Psn-Correlation-Id": cid
    }, new URLSearchParams({
        cid,
        code: decodeURIComponent(code),
        grant_type: "authorization_code",
        redirect_uri: REDIRECT,
        scope: SCOPE,
        token_format: "jwt"
    }).toString());

    const json = parseJson(res);
    if (!json.access_token)
        throw new Error(`Token request failed (HTTP ${res.status}): ${json.error_description ?? json.error ?? "no access token"}`);

    session = { npsso, access: json.access_token, expires: Date.now() + (json.expires_in || 3600) * 1000 };
    return session.access;
}

async function psnGet(npsso: string, url: string) {
    const res = await send(url, { Authorization: `Bearer ${await accessToken(npsso)}` });
    const json = parseJson(res);

    if (res.status < 200 || res.status >= 300)
        throw new Error(json?.error?.message || `PSN lookup failed (HTTP ${res.status}).`);

    return json;
}

const fail = (e: unknown): LookupResult => ({ ok: false, error: e instanceof Error ? e.message : String(e) });

export async function idToName(_: IpcMainInvokeEvent, npsso: string, accountId: string): Promise<LookupResult> {
    try {
        if (!/^\d+$/.test(accountId)) throw new Error("Invalid account ID.");

        const json = await psnGet(npsso, `https://m.np.playstation.com/api/userProfile/v1/internal/users/${accountId}/profiles`);
        if (!json.onlineId) throw new Error("No online ID in response.");

        return { ok: true, onlineId: json.onlineId, accountId };
    } catch (e) {
        return fail(e);
    }
}

export async function nameToId(_: IpcMainInvokeEvent, npsso: string, name: string): Promise<LookupResult> {
    try {
        const json = await psnGet(npsso, `https://us-prof.np.community.playstation.net/userProfile/v1/users/${encodeURIComponent(name)}/profile2?fields=accountId,onlineId,currentOnlineId`);
        const profile = json.profile || json;
        if (!profile.accountId) throw new Error("User not found.");

        return { ok: true, onlineId: profile.onlineId || name, accountId: String(profile.accountId) };
    } catch (e) {
        return fail(e);
    }
}
