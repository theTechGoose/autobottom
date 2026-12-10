/** Google Sheets API v4 client — JWT → access token → spreadsheets.values.append.
 *  Minimal implementation for chargeback/wire deduction reporting.
 *
 *  Service-account JSON lives in S3 (Deno Deploy refuses to store JSON as a raw
 *  env var). Requires:
 *
 *    S3_BUCKET (or AWS_S3_BUCKET)  — bucket already used elsewhere
 *    SHEETS_SA_S3_KEY              — S3 object key of the SA JSON
 *                                     (e.g. "credentials/sheets-sa.json")
 *    CHARGEBACKS_SHEET_ID          — target spreadsheet (or the env var the
 *                                     caller names, e.g. AUDITS_COMPLETED_SHEET_ID)
 *
 *  Returns null if anything is missing so the caller can surface a clear
 *  configuration error in the UI. No external deps; signing uses crypto.subtle.
 *
 *  Port of main:providers/sheets.ts + main:main.ts post-to-sheet SA loader. */

import { S3Ref } from "@core/data/s3/mod.ts";
import { googleTokenUrl, sheetsBaseUrl } from "@core/config/endpoints.ts";

export interface SheetsCredentials {
  clientEmail: string;
  privateKey: string;
  sheetId: string;
}

/** Async — reads the SA JSON from S3 and returns the parsed credentials for
 *  the spreadsheet named by env var `sheetIdEnv` (chargebacks/wire by default;
 *  the reviewer sheet passes AUDITS_COMPLETED_SHEET_ID).
 *  Returns null on any missing config or failed lookup. */
export async function loadSheetsCredentials(
  sheetIdEnv = "CHARGEBACKS_SHEET_ID",
): Promise<SheetsCredentials | null> {
  const bucket = Deno.env.get("S3_BUCKET") ?? Deno.env.get("AWS_S3_BUCKET") ?? "";
  const saKey = Deno.env.get("SHEETS_SA_S3_KEY") ?? "";
  const sheetId = Deno.env.get(sheetIdEnv) ?? "";
  if (!bucket || !saKey || !sheetId) return null;
  try {
    const bytes = await new S3Ref(bucket, saKey).get();
    if (!bytes) return null;
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { client_email?: string; private_key?: string };
    if (!parsed.client_email || !parsed.private_key) return null;
    return { clientEmail: parsed.client_email, privateKey: parsed.private_key, sheetId };
  } catch (err) {
    console.error(`❌ [SHEETS] loadSheetsCredentials failed:`, err);
    return null;
  }
}

function b64urlEncode(bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let bin = "";
  for (const b of data) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

async function signJwt(clientEmail: string, privateKeyPem: string, scope: string): Promise<string> {
  const header = { alg: "RS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    iss: clientEmail,
    scope,
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  };
  const toSign = `${b64urlEncode(JSON.stringify(header))}.${b64urlEncode(JSON.stringify(claim))}`;
  const keyBuf = pemToArrayBuffer(privateKeyPem);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    keyBuf,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(toSign)));
  return `${toSign}.${b64urlEncode(sig)}`;
}

async function getAccessToken(creds: SheetsCredentials): Promise<string> {
  const jwt = await signJwt(creds.clientEmail, creds.privateKey, "https://www.googleapis.com/auth/spreadsheets");
  const res = await fetch(googleTokenUrl(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(jwt)}`,
  });
  if (!res.ok) throw new Error(`Google token exchange failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  const token = data.access_token as string | undefined;
  if (!token) throw new Error("Google token response missing access_token");
  return token;
}

/** Read whole columns of a tab, column-major and sheet-row aligned:
 *  `result[c][r]` is the cell in requested column `c`, sheet row `r + 1`.
 *
 *  The tabs are append-only and carry no key column, so "is this row already
 *  posted?" can only be answered by re-reading what is there. Only the keying
 *  columns are fetched — a full A:Z read of a year-old tab is megabytes.
 *
 *  Values come back FORMATTED (what the cell displays): `USER_ENTERED` appends
 *  let Google coerce "8/5/2026" into a real date, so the round-trip is a
 *  display string in the sheet's locale, not the string that was written.
 *  Callers must normalise before comparing. */
export async function readSheetColumns(
  creds: SheetsCredentials,
  tabName: string,
  columns: string[],
): Promise<string[][]> {
  if (!columns.length) return [];
  const token = await getAccessToken(creds);
  const qs = columns
    .map((c) => `ranges=${encodeURIComponent(`${tabName}!${c}:${c}`)}`)
    .join("&");
  const url = `${sheetsBaseUrl()}/spreadsheets/${encodeURIComponent(creds.sheetId)}/values:batchGet?${qs}&majorDimension=COLUMNS`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Sheets read failed: ${res.status} ${await res.text()}`);
  const data = await res.json() as { valueRanges?: { values?: unknown[][] }[] };
  return columns.map((_, i) => {
    const col = data.valueRanges?.[i]?.values?.[0] ?? [];
    return col.map((v) => (v == null ? "" : String(v)));
  });
}

/** Append rows to a given sheet tab. Tab must already exist.
 *  Rows are `(string | number)[][]` (no header — caller includes it if wanted). */
export async function appendSheetRows(
  creds: SheetsCredentials,
  tabName: string,
  rows: (string | number)[][],
): Promise<{ appended: number }> {
  if (!rows.length) return { appended: 0 };
  const token = await getAccessToken(creds);
  const range = encodeURIComponent(`${tabName}!A:Z`);
  const url = `${sheetsBaseUrl()}/spreadsheets/${encodeURIComponent(creds.sheetId)}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ values: rows }),
  });
  if (!res.ok) throw new Error(`Sheets append failed: ${res.status} ${await res.text()}`);
  return { appended: rows.length };
}
