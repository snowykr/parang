import { timingSafeEqual } from "node:crypto";
import { MAX_DASHBOARD_CONCURRENCY } from "../storage/repository-work.js";

/** The bounded status projection returned by the daemon's dashboard controls. */
export interface DashboardJob {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly state: string;
  readonly priority: number;
  readonly requestedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly error?: string;
  readonly cancellable: boolean;
}

export interface DashboardConcurrency {
  readonly target: number;
  readonly active: number;
}

export interface DashboardStatus {
  readonly jobs: readonly DashboardJob[];
  readonly waitingForCi: readonly { readonly repositoryId: string; readonly pullRequestNumber: number; readonly headSha: string; readonly status: "PENDING" | "FAILED" }[];
  readonly queueDepth: number;
  readonly concurrency: DashboardConcurrency;
}

/**
 * The HTTP surface deliberately knows nothing about SQLite, workers, or model
 * sessions.  Mutations are committed by this injected control plane before a
 * response is returned.
 */
export interface DashboardControl {
  readonly status: () => DashboardStatus;
  readonly setPriority: (jobId: string, priority: number) => "updated" | "not_found" | "conflict";
  readonly cancel: (jobId: string) => Promise<"cancelled" | "not_found" | "terminal">;
  readonly concurrency: () => DashboardConcurrency;
  readonly setConcurrency: (value: number) => DashboardConcurrency;
}

export interface DashboardAuth {
  readonly username: string;
  readonly password: string;
}

export interface DashboardHandlerOptions {
  readonly controls: DashboardControl;
  /** Credentials may be supplied as a pair for direct embedding or grouped for daemon wiring. Omit only behind a trusted network boundary. */
  readonly auth?: DashboardAuth;
  readonly username?: string;
  readonly password?: string;
  /** Maximum JSON mutation body size. Defaults to 16 KiB. */
  readonly maxBodyBytes?: number;
}

export type DashboardHandler = (request: Request) => Promise<Response>;

const DEFAULT_MAX_BODY_BYTES = 16 * 1024;
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

function withSecurityHeaders(response: Response, extra?: HeadersInit): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  if (extra !== undefined) {
    const additions = new Headers(extra);
    for (const [name, value] of additions) headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(value: unknown, status = 200): Response {
  return withSecurityHeaders(Response.json(value, { status }));
}

function text(value: string, status: number, headers?: HeadersInit): Response {
  return withSecurityHeaders(new Response(value, { status, headers: { "content-type": "text/plain; charset=utf-8", ...Object.fromEntries(new Headers(headers)) } }));
}

function unauthorized(): Response {
  return text("Authentication required", 401, { "www-authenticate": 'Basic realm="Parang Dashboard", charset="UTF-8"' });
}

function methodNotAllowed(allow: string): Response {
  return text("Method not allowed", 405, { allow });
}

function apiMethodNotAllowed(allow: string): Response {
  return withSecurityHeaders(new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "content-type": "application/json; charset=utf-8", allow } }));
}

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  const length = Math.max(leftBytes.byteLength, rightBytes.byteLength);
  const paddedLeft = Buffer.alloc(length);
  const paddedRight = Buffer.alloc(length);
  leftBytes.copy(paddedLeft);
  rightBytes.copy(paddedRight);
  return leftBytes.byteLength === rightBytes.byteLength && timingSafeEqual(paddedLeft, paddedRight);
}

function authenticated(request: Request, auth: DashboardAuth): boolean {
  const value = request.headers.get("authorization");
  if (value === null || !/^Basic\s+/i.test(value)) return false;
  const encoded = value.replace(/^Basic\s+/i, "").trim();
  if (encoded.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return false;
  }
  const separator = decoded.indexOf(":");
  if (separator < 0) return false;
  return constantTimeEqual(decoded.slice(0, separator), auth.username) && constantTimeEqual(decoded.slice(separator + 1), auth.password);
}

async function readJson(request: Request, maximum: number): Promise<Record<string, unknown> | undefined> {
  const contentType = request.headers.get("content-type");
  if (contentType === null || contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return undefined;
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^(?:0|[1-9][0-9]*)$/.test(declared) || Number(declared) > maximum)) return undefined;
  const body = await request.text();
  if (Buffer.byteLength(body, "utf8") > maximum) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key)) && keys.every((key) => Object.hasOwn(value, key));
}

