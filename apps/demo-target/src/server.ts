import { randomBytes, randomInt } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A deliberately small, dependency-free web app used as the test target for integration and end-to-end tests.
 * It is not part of the desktop app and the agent has no knowledge of it: every behaviour below must be
 * discovered through the browser.
 */

export const DEMO_USERS = {
  "qa.user@example.test": { password: "Correct-Horse-9", name: "QA User", role: "manager" },
};
export type DemoUser = keyof typeof DEMO_USERS;

const STATUSES = ["Pending", "Confirmed", "Packed", "Shipped", "Delivered"] as const;
type Status = (typeof STATUSES)[number];
const NEXT: Record<Status, Status | null> = {
  Pending: "Confirmed",
  Confirmed: "Packed",
  Packed: "Shipped",
  Shipped: "Delivered",
  Delivered: null,
};

interface Order {
  id: string;
  customer: string;
  items: number;
  total: number;
  status: Status;
  notes: string;
  attachment?: { name: string; size: number; type: string };
  history: { at: string; status: Status }[];
}

interface Session {
  email: string;
  verified: boolean;
  otp?: string;
  otpIssuedAt?: number;
}

export interface DemoState {
  orders: Order[];
  sessions: Map<string, Session>;
  /** Most recent OTP per email, exposed only through the test-support endpoint. */
  lastOtp: Map<string, string>;
  seq: number;
  options: DemoOptions;
}

export interface DemoOptions {
  /** Require an emailed one-time code after password login. */
  otp: boolean;
  /** The "Delivered" transition returns 500: a controlled product defect. */
  brokenDeliveredTransition: boolean;
  /** Expose GET /__test/otp for automated OTP retrieval. Never enable outside tests. */
  testSupportApi: boolean;
  /** Shows a notice on /help: a controlled visual change for baseline tests. Can be toggled while running. */
  helpNotice?: boolean;
  /** Stand-in for the email a real app would send: receives each issued code (e.g. prints it for a human). */
  onOtpIssued?: (email: string, code: string) => void;
}

const DEFAULT_OPTIONS: DemoOptions = { otp: true, brokenDeliveredTransition: true, testSupportApi: false };

function seedOrders(): Order[] {
  const base: [string, number, number, Status][] = [
    ["Acme Hardware", 3, 149.97, "Pending"],
    ["Blue Fern Café", 1, 24.5, "Confirmed"],
    ["Northwind Traders", 12, 1180.0, "Packed"],
    ["Lumen Studio", 2, 89.0, "Shipped"],
    ["Orchard Books", 5, 64.25, "Delivered"],
  ];
  return base.map(([customer, items, total, status], i) => ({
    id: `ORD-${1001 + i}`,
    customer,
    items,
    total,
    status,
    notes: "",
    history: [{ at: "2026-11-01T09:00:00Z", status }],
  }));
}

export function createDemoState(options: Partial<DemoOptions> = {}): DemoState {
  return {
    orders: seedOrders(),
    sessions: new Map(),
    lastOtp: new Map(),
    seq: 1006,
    options: { ...DEFAULT_OPTIONS, ...options },
  };
}

const esc = (s: unknown) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

const CSS = `
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,sans-serif;margin:0;background:#f6f7f9;color:#1d2330}
header{background:#1f3a5f;color:#fff;padding:12px 24px;display:flex;align-items:center;gap:24px}
header a{color:#dfe8f5;text-decoration:none}header .brand{font-weight:700;color:#fff}
header form{margin-left:auto}main{max-width:960px;margin:24px auto;padding:0 16px}
.card{background:#fff;border:1px solid #dde2ea;border-radius:8px;padding:20px;margin-bottom:16px}
label{display:block;margin:12px 0 4px;font-weight:600}input,select,textarea{width:100%;padding:8px;border:1px solid #c3cbd8;border-radius:6px;font:inherit}
button{background:#2b6cb0;color:#fff;border:0;border-radius:6px;padding:9px 16px;font:inherit;cursor:pointer;margin-top:12px}
button.secondary{background:#e2e8f0;color:#1d2330}table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:8px;border-bottom:1px solid #e5e9f0}.error{color:#b42318;background:#fef3f2;padding:10px;border-radius:6px}
.ok{color:#05603a;background:#ecfdf3;padding:10px;border-radius:6px}.badge{padding:2px 8px;border-radius:10px;background:#eef2f7}
`;

