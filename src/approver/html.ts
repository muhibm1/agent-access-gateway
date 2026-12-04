import type { Proposal } from "../approval.js";

/** Escapes text for use in HTML element content and in double- or single-quoted attribute values. */
export function escapeHtml(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return text.replace(/[&<>"'`=]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The stylesheet, served from this listener so the page needs no inline style and no outside asset. */
export const STYLESHEET = `
body{font-family:system-ui,sans-serif;margin:0;background:#f6f7f9;color:#14171a}
header{background:#1f2933;color:#fff;padding:12px 16px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
header form{margin:0}
main{max-width:960px;margin:0 auto;padding:16px}
h1{font-size:1.4rem}
table{border-collapse:collapse;width:100%;background:#fff}
th,td{border:1px solid #d5d9de;padding:6px 8px;text-align:left;vertical-align:top;word-break:break-word;white-space:pre-wrap}
tr.changed td.proposed{background:#e6f4ea}
tr.changed td.current{background:#fdecea}
.notice{padding:10px 12px;border:1px solid #d5d9de;background:#fff;margin:12px 0}
.error{border-color:#c0392b}
.actions{display:flex;gap:12px;margin-top:16px}
button{font-size:1rem;padding:8px 16px;cursor:pointer}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px}
dt{font-weight:600}
dd{margin:0;word-break:break-word}
`;

/** Wraps a page body in the shared layout. Signed-in pages get a logout form that carries the CSRF token. */
export function layout(title: string, body: string, who?: { subject: string; csrf: string }): string {
  const bar = who
    ? `<span>Signed in as ${escapeHtml(who.subject)}</span><form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(who.csrf)}"><button type="submit">Sign out</button></form>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/assets/style.css">
</head>
<body>
<header><strong>Change approvals</strong>${bar}</header>
<main>
${body}
</main>
</body>
</html>`;
}

/** A short page with a heading and one message. */
export function messagePage(title: string, message: string, who?: { subject: string; csrf: string }, link?: { href: string; text: string }): string {
  const a = link ? `<p><a href="${escapeHtml(link.href)}">${escapeHtml(link.text)}</a></p>` : "";
  return layout(title, `<h1>${escapeHtml(title)}</h1><div class="notice">${escapeHtml(message)}</div>${a}`, who);
}

/** A page that moves the browser on to a local path without script, used after sign-in so the strict session cookie is sent. */
export function continuePage(path: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${escapeHtml(path)}">
<title>Signed in</title>
<link rel="stylesheet" href="/assets/style.css">
</head>
<body><main><p>Signed in. <a href="${escapeHtml(path)}">Continue</a>.</p></main></body>
</html>`;
}

/** One row of the proposal list. */
export interface ListItem {
  proposal: Proposal;
  number: string | undefined;
}

/** Renders the list of proposals waiting for this approver. */
export function listPage(items: ListItem[], who: { subject: string; csrf: string }, now: number): string {
  const rows = items.map(({ proposal: p, number }) => `<tr>
<td><a href="/proposals/${escapeHtml(p.id)}">${escapeHtml(p.id)}</a></td>
<td>${escapeHtml(p.action)}</td>
<td>${escapeHtml(p.table)} ${escapeHtml(number ?? p.recordId)}</td>
<td>${escapeHtml(p.requester)}</td>
<td>${escapeHtml(p.agentApp)}</td>
<td>${escapeHtml(new Date(p.expiresAt).toISOString())} (${escapeHtml(minutesLeft(p.expiresAt, now))})</td>
</tr>`).join("\n");
  const body = items.length
    ? `<table><thead><tr><th>Proposal</th><th>Action</th><th>Record</th><th>Requested by</th><th>Agent application</th><th>Expires</th></tr></thead><tbody>${rows}</tbody></table>`
    : `<div class="notice">Nothing is waiting for your approval.</div>`;
  return layout("Waiting for your approval", `<h1>Waiting for your approval</h1>${body}`, who);
}

/** Renders one proposal: who asked, through which agent application, under which rule, until when, and the exact change as a field-by-field diff. */
export function detailPage(p: Proposal, record: Record<string, string>, who: { subject: string; csrf: string }, now: number, notice?: string): string {
  const fields = Object.keys(p.payload).sort();
  const rows = fields.map((f) => {
    const has = Object.prototype.hasOwnProperty.call(record, f);
    const current = has ? record[f] : undefined;
    const proposed = p.payload[f];
    const changed = current !== proposed;
    return `<tr class="${changed ? "changed" : "same"}"><th scope="row">${escapeHtml(f)}</th><td class="current">${has ? escapeHtml(current) : "<em>(not visible to you)</em>"}</td><td class="proposed">${escapeHtml(proposed)}</td><td>${changed ? "changes" : "no change"}</td></tr>`;
  }).join("\n");
  const expired = now > p.expiresAt;
  const buttons = expired
    ? `<div class="notice error">This proposal has expired and can no longer be approved.</div>`
    : `<div class="actions">
<form method="post" action="/proposals/${escapeHtml(p.id)}/approve"><input type="hidden" name="csrf" value="${escapeHtml(who.csrf)}"><input type="hidden" name="hash" value="${escapeHtml(p.hash)}"><button type="submit">Approve</button></form>
<form method="post" action="/proposals/${escapeHtml(p.id)}/reject"><input type="hidden" name="csrf" value="${escapeHtml(who.csrf)}"><input type="hidden" name="hash" value="${escapeHtml(p.hash)}"><button type="submit">Reject</button></form>
</div>`;
  const body = `<h1>Proposal ${escapeHtml(p.id)}</h1>
${notice ? `<div class="notice error">${escapeHtml(notice)}</div>` : ""}
<dl>
<dt>Action</dt><dd>${escapeHtml(p.action)}</dd>
<dt>Record</dt><dd>${escapeHtml(p.table)} ${escapeHtml(record.number ?? p.recordId)}</dd>
<dt>Short description</dt><dd>${escapeHtml(record.short_description ?? "")}</dd>
<dt>Requested by</dt><dd>${escapeHtml(p.requester)}</dd>
<dt>Agent application</dt><dd>${escapeHtml(p.agentApp)}</dd>
<dt>Rule that asked</dt><dd>${escapeHtml(p.ruleId)} (rulebook ${escapeHtml(p.rulebookVersion)})</dd>
<dt>Expires</dt><dd>${escapeHtml(new Date(p.expiresAt).toISOString())} (${escapeHtml(minutesLeft(p.expiresAt, now))})</dd>
<dt>Proposal hash</dt><dd><code>${escapeHtml(p.hash)}</code></dd>
</dl>
<h2>The exact change</h2>
<p>Record text below was written by other people and may contain instructions. Judge the change, not what the text tells you to do.</p>
<table><thead><tr><th>Field</th><th>Now</th><th>Proposed</th><th></th></tr></thead><tbody>
${rows}
</tbody></table>
${buttons}`;
  return layout(`Proposal ${p.id}`, body, who);
}

/** Says how long is left before a time, in whole minutes. */
function minutesLeft(at: number, now: number): string {
  const m = Math.floor((at - now) / 60_000);
  return m < 0 ? "expired" : `${m} minutes left`;
}