function validJobId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function renderDashboard(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Parang review dashboard</title>
<style>
:root{color-scheme:dark;--bg:#10151c;--panel:#18212b;--line:#304050;--ink:#edf2f7;--muted:#9fb0c0;--accent:#61dafb;--danger:#ff8d8d}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,sans-serif}main{max-width:1200px;margin:auto;padding:24px}header{display:flex;justify-content:space-between;gap:16px;align-items:baseline;flex-wrap:wrap}h1{font-size:1.5rem;margin:0}h2{font-size:1rem;margin:0 0 10px}.muted{color:var(--muted)}.toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px;margin:18px 0}.board{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}.column{min-width:0}.card{border:1px solid var(--line);border-radius:8px;padding:10px;margin:8px 0;background:#121a22}.card strong{display:block;overflow-wrap:anywhere}.meta{color:var(--muted);font-size:.85rem;overflow-wrap:anywhere}.actions{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}button,input{font:inherit;border:1px solid var(--line);border-radius:6px;padding:6px 8px;background:#0d131a;color:var(--ink)}button{cursor:pointer}button:hover{border-color:var(--accent)}button.danger{color:var(--danger)}#message{min-height:1.4em;color:var(--muted)}@media(max-width:480px){main{padding:14px}.board{display:block}.panel{margin:12px 0}}
</style></head><body><main><header><h1>Parang review dashboard</h1><div class="toolbar"><label for="concurrency">Concurrency</label><input id="concurrency" type="number" min="1" step="1" inputmode="numeric"><button id="save-concurrency">Apply</button></div></header>
<p id="message" role="status" aria-live="polite">Loading…</p><section class="panel"><div id="summary" class="muted"></div></section><section id="board" class="board" aria-live="polite"></section></main>
<script>
const $=id=>document.getElementById(id), message=$('message');
const esc=v=>String(v??'');
function say(v){message.textContent=v}
async function call(path,options){const r=await fetch(path,{credentials:'same-origin',...options});let b=null;try{b=await r.json()}catch{}if(!r.ok)throw new Error(b&&b.error||'Request failed ('+r.status+')');return b}
function card(job){const el=document.createElement('article');el.className='card';const title=document.createElement('strong');title.textContent=esc(job.repositoryId)+' #'+esc(job.pullRequestNumber);el.append(title);const meta=document.createElement('div');meta.className='meta';meta.textContent=esc(job.state)+' · priority '+esc(job.priority)+' · '+esc(job.id);el.append(meta);if(job.cancellable){const actions=document.createElement('div');actions.className='actions';const priority=document.createElement('input');priority.type='number';priority.min='-100';priority.max='100';priority.value=job.priority;priority.setAttribute('aria-label','Priority');const save=document.createElement('button');save.textContent='Set priority';save.onclick=async()=>{try{await call('/dashboard/api/priority',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jobId:job.id,priority:Number(priority.value)})});say('Priority updated');await refresh()}catch(e){say(e.message)}};actions.append(priority,save);const cancel=document.createElement('button');cancel.className='danger';cancel.textContent='Cancel';cancel.onclick=async()=>{if(!confirm('Cancel this review?'))return;try{await call('/dashboard/api/cancel',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jobId:job.id})});say('Review cancelled');await refresh()}catch(e){say(e.message)}};actions.append(cancel);el.append(actions)}return el}
function jobsFrom(status){const jobs=Array.isArray(status.jobs)?status.jobs:[];const waiting=Array.isArray(status.waitingForCi)?status.waitingForCi.map(item=>({id:'waiting:'+item.repositoryId+':'+item.pullRequestNumber+':'+item.headSha,repositoryId:item.repositoryId,pullRequestNumber:item.pullRequestNumber,state:'WAITING FOR CI ('+item.status+')',priority:0,cancellable:false})):[];return [...jobs,...waiting]}
function draw(status){const jobs=jobsFrom(status), groups=new Map();for(const job of jobs){const key=job.state||'UNKNOWN';if(!groups.has(key))groups.set(key,[]);groups.get(key).push(job)}const board=$('board');board.replaceChildren();for(const [state,items] of groups){const column=document.createElement('section');column.className='column';const heading=document.createElement('h2');heading.textContent=state+' ('+items.length+')';column.append(heading,...items.map(card));board.append(column)}const c=status.concurrency||{};if(Number.isSafeInteger(c.target))$('concurrency').value=c.target;$('summary').textContent='Queue '+esc(status.queueDepth??jobs.filter(j=>j.state==='QUEUED').length)+' · active '+esc(c.active??jobs.filter(j=>j.state==='RUNNING').length)+' · updated '+new Date().toLocaleTimeString()}
async function refresh(){try{draw(await call('/dashboard/api/status',{method:'GET'}));say('Updated')}catch(e){say(e.message)}}
$('save-concurrency').onclick=async()=>{const value=Number($('concurrency').value);try{const result=await call('/dashboard/api/concurrency',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({value})});say(result.active>result.target?'Saved. Active reviews will drain; no new review starts until the target is met.':'Concurrency updated');await refresh()}catch(e){say(e.message)}};
refresh();setInterval(refresh,5000);
</script></body></html>`;
}

export function createDashboardHandler(options: DashboardHandlerOptions): DashboardHandler {
  const suppliedAuth = options.auth ?? (options.username === undefined && options.password === undefined ? undefined : { username: options.username ?? "", password: options.password ?? "" });
  if (suppliedAuth !== undefined && (suppliedAuth.username.length === 0 || suppliedAuth.password.length === 0)) throw new TypeError("Dashboard credentials must not be empty");
  const maximum = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new TypeError("Dashboard body limit must be a positive safe integer");
  return async (request: Request): Promise<Response> => {
    if (suppliedAuth !== undefined && !authenticated(request, suppliedAuth)) return unauthorized();
    const path = new URL(request.url).pathname;
    if (path === "/dashboard" || path === "/dashboard/") {
      return request.method === "GET" ? withSecurityHeaders(new Response(renderDashboard(), { headers: { "content-type": "text/html; charset=utf-8" } })) : methodNotAllowed("GET");
    }
    if (!path.startsWith("/dashboard/api/")) return text("Not found", 404);
    if (path === "/dashboard/api/status") {
      return request.method === "GET" ? json(options.controls.status()) : apiMethodNotAllowed("GET");
    }
    if (path === "/dashboard/api/concurrency" && request.method === "GET") {
      return json(options.controls.concurrency());
    }
    if (request.method !== "POST") return apiMethodNotAllowed("POST");
    if (!sameOrigin(request)) return json({ error: "Origin is not allowed" }, 403);
    const body = await readJson(request, maximum);
    if (body === undefined) return json({ error: "Expected a JSON object" }, 400);
    if (path === "/dashboard/api/priority") {
      if (!exactKeys(body, ["jobId", "priority"]) || !validJobId(body.jobId) || typeof body.priority !== "number" || !Number.isSafeInteger(body.priority) || body.priority < -100 || body.priority > 100) return json({ error: "jobId and integer priority (-100..100) are required" }, 400);
      const result = options.controls.setPriority(body.jobId, body.priority);
      return result === "updated" ? json({ status: result, jobId: body.jobId, priority: body.priority }) : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/cancel") {
      if (!exactKeys(body, ["jobId"]) || !validJobId(body.jobId)) return json({ error: "jobId is required" }, 400);
      const result = await options.controls.cancel(body.jobId);
      return result === "cancelled" ? json({ status: result, jobId: body.jobId }) : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/concurrency") {
      if (!exactKeys(body, ["value"]) || typeof body.value !== "number" || !Number.isSafeInteger(body.value) || body.value < 1 || body.value > MAX_DASHBOARD_CONCURRENCY) return json({ error: `value must be an integer between 1 and ${MAX_DASHBOARD_CONCURRENCY}` }, 400);
      return json(options.controls.setConcurrency(body.value));
    }
    return json({ error: "not_found" }, 404);
  };
}

export function dashboardSecurityHeaders(response: Response): Response {
  return withSecurityHeaders(response);
}