function page(title: string, body: string, session?: Session): string {
  const nav = session?.verified
    ? `<nav aria-label="Main"><a href="/dashboard">Dashboard</a> · <a href="/orders">Orders</a> · <a href="/reports">Reports</a></nav>
       <form method="post" action="/logout"><button class="secondary" type="submit">Sign out</button></form>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} · Northstar Ops</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><style>${CSS}</style></head>
<body><header><span class="brand">Northstar Ops</span>${nav}</header><main>${body}</main></body></html>`;
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  return Object.fromEntries(
    (req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim().split("="))
      .filter((p) => p.length === 2)
      .map(([k, v]) => [k!, decodeURIComponent(v!)]),
  );
}

async function readBody(req: IncomingMessage, limit = 5 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function parseForm(body: Buffer): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(body.toString("utf8")));
}

/** Minimal multipart parser: enough for one file field plus text fields. */
function parseMultipart(body: Buffer, contentType: string) {
  const boundary = contentType
    .match(/boundary=(?:"([^"]+)"|([^;]+))/)
    ?.slice(1)
    .find(Boolean);
  const fields: Record<string, string> = {};
  const files: { field: string; name: string; type: string; size: number }[] = [];
  if (!boundary) return { fields, files };
  const parts = body.toString("latin1").split(`--${boundary}`);
  for (const part of parts) {
    const idx = part.indexOf("\r\n\r\n");
    if (idx < 0) continue;
    const head = part.slice(0, idx);
    const content = part.slice(idx + 4).replace(/\r\n$/, "");
    const name = head.match(/name="([^"]*)"/)?.[1];
    if (!name) continue;
    const filename = head.match(/filename="([^"]*)"/)?.[1];
    if (filename !== undefined) {
      if (filename === "") continue;
      const type = head.match(/Content-Type:\s*([^\r\n]+)/i)?.[1] ?? "application/octet-stream";
      files.push({ field: name, name: filename, type, size: Buffer.byteLength(content, "latin1") });
    } else fields[name] = Buffer.from(content, "latin1").toString("utf8");
  }
  return { fields, files };
}

function send(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(body);
}
const redirect = (res: ServerResponse, to: string, headers: Record<string, string> = {}) =>
  send(res, 303, "", { location: to, ...headers });
const json = (res: ServerResponse, status: number, value: unknown) =>
  send(res, status, JSON.stringify(value), { "content-type": "application/json" });

function orderRow(o: Order) {
  return `<tr><td><a href="/orders/${esc(o.id)}">${esc(o.id)}</a></td><td>${esc(o.customer)}</td><td>${o.items}</td>
<td>$${o.total.toFixed(2)}</td><td><span class="badge">${esc(o.status)}</span></td></tr>`;
}

export function createDemoHandler(state: DemoState) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://demo.local");
    const path = url.pathname;
    const method = req.method ?? "GET";
    const sid = parseCookies(req).sid;
    const session = sid ? state.sessions.get(sid) : undefined;
    const authed = session?.verified === true;

    try {
      if (path === "/" && method === "GET") return redirect(res, authed ? "/dashboard" : "/login");

      if (path === "/login" && method === "GET") {
        const error = url.searchParams.get("error");
        return send(
          res,
          200,
          page(
            "Sign in",
            `<div class="card" style="max-width:420px;margin:40px auto"><h1>Sign in</h1>
${error ? `<p class="error" role="alert">${error === "missing" ? "Email and password are required." : "Invalid email or password."}</p>` : ""}
<form method="post" action="/login" aria-label="Sign in">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username">
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password">
<button type="submit">Sign in</button></form></div>`,
          ),
        );
      }

      if (path === "/login" && method === "POST") {
        const form = parseForm(await readBody(req));
        const email = (form.email ?? "").trim().toLowerCase();
        if (!email || !form.password) return redirect(res, "/login?error=missing");
        const user = DEMO_USERS[email as DemoUser];
        if (!user || user.password !== form.password) return redirect(res, "/login?error=invalid");
        const newSid = randomBytes(16).toString("hex");
        const s: Session = { email, verified: !state.options.otp };
        if (state.options.otp) {
          s.otp = String(randomInt(100000, 1000000));
          s.otpIssuedAt = Date.now();
          state.lastOtp.set(email, s.otp);
          state.options.onOtpIssued?.(email, s.otp);
        }
        state.sessions.set(newSid, s);
        return redirect(res, state.options.otp ? "/verify" : "/dashboard", {
          "set-cookie": `sid=${newSid}; HttpOnly; Path=/; SameSite=Lax`,
        });
      }

      if (path === "/verify" && method === "GET") {
        if (!session) return redirect(res, "/login");
        const error = url.searchParams.get("error");
        return send(
          res,
          200,
          page(
            "Verify your sign-in",
            `<div class="card" style="max-width:420px;margin:40px auto"><h1>Verify your sign-in</h1>
<p>We sent a 6-digit code to ${esc(session.email.replace(/^(.).*@/, "$1•••@"))}. It expires in 5 minutes.</p>
${error ? `<p class="error" role="alert">That code is not valid.</p>` : ""}
<form method="post" action="/verify" aria-label="Verification code">
<label for="code">Verification code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6">
<button type="submit">Verify</button></form></div>`,
          ),
        );
      }

      if (path === "/verify" && method === "POST") {
        if (!session) return redirect(res, "/login");
        const form = parseForm(await readBody(req));
        const fresh = session.otpIssuedAt !== undefined && Date.now() - session.otpIssuedAt < 5 * 60_000;
        if (!fresh || form.code?.trim() !== session.otp) return redirect(res, "/verify?error=1");
        session.verified = true;
        session.otp = undefined;
        state.lastOtp.delete(session.email);
        return redirect(res, "/dashboard");
      }

      if (path === "/__test/otp" && method === "GET") {
        if (!state.options.testSupportApi) return send(res, 404, page("Not found", "<h1>Not found</h1>"));
        const code = state.lastOtp.get(url.searchParams.get("email") ?? "");
        return code ? json(res, 200, { code }) : json(res, 404, { error: "no code" });
      }

      if (path === "/logout" && method === "POST") {
        if (sid) state.sessions.delete(sid);
        return redirect(res, "/login", { "set-cookie": "sid=; Max-Age=0; Path=/" });
      }

      // Static script for the dashboard: emits a console error and a failed request on purpose.
      if (path === "/assets/dashboard.js" && method === "GET") {
        return send(
          res,
          200,
          `console.error("Analytics widget failed to initialise: missing config");
fetch("/api/widgets/recent-activity").then(r => { document.getElementById("activity").textContent = r.ok ? "Loaded" : "Recent activity is unavailable right now."; });`,
          { "content-type": "text/javascript" },
        );
      }
      if (path === "/api/widgets/recent-activity") return json(res, 503, { error: "upstream timeout" });
      // Order page buttons that open browser-native dialogs: print (the OS print window) and a confirm.
      if (path === "/assets/order.js" && method === "GET") {
        return send(
          res,
          200,
          `document.getElementById("print-receipt")?.addEventListener("click", () => window.print());
document.getElementById("archive-order")?.addEventListener("click", () => {
  document.getElementById("archive-result").textContent = confirm("Archive this order?") ? "Archived." : "Archive cancelled.";
});`,
          { "content-type": "text/javascript" },
        );
      }

      // Public help pages: a same-site popup and an off-site link, for testing popup and navigation guards, and a
      // controlled accessibility defect (an image without alt text).
      // The off-site host uses the reserved .invalid TLD, so it can never resolve to a real site.
      // A search results page in DuckDuckGo's HTML markup, so the agent's web_search can be tested offline. Results
      // point back at this server's own pages.
      if (path === "/search" && method === "GET") {
        const q = (url.searchParams.get("q") ?? "").replace(/[<>&"]/g, "");
        const result = (href: string, title: string, snippet: string) =>
          `<div class="result results_links web-result"><h2 class="result__title"><a class="result__a" href="${href}">${title}</a></h2><a class="result__snippet" href="${href}">${snippet}</a></div>`;
        const origin = `http://${req.headers.host}`;
        return send(
          res,
          200,
          `<!doctype html><html><head><title>${q} - Search</title></head><body>
<div class="result results_links result--ad"><a class="result__a" href="${origin}/ad">Sponsored</a></div>
${result(`${origin}/help`, `Help pages for ${q}`, "Contact support and partner documentation.")}
${result(`${origin}/login`, "Sign in", "Sign in to the demo shop.")}
</body></html>`,
        );
      }
      // Public preferences page: saving shows a short-lived "saved" toast (about 800 ms), then moves to another page,
      // like many real apps. A check made after the move cannot see the toast any more.
      if (path === "/preferences" && method === "GET") {
        return send(
          res,
          200,
          page(
            "Preferences",
            `<div class="card"><h1>Preferences</h1>
<label for="nick">Display name</label><input id="nick" name="nick" value="QA">
<button type="button" id="save">Save preferences</button>
<div id="toast-area"></div></div>
<script>
document.getElementById("save").addEventListener("click", () => {
  const t = document.createElement("div");
  t.className = "toast"; t.setAttribute("role", "status"); t.textContent = "Preferences saved";
  document.getElementById("toast-area").appendChild(t);
  setTimeout(() => { t.remove(); location.href = "/preferences/done"; }, 800);
});
</script>`,
          ),
        );
      }
      if (path === "/preferences/done" && method === "GET")
        return send(
          res,
          200,
          page("Preferences", `<div class="card"><h1>Your preferences</h1><p>Display name: QA</p></div>`),
        );
      // A second public area for tests that span two sites (served on another host name by the same server).
      if (path === "/storefront" && method === "GET")
        return send(
          res,
          200,
          page(
            "Storefront",
            `<div class="card"><h1>Storefront</h1><p>Welcome to the shop.</p><a href="/storefront/catalogue">Catalogue</a></div>`,
          ),
        );
      if (path === "/storefront/catalogue" && method === "GET")
        return send(
          res,
          200,
          page("Catalogue", `<div class="card"><h1>Catalogue</h1><p>3 products</p></div>`),
        );
      if (path === "/help" && method === "GET") {
        return send(
          res,
          200,
          page(
            "Help",
            `<h1>Help</h1>${state.options.helpNotice ? `<p style="background:#fde68a;padding:24px">Scheduled maintenance on Sunday.</p>` : ""}
<p><a href="/help/contact" target="_blank" rel="opener">Contact support (opens a new window)</a></p>
<p><a href="https://partner.example.invalid/docs">Partner documentation</a></p>
<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="40">`,
            session,
          ),
        );
      }
      if (path === "/help/contact" && method === "GET")
        return send(
          res,
          200,
          page("Contact support", `<h1>Contact support</h1><p>Write to the QA team.</p>`, session),
        );

      if (!authed) {
        if (path.startsWith("/api/")) return json(res, 401, { error: "unauthenticated" });
        return redirect(res, "/login");
      }

      if (path === "/dashboard" && method === "GET") {
        const counts = STATUSES.map(
          (s) => `<li>${s}: ${state.orders.filter((o) => o.status === s).length}</li>`,
        ).join("");
        return send(
          res,
          200,
          page(
            "Dashboard",
            `<h1>Welcome, ${esc(DEMO_USERS[session.email as DemoUser]?.name ?? session.email)}</h1>
<div class="card"><h2>Orders by status</h2><ul>${counts}</ul><a href="/orders">View all orders</a></div>
<div class="card"><h2>Recent activity</h2><p id="activity">Loading…</p></div>
<script src="/assets/dashboard.js"></script>`,
            session,
          ),
        );
      }

      if (path === "/orders" && method === "GET") {
        const filter = url.searchParams.get("status") ?? "";
        const rows = state.orders.filter((o) => !filter || o.status === filter);
        const options = ["", ...STATUSES]
          .map(
            (s) => `<option value="${s}"${s === filter ? " selected" : ""}>${s || "All statuses"}</option>`,
          )
          .join("");
        const created = url.searchParams.get("created");
        return send(
          res,
          200,
          page(
            "Orders",
            `<h1>Orders</h1>${created ? `<p class="ok" role="status">Order ${esc(created)} created.</p>` : ""}
<div class="card"><form method="get" action="/orders" aria-label="Filter orders"><label for="status">Status</label>
<select id="status" name="status">${options}</select><button type="submit" class="secondary">Apply filter</button></form>
<p><a href="/orders/new">New order</a> · <a href="/orders/export.csv" download>Export CSV</a></p>
<table aria-label="Orders"><thead><tr><th>Order</th><th>Customer</th><th>Items</th><th>Total</th><th>Status</th></tr></thead>
<tbody>${rows.map(orderRow).join("") || `<tr><td colspan="5">No orders match this filter.</td></tr>`}</tbody></table>
<p>${rows.length} order(s)</p></div>`,
            session,
          ),
        );
      }

      if (path === "/orders/export.csv" && method === "GET") {
        const csv = [
          "id,customer,items,total,status",
          ...state.orders.map((o) => `${o.id},"${o.customer}",${o.items},${o.total.toFixed(2)},${o.status}`),
        ].join("\n");
        return send(res, 200, `${csv}\n`, {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="orders-export.csv"',
        });
      }

      if (path === "/orders/new" && method === "GET") {
        const error = url.searchParams.get("error");
        return send(
          res,
          200,
          page(
            "New order",
            `<h1>New order</h1>${error ? `<p class="error" role="alert">${esc(error)}</p>` : ""}
<div class="card"><form method="post" action="/orders" enctype="multipart/form-data" aria-label="New order">
<label for="customer">Customer name</label><input id="customer" name="customer" required>
<label for="items">Item count</label><input id="items" name="items" type="number" min="1" required>
<label for="total">Order total (USD)</label><input id="total" name="total" type="number" min="0.01" step="0.01" required>
<label for="notes">Notes</label><textarea id="notes" name="notes"></textarea>
<label for="attachment">Purchase order (PDF, PNG or CSV, max 2 MB)</label><input id="attachment" name="attachment" type="file" accept=".pdf,.png,.csv">
<button type="submit">Create order</button></form></div>`,
            session,
          ),
        );
      }

      if (path === "/orders" && method === "POST") {
        const body = await readBody(req);
        const { fields, files } = parseMultipart(body, req.headers["content-type"] ?? "");
        const customer = (fields.customer ?? "").trim();
        const items = Number(fields.items);
        const total = Number(fields.total);
        const bad = (m: string) => redirect(res, `/orders/new?error=${encodeURIComponent(m)}`);
        if (!customer) return bad("Customer name is required.");
        if (!Number.isInteger(items) || items < 1)
          return bad("Item count must be a whole number of at least 1.");
        if (!(total > 0)) return bad("Order total must be greater than zero.");
        const file = files.find((f) => f.field === "attachment");
        if (file) {
          if (!/\.(pdf|png|csv)$/i.test(file.name)) return bad("Attachment must be a PDF, PNG or CSV file.");
          if (file.size > 2 * 1024 * 1024) return bad("Attachment must be 2 MB or smaller.");
        }
        const id = `ORD-${state.seq++}`;
        state.orders.push({
          id,
          customer,
          items,
          total: Math.round(total * 100) / 100,
          status: "Pending",
          notes: fields.notes ?? "",
          attachment: file ? { name: file.name, size: file.size, type: file.type } : undefined,
          history: [{ at: new Date().toISOString(), status: "Pending" }],
        });
        return redirect(res, `/orders?created=${id}`);
      }

      const detail = path.match(/^\/orders\/(ORD-\d+)$/);
      if (detail && method === "GET") {
        const o = state.orders.find((x) => x.id === detail[1]);
        if (!o)
          return send(
            res,
            404,
            page("Not found", `<h1>Order not found</h1><a href="/orders">Back to orders</a>`, session),
          );
        const next = NEXT[o.status];
        const error = url.searchParams.get("error");
        const updated = url.searchParams.get("updated");
        return send(
          res,
          200,
          page(
            `Order ${o.id}`,
            `<p><a href="/orders">← Back to orders</a></p><h1>Order ${esc(o.id)}</h1>
${updated ? `<p class="ok" role="status">Status changed to ${esc(updated)}.</p>` : ""}
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ""}
<div class="card"><dl>
<dt>Customer</dt><dd>${esc(o.customer)}</dd><dt>Items</dt><dd>${o.items}</dd>
<dt>Total</dt><dd>$${o.total.toFixed(2)}</dd><dt>Status</dt><dd id="order-status">Status: ${esc(o.status)}</dd>
${o.attachment ? `<dt>Attachment</dt><dd>${esc(o.attachment.name)} (${o.attachment.size} bytes)</dd>` : ""}
</dl>
${next ? `<form method="post" action="/orders/${esc(o.id)}/status"><input type="hidden" name="to" value="${next}"><button type="submit">Mark as ${next}</button></form>` : "<p>This order is complete.</p>"}
<p><a href="/orders/${esc(o.id)}/invoice.txt" download>Download invoice</a></p>
<p><button type="button" id="print-receipt">Print receipt</button> <button type="button" id="archive-order">Archive order</button> <span id="archive-result" role="status"></span></p></div>
<div class="card"><h2>History</h2><ol>${o.history.map((h) => `<li>${esc(h.status)} — ${esc(h.at)}</li>`).join("")}</ol></div>
<script src="/assets/order.js"></script>`,
            session,
          ),
        );
      }

      const transition = path.match(/^\/orders\/(ORD-\d+)\/status$/);
      if (transition && method === "POST") {
        const o = state.orders.find((x) => x.id === transition[1]);
        if (!o) return send(res, 404, page("Not found", "<h1>Order not found</h1>", session));
        const to = parseForm(await readBody(req)).to as Status;
        if (NEXT[o.status] !== to)
          return redirect(
            res,
            `/orders/${o.id}?error=${encodeURIComponent(`Cannot change ${o.status} to ${to}.`)}`,
          );
        if (to === "Delivered" && state.options.brokenDeliveredTransition)
          return send(
            res,
            500,
            page(
              "Server error",
              "<h1>Something went wrong</h1><p>Error 500: status update failed.</p>",
              session,
            ),
          );
        o.status = to;
        o.history.push({ at: new Date().toISOString(), status: to });
        return redirect(res, `/orders/${o.id}?updated=${to}`);
      }

      const invoice = path.match(/^\/orders\/(ORD-\d+)\/invoice\.txt$/);
      if (invoice && method === "GET") {
        const o = state.orders.find((x) => x.id === invoice[1]);
        if (!o) return send(res, 404, "not found", { "content-type": "text/plain" });
        return send(
          res,
          200,
          `INVOICE ${o.id}\nCustomer: ${o.customer}\nItems: ${o.items}\nTotal: ${o.total.toFixed(2)} USD\nStatus: ${o.status}\n`,
          {
            "content-type": "text/plain; charset=utf-8",
            "content-disposition": `attachment; filename="invoice-${o.id}.txt"`,
          },
        );
      }

      if (path === "/reports" && method === "GET") {
        return send(
          res,
          200,
          page(
            "Reports",
            `<h1>Reports</h1><div class="card"><p>Monthly revenue: $${state.orders.reduce((n, o) => n + o.total, 0).toFixed(2)}</p></div>`,
            session,
          ),
        );
      }

      return send(res, 404, page("Not found", "<h1>Page not found</h1>", session));
    } catch (error) {
      return send(
        res,
        500,
        page("Server error", `<h1>Server error</h1><p>${esc((error as Error).message)}</p>`),
      );
    }
  };
}

export interface RunningDemo {
  url: string;
  port: number;
  state: DemoState;
  server: Server;
  close(): Promise<void>;
}

export async function startDemoTarget(
  options: Partial<DemoOptions> & { port?: number; host?: string } = {},
): Promise<RunningDemo> {
  const state = createDemoState(options);
  const server = createServer(createDemoHandler(state));
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, host, resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://${host}:${port}`,
    port,
    state,
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
