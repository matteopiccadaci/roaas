// One Durable Object per robot: quotes, the job queue, the robot's live status, and the lab agent's WebSocket.
// The lab agent connects OUT to this object (no inbound port in the lab). While it is connected and reports a ready
// robot with the operator on duty, quotes are accepted, and each one is validated by the lab's own Python code.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './index';
import { checkScope, priceFor, sha256Hex, type Pricing } from './order';
import * as P from './proposals';
import * as I from './inbox';
import pricingFile from '../../crow/pricing.json';

const ACTIVE = ['started', 'claimed', 'awaiting_approval', 'running', 'failed'];
// Sent again to an agent that (re)connects: only jobs that never reached the robot. A 'running' job the agent is not
// handling any more was cut by a crash or restart: it becomes 'failed' and runs again only on `roaas ops retry`.
const RESEND = ['started', 'claimed', 'awaiting_approval'];
const INTERRUPTED = 'interrupted: the lab agent stopped during the run. Nothing is re-run by itself; `roaas ops retry` asks the operator again';
const LAB_STATES = new Set(['claimed', 'awaiting_approval', 'running', 'failed', 'declined']);
const STATUS_MAX_AGE_MS = 30_000;
const VALIDATE_TIMEOUT_MS = 8_000;
const VALIDATE_PER_MINUTE = 30;
// Crow's seller Worker since T-672 (Crow 382e49dd, 2026-12-03) asks again after a 503 or 429 to a quote: after its
// Retry-After, 10 to 900 s apart, at most 5 times while the request lasts. 900 s spreads the 5 over about an hour, enough
// for the lab PC to restart. An older Worker drops the request on any error, as before (D33).
const LAB_RETRY_AFTER_SEC = 900;
const LAB_DOWN = new Set(['lab agent not connected', 'lab did not answer in time']);
// Since T-666 (Crow 7cba170e), a 4xx answer to a quote with a short `reason` (at most 200 characters are kept) reaches the
// buyer: Crow's Worker refuses with it (sellerReason) and, for a proposal from the request inbox, sends the buyer a
// sealed decline with these words. Only words about the order go there, never the lab's state.
const REASON_CHARS = 200;
// D37: Crow's seller Worker forgets its inbox journal at each restart (Q15, problem 2) and prices every request still in the
// inbox again, about every 50 s, answered ones included. The same ask (buyer, scope, options) gets the same quote while it
// has REUSE_MIN_LEFT_MS of its validity left: no new row, so it does not count against QUOTES_PER_HOUR, and the lab is not
// asked again. A quote priced from a proposal (D30) is never reused: a deal uses it up.
const REUSE_MIN_LEFT_MS = 60_000;
const reasonFor = (lead: string, details: unknown[]): string =>
  `${lead}: ${details.map(String).join('; ')}`.replace(/\s+/g, ' ').slice(0, REASON_CHARS);
const MAX_EPISODE_BYTES = 1_000_000;
const CHUNK = 1_000_000;                  // SQLite rows hold at most 2 MB
const DAY_MS = 86_400_000;
// Approval by email (D35): after each quote, the seller Worker's /requests is read every INBOX_POLL_MS for
// INBOX_WATCH_MS (the seller Worker holds a request for approval right after our quote prices it).
const INBOX_FIRST_MS = 4_000;
const INBOX_POLL_MS = 10_000;
const INBOX_WATCH_MS = 120_000;
const INBOX_EMAILS_PER_HOUR = 20;
// After a delivery, Crow's deal is followed until it closes (the adjudicators release the payment, or refund it):
// every SETTLE_FAST_MS for SETTLE_FAST_FOR_MS, then every SETTLE_SLOW_MS until the deal's last deadline.
const SETTLE_FIRST_MS = 15_000;
const SETTLE_FAST_MS = 20_000;
const SETTLE_FAST_FOR_MS = 1_800_000;
const SETTLE_SLOW_MS = 600_000;
const CROW_FINAL = new Set(['Released', 'Refunded', 'Settled', 'Defaulted', 'Expired']);

type Json = Record<string, any>;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export class Lab extends DurableObject<Env> {
  private sql: SqlStorage;
  private pending = new Map<string, (v: Json) => void>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS quotes (id TEXT PRIMARY KEY, buyer TEXT, scope TEXT, price TEXT,
      deliver_within_sec INTEGER, created_ms INTEGER, expires_ms INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, commitment_id TEXT UNIQUE, quote_id TEXT,
      buyer TEXT, scope TEXT, state TEXT, detail TEXT, created_ms INTEGER, updated_ms INTEGER, deliver_by_ms INTEGER,
      telemetry_sha256 TEXT, telemetry_bytes INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (job_id TEXT, ts INTEGER, state TEXT, detail TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`);
    // Price proposals (D30): the email link's token is kept only as its SHA-256, and cleared once used.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, order_sha256 TEXT, scope TEXT,
      list_price TEXT, offer_price TEXT, deliver_within_sec INTEGER, estimate TEXT, state TEXT, token_hash TEXT,
      created_ms INTEGER, decided_ms INTEGER, expires_ms INTEGER)`);
    if (this.kvGet('schema') === null) {                    // quotes priced from a proposal name it
      try { this.sql.exec('ALTER TABLE quotes ADD COLUMN proposal_id TEXT'); } catch { /* already there */ }
      this.kvSet('schema', '2');
    }
    // Approval by email (D35): Crow's inbox requests the operator was emailed about. Link tokens kept only hashed.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, buyer TEXT, scope TEXT, proposed TEXT,
      catalogue TEXT, state TEXT, detail TEXT, via TEXT, token_hash TEXT, commitment_id TEXT, price TEXT,
      received_ms INTEGER, expires_ms INTEGER, decided_ms INTEGER)`);
    if (this.kvGet('schema') === '2') {                     // jobs approved by the operator (D35)
      for (const c of ['approved_by TEXT', 'approved_ms INTEGER', 'approve_token_hash TEXT']) {
        try { this.sql.exec(`ALTER TABLE jobs ADD COLUMN ${c}`); } catch { /* already there */ }
      }
      this.kvSet('schema', '3');
    }
    if (this.kvGet('schema') === '3') {                     // the deal's price and its close on Crow
      for (const c of ['deal_price TEXT', 'escrow_state TEXT', 'settle_next_ms INTEGER', 'settled_ms INTEGER']) {
        try { this.sql.exec(`ALTER TABLE jobs ADD COLUMN ${c}`); } catch { /* already there */ }
      }
      this.kvSet('schema', '4');
    }
    if (this.kvGet('schema') === '4') {                     // the same ask answered with the same quote (D37)
      for (const c of ['ask_sha256 TEXT', 'answer TEXT']) {
        try { this.sql.exec(`ALTER TABLE quotes ADD COLUMN ${c}`); } catch { /* already there */ }
      }
      this.sql.exec('CREATE INDEX IF NOT EXISTS quotes_ask ON quotes (ask_sha256)');
      this.kvSet('schema', '5');
    }
    // Files live here, not in R2: the Workers Free plan includes SQLite storage in Durable Objects.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS files (name TEXT, idx INTEGER, data BLOB, created_ms INTEGER,
      PRIMARY KEY (name, idx))`);
  }

  // ------------------------------------------------------------------ helpers
  private kvGet(k: string): string | null {
    const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray();
    return r.length ? (r[0]!.v as string) : null;
  }
  private kvSet(k: string, v: string) { this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, v); }
  private putFile(name: string, data: ArrayBuffer) {
    this.sql.exec('DELETE FROM files WHERE name = ?', name);
    const now = Date.now();
    for (let i = 0, off = 0; off < data.byteLength || (i === 0 && data.byteLength === 0); i++, off += CHUNK) {
      this.sql.exec('INSERT INTO files (name, idx, data, created_ms) VALUES (?, ?, ?, ?)', name, i, data.slice(off, off + CHUNK), now);
    }
    this.ctx.waitUntil(this.scheduleCleanup());
  }
  private getFile(name: string): Uint8Array | null {
    const rows = this.sql.exec('SELECT data FROM files WHERE name = ? ORDER BY idx', name).toArray();
    if (!rows.length) return null;
    const parts = rows.map((r) => new Uint8Array(r.data as ArrayBuffer));
    const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0));
    let off = 0;
    for (const a of parts) { out.set(a, off); off += a.length; }
    return out;
  }
  /** One alarm serves two timers: the daily file cleanup and the inbox watch (D35). It fires at the earlier one. */
  private async armAlarm(at: number) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || at < cur) await this.ctx.storage.setAlarm(at);
  }
  private async scheduleCleanup() {
    if (!(Number(this.kvGet('cleanup_ms') ?? 0) > Date.now())) this.kvSet('cleanup_ms', String(Date.now() + DAY_MS));
    await this.armAlarm(Number(this.kvGet('cleanup_ms')));
  }
  async alarm() {
    const now = Date.now();
    const watch = Number(this.kvGet('inbox_watch_until') ?? 0);
    if (watch) await this.readInbox().catch((e) => console.log(`inbox: ${e}`));
    await this.checkSettlements().catch((e) => console.log(`settlement: ${e}`));
    if (watch && watch <= now) this.sql.exec("DELETE FROM kv WHERE k = 'inbox_watch_until'");
    // Daily: delete files older than the retention the deliveries promise (available_until).
    const cleanup = Number(this.kvGet('cleanup_ms') ?? 0);
    if (!(cleanup > now)) {
      const days = Number(this.env.RETENTION_DAYS || 30);
      this.sql.exec('DELETE FROM files WHERE created_ms < ?', now - (days + 1) * DAY_MS);
      if (this.sql.exec('SELECT COUNT(*) AS n FROM files').one().n as number) this.kvSet('cleanup_ms', String(now + DAY_MS));
      else this.sql.exec("DELETE FROM kv WHERE k = 'cleanup_ms'");
    }
    const settle = Number(this.sql.exec('SELECT MIN(settle_next_ms) AS t FROM jobs WHERE settled_ms IS NULL AND settle_next_ms IS NOT NULL').one().t ?? 0);
    const next = [watch > now ? now + INBOX_POLL_MS : 0, Number(this.kvGet('cleanup_ms') ?? 0), settle ? Math.max(settle, now + 1000) : 0]
      .filter((t) => t > 0);
    if (next.length) await this.ctx.storage.setAlarm(Math.min(...next));
  }
  private agent(): WebSocket | undefined { return this.ctx.getWebSockets('agent')[0]; }
  private pricing(): Pricing { return this.env.PRICING_JSON ? JSON.parse(this.env.PRICING_JSON) : (pricingFile as Pricing); }
  private job(id: string): Json | undefined { return this.sql.exec('SELECT * FROM jobs WHERE id = ?', id).toArray()[0] as Json | undefined; }
  private setState(id: string, state: string, detail = '') {
    const now = Date.now();
    this.sql.exec('UPDATE jobs SET state = ?, detail = ?, updated_ms = ? WHERE id = ?', state, detail, now, id);
    this.sql.exec('INSERT INTO events (job_id, ts, state, detail) VALUES (?, ?, ?, ?)', id, now, state, detail);
  }
  private queueLength(): number {
    return this.sql.exec(`SELECT COUNT(*) AS n FROM jobs WHERE state IN (${ACTIVE.map(() => '?').join(',')}) AND deliver_by_ms > ?`,
      ...ACTIVE, Date.now()).one().n as number;
  }

  status(): Json {
    const raw = this.kvGet('status');
    const st: Json = raw ? JSON.parse(raw) : {};
    const age = Date.now() - Number(this.kvGet('status_ms') ?? 0);
    const connected = this.agent() !== undefined;
    const online = connected && age < STATUS_MAX_AGE_MS;
    // Operator state lives here (roaas ops open|close|pause|resume); the agent's hello sets on_duty initially.
    const onDuty = this.kvGet('on_duty') === '1';
    const paused = this.kvGet('paused') === '1';
    const accepting = online && st.ready === true && onDuty && !paused;
    const reason = !online ? 'lab agent not connected' : paused ? 'paused by the operator'
      : !onDuty ? 'operator off duty' : (st.reason ?? '');
    return { robot: this.env.ROBOT_ID, online, accepting, ready: !!st.ready, on_duty: onDuty, paused, busy: !!st.busy,
             reason, queue: this.queueLength(), last_seen_s: raw ? Math.round(age / 1000) : null,
             approval: st.approval ?? null, policy_version: st.policy_version ?? null };
  }

  private askLab(msg: Json): Promise<Json> {
    const ws = this.agent();
    if (!ws) return Promise.resolve({ ok: false, errors: ['lab agent not connected'] });
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ ok: false, errors: ['lab did not answer in time'] }); }, VALIDATE_TIMEOUT_MS);
      this.pending.set(id, (v) => { clearTimeout(timer); resolve(v); });
      ws.send(JSON.stringify({ ...msg, id }));
    });
  }

  /** Emails the operator through Resend. Resolves to Resend's answer, so a caller can await it and see why it failed. */
  private notify(subject: string, text: string): Promise<{ sent: boolean; status?: number; answer?: string }> {
    const { RESEND_API_KEY: key, NOTIFY_TO: to, NOTIFY_FROM: from } = this.env;
    if (!key || !to) {
      console.log(`notify (no email configured: ${!key ? 'RESEND_API_KEY' : 'NOTIFY_TO'} missing): ${subject}`);
      if (this.env.LOG_NOTIFY_BODY === '1') console.log(`notify body: ${text}`);   // local tests only: holds links
      return Promise.resolve({ sent: false, answer: `${!key ? 'RESEND_API_KEY' : 'NOTIFY_TO'} is not set` });
    }
    const sent = fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject: `[ROaaS] ${subject}`, text }),
    }).then(async (r) => {
      const answer = (await r.text().catch(() => '')).slice(0, 300);
      if (!r.ok) console.log(`notify failed: ${r.status} ${answer}`);
      return { sent: r.ok, status: r.status, answer };
    }, (e) => { console.log(`notify failed: ${e}`); return { sent: false, answer: String(e) }; });
    this.ctx.waitUntil(sent);
    return sent;
  }

  /** `roaas ops test-email`: one email now, and Resend's answer, so a wrong key or address shows at once. */
  private async testEmail(): Promise<Response> {
    const r = await this.notify('test email', 'This is a test from roaas ops test-email. Proposal and job emails come the same way.');
    const to = this.env.NOTIFY_TO ?? '';
    return json({ ...r, to: to.replace(/^(.).*(@.*)$/, '$1…$2'), from: this.env.NOTIFY_FROM }, r.sent ? 200 : 502);
  }

  /** Every operator must show the hold funded. From the first: the real delivery deadline, the buyer, and the terms,
   *  which must name the quoted order (its SHA-256 is in the deliverable's description). */
  private async commitment(cid: string): Promise<{ ok: boolean; why?: string; deliverByMs?: number; buyer?: string; description?: string; price?: string }> {
    if (this.env.SKIP_HELD_CHECK === '1') return { ok: true };
    const ops = this.env.OPERATORS.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    let deliverByMs: number | undefined;
    for (const op of ops) {
      try {
        const r = await fetch(`${op}/v1/commitments/${cid}`);
        const d: Json = r.ok ? await r.json() : {};
        if (d.escrowState !== 'Held') return { ok: false, why: `${op} reports ${d.escrowState ?? r.status}` };
        deliverByMs ??= Date.parse(d.deadlines?.deliverBy ?? '') || undefined;
      } catch {
        return { ok: false, why: `${op} unreachable` };
      }
    }
    try {
      const r = await fetch(`${ops[0]}/v1/commitments/${cid}/terms`);
      const body: Json = r.ok ? await r.json() : {};
      const t: Json = body.terms ?? body;                    // commitment.schema.json: the signed terms
      const buyer = typeof t.buyer === 'string' ? t.buyer : t.buyer?.address;
      const description = t.deliverable?.description;
      if (typeof description !== 'string') return { ok: false, why: 'terms without a deliverable description' };
      // The deal's own price: an offer approved on the seller Worker's /inbox page (D33) may be below our quote.
      const price = typeof t.price?.amount === 'string' && /^[0-9]{1,40}$/.test(t.price.amount) ? t.price.amount : undefined;
      return { ok: true, deliverByMs, buyer, description, price };
    } catch {
      return { ok: false, why: 'terms unreadable' };
    }
  }

  private jobMessage(j: Json, origin: string): Json {
    return { type: 'job', job: { id: j.id, commitment_id: j.commitment_id, buyer: j.buyer, scope: JSON.parse(j.scope),
             state: j.state, deliver_by_ms: j.deliver_by_ms, telemetry_url: `${this.env.PUBLIC_BASE || origin}/t/${j.id}.enc`,
             // D35: the operator's approval (email link, the seller's /inbox page or roaas ops); only an agent in
             // `--approval email` mode reads it.
             approved: j.approved_by ? { by: 'operator', via: j.approved_by, at: Number(j.approved_ms) } : null } };
  }

  /** Jobs reach the lab only while the operator is on duty and has not paused it (D27): in automatic mode the
   *  pause is what keeps the arm still while someone is in the cell. Waiting jobs are sent on open and resume. */
  private releasing(): boolean { return this.kvGet('on_duty') === '1' && this.kvGet('paused') !== '1'; }

  private pushPending(origin: string) {
    const ws = this.agent();
    if (!ws || !this.releasing()) return;
    const rows = this.sql.exec(`SELECT * FROM jobs WHERE state IN (${RESEND.map(() => '?').join(',')}) AND deliver_by_ms > ?
      ORDER BY created_ms`, ...RESEND, Date.now()).toArray();
    for (const j of rows) ws.send(JSON.stringify(this.jobMessage(j as Json, origin)));
  }

  // ------------------------------------------------------------------ HTTP, routed by the Worker
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === '/status') return json(this.status());
      if (p === '/validate') return this.validate(req);
      if (p === '/crow/quote') return this.quote(req, url.origin);
      if (p === '/crow/jobs') return this.start(req, url.origin);
      let m = p.match(/^\/crow\/jobs\/([A-Za-z0-9-]{1,80})\/result$/);
      if (m) return this.result(m[1]!);
      if (p === '/lab/ws') return this.acceptAgent(req, url.origin);
      let f = p.match(/^\/file\/t\/(job-[0-9a-f]{24})\.enc$/);
      if (f) {
        const data = this.getFile(`t/${f[1]}.enc`);
        return data ? new Response(data, { headers: { 'content-type': 'application/octet-stream' } }) : json({ error: 'not found' }, 404);
      }
      m = p.match(/^\/lab\/jobs\/([A-Za-z0-9-]{1,80})\/(telemetry|episode)$/);
      if (m && req.method === 'PUT') return m[2] === 'telemetry' ? this.putTelemetry(m[1]!, req) : this.putEpisode(m[1]!, req, url.origin);
      if (p === '/lab/policy') return req.method === 'PUT' ? this.putPolicy(req) : this.getPolicy();
      const op = p.match(/^\/lab\/ops\/(open|close|pause|resume)$/);
      if (op && req.method === 'POST') return this.operator(op[1]!);
      m = p.match(/^\/lab\/jobs\/([A-Za-z0-9-]{1,80})\/(retry|decline)$/);
      if (m && req.method === 'POST') return m[2] === 'retry' ? this.retry(m[1]!, url.origin) : this.decline(m[1]!, req);
      let pr = p.match(/^\/proposals\/([0-9a-f]{64})$/);
      if (pr && req.method === 'GET') return this.proposalsOf(pr[1]!);
      pr = p.match(/^\/proposal-link\/([A-Za-z0-9_-]{43})$/);
      if (pr) return this.proposalLink(pr[1]!, req);
      pr = p.match(/^\/(request|job)-link\/([A-Za-z0-9_-]{43})$/);
      if (pr) return pr[1] === 'request' ? this.requestLink(pr[2]!, req) : this.jobLink(pr[2]!, req);
      if (p === '/lab/inbox' && req.method === 'GET') return json(this.sql.exec('SELECT * FROM inbox ORDER BY received_ms DESC LIMIT 50').toArray().map((r) => this.inboxView(r)));
      pr = p.match(/^\/lab\/inbox\/(0x[0-9a-f]{64})\/(approve|decline)$/);
      if (pr && req.method === 'POST') { const d = await this.decideRequest(pr[1]!, pr[2] as 'approve' | 'decline', 'roaas ops'); return json(d.error ? { error: d.error } : this.inboxView(d.row!), d.status); }
      pr = p.match(/^\/lab\/jobs\/([A-Za-z0-9-]{1,80})$/);
      if (pr && req.method === 'GET') return this.jobDetail(pr[1]!);
      pr = p.match(/^\/lab\/jobs\/([A-Za-z0-9-]{1,80})\/approve$/);
      if (pr && req.method === 'POST') { const d = this.approveJob(pr[1]!, 'roaas ops'); return json(d.error ? { error: d.error } : { ok: true, pushed: d.pushed }, d.status); }
      if (p === '/lab/test-email' && req.method === 'POST') return this.testEmail();
      if (p === '/lab/proposals' && req.method === 'GET') return json(this.sql.exec('SELECT * FROM proposals ORDER BY created_ms DESC LIMIT 50').toArray().map((r) => P.publicView(r)));
      pr = p.match(/^\/lab\/proposals\/(p-[0-9a-f]{24})\/(accept|refuse)$/);
      if (pr && req.method === 'POST') { const d = this.decide(pr[1]!, pr[2] as 'accept' | 'refuse', 'roaas ops'); return json(d.error ? { error: d.error } : d.view, d.status); }
      if (p === '/lab/jobs') return json(this.sql.exec('SELECT id, commitment_id, buyer, state, detail, deliver_by_ms, updated_ms, approved_by FROM jobs ORDER BY created_ms DESC LIMIT 50').toArray());
      return json({ error: 'not found' }, 404);
    } catch (e) {
      console.log(`internal: ${(e as Error).stack ?? e}`);
      return json({ error: 'internal' }, 500);
    }
  }

  private async validate(req: Request): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as Json;
    const orderText = typeof body.orderText === 'string' ? body.orderText : null;
    if (!orderText || orderText.length > 16384) return json({ ok: false, errors: ['send {"orderText": "<the order>"}'] }, 400);
    // Public route: at most VALIDATE_PER_MINUTE asks reach the lab per minute.
    const minute = String(Math.floor(Date.now() / 60_000));
    const [m, n] = (this.kvGet('validate_rate') ?? '0:0').split(':');
    const count = m === minute ? Number(n) + 1 : 1;
    this.kvSet('validate_rate', `${minute}:${count}`);
    if (count > VALIDATE_PER_MINUTE) return json({ ok: false, errors: ['too many validations; try in a minute'] }, 429, { 'retry-after': '60' });
    const v = await this.askLab({ type: 'validate', order_text: orderText });
    return json(v, v.ok ? 200 : 422);
  }

  private async quote(req: Request, origin: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as Json;
    const { order, error } = await checkScope(body.scope, this.env.ROBOT_ID);
    if (error) return json({ error, reason: reasonFor('The order cannot be read', [error]) }, 400);
    // The seller adapter does not pass the buyer to quote: the limit is global (the adapter has its own too).
    const buyer = typeof body.buyer === 'string' ? body.buyer.toLowerCase() : '';
    const st = this.status();
    const busy = { 'retry-after': String(LAB_RETRY_AFTER_SEC) };
    if (!st.accepting) return json({ error: 'robot not available', reason: st.reason || 'robot not ready' }, 503, busy);
    const askSha = await sha256Hex(JSON.stringify({ buyer, scope: body.scope, options: body.options ?? null }));
    const again = this.sql.exec(`SELECT id, answer, expires_ms FROM quotes WHERE ask_sha256 = ? AND proposal_id IS NULL
      AND answer IS NOT NULL AND expires_ms > ? ORDER BY created_ms DESC LIMIT 1`, askSha, Date.now() + REUSE_MIN_LEFT_MS).toArray()[0] as Json | undefined;
    if (again) {                                            // asked again (D37): the same quote, not counted
      if (this.inboxConfigured()) {
        this.kvSet('inbox_watch_until', String(Date.now() + INBOX_WATCH_MS));
        await this.armAlarm(Date.now() + INBOX_FIRST_MS);
      }
      const answer = JSON.parse(String(again.answer));
      return json({ ...answer, validForSec: Math.floor((Number(again.expires_ms) - Date.now()) / 1000) });
    }
    const n = this.sql.exec('SELECT COUNT(*) AS n FROM quotes WHERE created_ms > ?', Date.now() - 3_600_000).one().n as number;
    if (n >= Number(this.env.QUOTES_PER_HOUR)) return json({ error: 'too many quotes; try later' }, 429, { 'retry-after': '600' });
    if (st.queue >= Number(this.env.MAX_QUEUE)) return json({ error: 'queue full' }, 503, busy);
    const v = await this.askLab({ type: 'validate', order_text: body.scope.orderText });
    const errors: unknown[] = Array.isArray(v.errors) ? v.errors : [];
    if (!v.ok && errors.some((e) => LAB_DOWN.has(String(e)))) return json({ error: 'robot not available', reason: String(errors[0]) }, 503, busy);
    if (!v.ok) return json({ error: 'order refused', errors, reason: reasonFor("The lab's limits refuse this order", errors) }, 422);
    const pricing = this.pricing();
    const price = priceFor(pricing, body.scope.task, order);
    if (price.error) return json({ error: price.error }, 503);
    const ourDeliverSec = this.ourDeliverSec(pricing);
    const asked = P.askedTerms(body.options, price.amount!, ourDeliverSec);
    if (asked.error) return json({ error: asked.error, reason: reasonFor('The options cannot be used', [asked.error]) }, 400);
    let proposalId: string | null = null;
    if (asked.needsOperator) {                              // below our price or window: the operator decides (D30)
      const d = await this.proposalFor(body.scope, price.amount!, asked, v.estimate, origin);
      if (!d.accepted) return d.response!;
      proposalId = d.id!;
    }
    const deliverWithinSec = asked.deliverWithinSec;
    const validForSec = Number(this.env.QUOTE_VALID_SEC);
    const id = `q-${crypto.randomUUID()}`;
    const now = Date.now();
    const answer = { price: { token: pricing.token, amount: asked.price }, quoteId: id, deliverWithinSec, validForSec,
                     estimate: v.estimate };
    this.sql.exec(`INSERT INTO quotes (id, buyer, scope, price, deliver_within_sec, created_ms, expires_ms, proposal_id,
      ask_sha256, answer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, buyer, JSON.stringify(body.scope), asked.price,
      deliverWithinSec, now, now + validForSec * 1000, proposalId, askSha, JSON.stringify(answer));
    if (this.inboxConfigured()) {                           // a proposal in Crow's inbox may now wait for approval (D35)
      this.kvSet('inbox_watch_until', String(now + INBOX_WATCH_MS));
      await this.armAlarm(now + INBOX_FIRST_MS);
    }
    return json(answer);
  }

  private ourDeliverSec(pricing: Pricing): number {
    return Math.max(P.MIN_DELIVER_SEC, Number(pricing.deliver_within_sec ?? 259200));
  }

  // ------------------------------------------------------------------ the deal's close on Crow
  /** Delivered jobs whose deal is still open on Crow: read it, and email the operator once it closes. */
  private async checkSettlements() {
    const now = Date.now();
    const rows = this.sql.exec(`SELECT * FROM jobs WHERE settled_ms IS NULL AND settle_next_ms IS NOT NULL AND settle_next_ms <= ?
      ORDER BY settle_next_ms LIMIT 10`, now).toArray() as Json[];
    if (!rows.length) return;
    const op = this.env.OPERATORS.split(',')[0]!.trim().replace(/\/+$/, '');
    for (const j of rows) {
      let d: Json = {};
      try {
        const r = await fetch(`${op}/v1/commitments/${j.commitment_id}`, { headers: { 'user-agent': 'roaas-job-api/1' } });
        if (r.ok) d = await r.json();
      } catch { /* next time */ }
      const st = typeof d.escrowState === 'string' ? d.escrowState : '';
      const last = Math.max(...['fallbackBy', 'judgeBy', 'deliverBy'].map((k) => Date.parse(d.deadlines?.[k] ?? '') || 0),
                            Number(j.deliver_by_ms) + 3_600_000);
      if (CROW_FINAL.has(st) || now > last + 3_600_000) {
        const final = st || 'unknown';
        const at = Date.parse(d.finalAt ?? d.settledAt ?? '') || now;
        this.sql.exec('UPDATE jobs SET escrow_state = ?, settled_ms = ?, settle_next_ms = NULL WHERE id = ?', final, at, j.id);
        this.sql.exec('INSERT INTO events (job_id, ts, state, detail) VALUES (?, ?, ?, ?)', j.id, at, final.toLowerCase(),
          final === 'Released' ? 'Crow released the payment to the lab' : final === 'Refunded' ? 'Crow refunded the buyer' : `Crow: ${final}`);
        const job = this.job(j.id)!;
        const events = this.sql.exec('SELECT ts, state, detail FROM events WHERE job_id = ? ORDER BY ts', j.id).toArray() as Json[];
        const req = this.sql.exec('SELECT * FROM inbox WHERE commitment_id = ?', j.commitment_id).toArray()[0] as Json | undefined;
        const m = I.settledEmail(job, events, req ?? null, final, `${op}/v1/commitments/${j.commitment_id}`, this.env.TIMEZONE || 'Europe/Rome');
        await this.notify(m.subject, m.text);
      } else {
        const fast = now - Number(j.updated_ms) < SETTLE_FAST_FOR_MS;
        this.sql.exec('UPDATE jobs SET escrow_state = ?, settle_next_ms = ? WHERE id = ?', st || j.escrow_state, now + (fast ? SETTLE_FAST_MS : SETTLE_SLOW_MS), j.id);
      }
    }
  }

  // ------------------------------------------------------------------ approval by email (D35)
  private inboxConfigured(): boolean { return !!(this.env.SELLER_URL && this.env.INBOX_APPROVER); }

  private static token(): string {
    return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  private async newJobToken(id: string): Promise<string> {
    const token = Lab.token();
    this.sql.exec('UPDATE jobs SET approve_token_hash = ? WHERE id = ?', await sha256Hex(token), id);
    return token;
  }

  private inboxView(r: Json): Json {
    return { id: r.id, state: r.state, detail: r.detail, via: r.via, buyer: r.buyer, proposed: r.proposed,
             catalogue: r.catalogue, price: r.price, commitmentId: r.commitment_id, orderSha256: JSON.parse(r.scope).orderSha256,
             receivedAt: new Date(Number(r.received_ms)).toISOString(), expiresAt: new Date(Number(r.expires_ms)).toISOString() };
  }

  /** The seller Worker's request routes (D33), with the approval credential it was deployed with. */
  private async seller(method: 'GET' | 'POST', path: string, body?: Json): Promise<{ status: number; body: Json }> {
    try {
      const r = await fetch(`${this.env.SELLER_URL!.replace(/\/+$/, '')}${path}`, {
        method, headers: { authorization: `Bearer ${this.env.INBOX_APPROVER}`, 'content-type': 'application/json',
                           'user-agent': 'roaas-job-api/1' },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Json };
    } catch (e) {
      return { status: 0, body: { detail: String(e) } };
    }
  }

  /** New requests waiting for approval: one email each. Requests answered on the /inbox page are recorded too, so
   *  that their funded job counts as approved. */
  private async readInbox() {
    if (!this.inboxConfigured()) return;
    const r = await this.seller('GET', '/requests');
    if (r.status !== 200 || !Array.isArray(r.body.items)) { console.log(`inbox: GET /requests ${r.status}`); return; }
    const now = Date.now();
    const mode = this.status().approval as string | null;
    const base = this.env.PUBLIC_BASE || this.kvGet('origin') || '';
    for (const it of r.body.items as Json[]) {
      const id = String(it.requestId ?? '');
      if (!/^0x[0-9a-f]{64}$/.test(id) || typeof it.scope?.orderSha256 !== 'string') continue;
      const old = this.sql.exec('SELECT * FROM inbox WHERE id = ?', id).toArray()[0] as Json | undefined;
      const expires = Date.parse(it.expiresAt ?? '') || now;
      const offered = it.status === 'offered' && /^0x[0-9a-f]{64}$/.test(String(it.commitmentId ?? ''));
      if (old) {                                            // answered on the /inbox page since we emailed
        if (old.state === 'pending' && offered) {
          this.sql.exec(`UPDATE inbox SET state = 'approved', via = 'on the /inbox page', commitment_id = ?, price = ?,
            decided_ms = ? WHERE id = ?`, it.commitmentId, it.price?.amount ?? null, now, id);
        } else if (old.state === 'pending' && it.status === 'declined') {
          this.sql.exec(`UPDATE inbox SET state = 'declined', via = 'on the /inbox page', decided_ms = ? WHERE id = ?`, now, id);
        }
        continue;                                           // after a restart of the seller (Q15) it may list it again
      }
      if (!(it.status === 'pending' && expires > now) && !offered) continue;
      const token = Lab.token();
      this.sql.exec(`INSERT INTO inbox (id, buyer, scope, proposed, catalogue, state, detail, via, token_hash, commitment_id,
        price, received_ms, expires_ms, decided_ms) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`,
        id, String(it.buyer ?? '').toLowerCase(), JSON.stringify(it.scope), String(it.proposed?.amount ?? '0'),
        String(it.catalogue?.amount ?? '0'), offered ? 'approved' : 'pending', offered ? 'on the /inbox page' : null,
        offered ? null : await sha256Hex(token), offered ? it.commitmentId : null, offered ? it.price?.amount ?? null : null,
        now, expires, offered ? now : null);
      if (offered) continue;
      const sent = this.sql.exec('SELECT COUNT(*) AS n FROM inbox WHERE received_ms > ?', now - 3_600_000).one().n as number;
      if (sent > INBOX_EMAILS_PER_HOUR) { console.log(`inbox: ${id} not emailed (more than ${INBOX_EMAILS_PER_HOUR} in an hour)`); continue; }
      const row = this.sql.exec('SELECT * FROM inbox WHERE id = ?', id).one() as Json;
      await this.notify(`proposal: ${P.tokens(row.proposed)} (ours ${P.tokens(row.catalogue)}) from ${row.buyer.slice(0, 10)}…`,
        I.requestEmail(row, mode, `${base}/r/${token}`));
    }
  }

  /** Approve (the seller Worker offers at the proposed price) or decline a request from Crow's inbox. */
  private async decideRequest(id: string, decision: 'approve' | 'decline', via: string): Promise<{ status: number; error?: string; row?: Json }> {
    const row = this.sql.exec('SELECT * FROM inbox WHERE id = ?', id).toArray()[0] as Json | undefined;
    if (!row) return { status: 404, error: 'unknown request (`roaas ops inbox` lists them)' };
    if (this.staleDeciding(row)) row.state = 'pending';
    if (row.state !== 'pending') return { status: 409, error: `the request is ${row.state}` };
    if (Number(row.expires_ms) <= Date.now()) {
      this.sql.exec("UPDATE inbox SET state = 'expired' WHERE id = ?", id);
      return { status: 409, error: 'the request has expired' };
    }
    this.sql.exec("UPDATE inbox SET state = 'deciding', decided_ms = ? WHERE id = ?", Date.now(), id);   // a second click sees it
    const r = await this.seller('POST', `/requests/${id}/${decision}`, { by: `ROaaS operator (${via})` });
    const now = Date.now();
    const detail = String(r.body.detail ?? r.body.type ?? '').slice(0, 300);
    if (r.status === 200 && decision === 'approve' && /^0x[0-9a-f]{64}$/.test(String(r.body.commitmentId ?? ''))) {
      this.sql.exec(`UPDATE inbox SET state = 'approved', via = ?, commitment_id = ?, price = ?, decided_ms = ?
        WHERE id = ?`, via, r.body.commitmentId, r.body.price?.amount ?? row.proposed, now, id);
    } else if (r.status === 200 && decision === 'decline') {
      this.sql.exec("UPDATE inbox SET state = 'declined', via = ?, decided_ms = ? WHERE id = ?", via, now, id);
    } else if (r.status === 0 || r.status >= 500) {         // try again: the link still works
      this.sql.exec("UPDATE inbox SET state = 'pending', decided_ms = NULL WHERE id = ?", id);
      return { status: 502, error: `Crow's seller Worker did not answer (${r.status || 'unreachable'}${detail ? `: ${detail}` : ''}); try again` };
    } else {
      this.sql.exec("UPDATE inbox SET state = 'failed', detail = ?, decided_ms = ? WHERE id = ?", `${r.status} ${detail}`, now, id);
      return { status: 409, error: `Crow's seller Worker refused: ${r.status} ${detail}` };
    }
    console.log(`inbox: request ${id} ${decision}d (${via})`);
    return { status: 200, row: this.sql.exec('SELECT * FROM inbox WHERE id = ?', id).one() as Json };
  }

  private staleDeciding(row: Json): boolean {
    return row.state === 'deciding' && Date.now() - Number(row.decided_ms ?? 0) > 60_000;
  }

  private async requestLink(token: string, req: Request): Promise<Response> {
    const row = this.sql.exec('SELECT * FROM inbox WHERE token_hash = ?', await sha256Hex(token)).toArray()[0] as Json | undefined;
    const mode = this.status().approval as string | null;
    if (!row) {
      return P.page('Unknown link', '<p>No request has this link. <code>roaas ops inbox</code> lists them.</p>', 404);
    }
    // The link keeps working after the decision: a second click, a reload or a second device shows what happened.
    if (row.state === 'deciding' && !this.staleDeciding(row)) {
      return P.page('Being decided', '<p>Your answer is being sent to Crow\'s seller Worker (a few seconds). This page refreshes by itself.</p>', 202, 3);
    }
    if (row.state !== 'pending' && !this.staleDeciding(row)) return I.requestDecided(row, mode);
    if (Number(row.expires_ms) <= Date.now()) return I.requestDecided({ ...row, state: 'expired' }, mode);
    if (req.method === 'GET') return I.requestPage(row, mode);        // mail scanners open links: deciding takes a POST
    if (req.method !== 'POST') return P.page('Not allowed', '<p>Use the buttons on the page.</p>', 405);
    const decision = (await req.formData().catch(() => null))?.get('decision');
    if (decision !== 'approve' && decision !== 'decline') return P.page('No decision', '<p>Use the buttons on the page.</p>', 400);
    const d = await this.decideRequest(row.id, decision, 'by email');
    if (d.error) return P.page(d.status === 502 ? 'Not yet' : 'Not decided', `<p>${d.error.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`, d.status);
    return I.requestDecided(d.row!, mode);
  }

  /** `roaas ops job <id>`: one job, its timeline, and the inbox request it came from (no link tokens). The id may be
   *  `last` (the newest job). */
  private jobDetail(id: string): Response {
    const j = (id === 'last' ? this.sql.exec('SELECT * FROM jobs ORDER BY created_ms DESC LIMIT 1').toArray()[0]
      : this.job(id)) as Json | undefined;
    if (!j) return json({ error: 'unknown job' }, 404);
    const { approve_token_hash: _t, scope, ...job } = j;
    const s = JSON.parse(String(scope));
    const events = this.sql.exec('SELECT ts, state, detail FROM events WHERE job_id = ? ORDER BY ts', j.id).toArray();
    const r = this.sql.exec('SELECT * FROM inbox WHERE commitment_id = ?', j.commitment_id).toArray()[0] as Json | undefined;
    const q = this.sql.exec('SELECT price, proposal_id FROM quotes WHERE id = ?', j.quote_id).toArray()[0] as Json | undefined;
    return json({ job: { ...job, task: s.task, orderSha256: s.orderSha256, order: P.orderSummary(s, undefined),
                         quotedPrice: q?.price ?? null, proposal: q?.proposal_id ?? null },
                  events, request: r ? this.inboxView(r) : null });
  }

  /** The operator approves a funded job: it is sent to the lab PC (now, or when the lab is open and not paused). */
  private approveJob(id: string, via: string): { status: number; error?: string; pushed?: boolean; already?: string } {
    const j = this.job(id);
    if (!j) return { status: 404, error: 'unknown job' };
    if (j.approved_by) return { status: 200, pushed: false, already: String(j.approved_by) };
    if (!['started', 'claimed', 'awaiting_approval'].includes(j.state)) return { status: 409, error: `job is ${j.state}` };
    if (Number(j.deliver_by_ms) <= Date.now()) return { status: 409, error: 'the delivery deadline has passed' };
    this.sql.exec('UPDATE jobs SET approved_by = ?, approved_ms = ? WHERE id = ?', via, Date.now(), id);
    this.sql.exec('INSERT INTO events (job_id, ts, state, detail) VALUES (?, ?, ?, ?)', id, Date.now(), j.state, `approved ${via}`);
    const ws = this.releasing() ? this.agent() : undefined;
    ws?.send(JSON.stringify(this.jobMessage(this.job(id)!, this.kvGet('origin') ?? '')));
    return { status: 200, pushed: ws !== undefined };
  }

  private async jobLink(token: string, req: Request): Promise<Response> {
    const j = this.sql.exec('SELECT * FROM jobs WHERE approve_token_hash = ?', await sha256Hex(token)).toArray()[0] as Json | undefined;
    if (!j || Number(j.deliver_by_ms) <= Date.now()) {
      return P.page('This link is no longer valid', '<p>Unknown job, or its delivery deadline has passed. <code>roaas ops queue</code> lists the jobs.</p>', 410);
    }
    const paused = () => this.kvGet('paused') === '1';
    if (req.method === 'GET') return I.jobPage(j, paused());
    if (req.method !== 'POST') return P.page('Not allowed', '<p>Use the buttons on the page.</p>', 405);
    const decision = (await req.formData().catch(() => null))?.get('decision');
    if (decision === 'pause') {
      this.kvSet('paused', '1');
      console.log(`lab paused from job ${j.id}'s page`);
      return P.page('Paused', '<p>The lab is paused: no job starts until <code>roaas ops resume</code>. A job already moving: the emergency stop.</p>');
    }
    if (decision === 'approve') {
      const d = this.approveJob(j.id, 'by email');
      if (d.error) return P.page('Not approved', `<p>${d.error}</p>`, d.status);
      if (d.already) return P.page('Already approved', `<p>This job was already approved (${d.already.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}).</p>`);
      return P.page('Approved', `<p>${d.pushed ? 'The lab PC has the job: it starts after a 10 s warning.'
        : 'The job starts when the lab PC is connected, on duty and not paused.'}</p>`);
    }
    if (decision === 'decline') {
      if (j.approved_by || !['started', 'claimed', 'awaiting_approval'].includes(j.state)) return P.page('Not declined', `<p>The job is ${j.state}${j.approved_by ? ', already approved' : ''}.</p>`, 409);
      this.setState(j.id, 'declined', 'declined by the operator by email');
      return P.page('Declined', `<p>Nothing runs. The buyer can reclaim the payment after ${new Date(Number(j.deliver_by_ms)).toISOString()}.</p>`);
    }
    return P.page('No decision', '<p>Use the buttons on the page.</p>', 400);
  }

  // ------------------------------------------------------------------ price proposals (D30)
  /** The proposal for this order, price and window: accepted, or a refusal that says why the quote waits. */
  private async proposalFor(scope: Json, listPrice: string, asked: P.Asked, estimate: Json, origin: string):
      Promise<{ accepted: boolean; id?: string; response?: Response }> {
    const base = this.env.PUBLIC_BASE || origin;
    const statusUrl = `${base}/api/proposals/${scope.orderSha256}`;
    const id = 'p-' + (await sha256Hex(`${scope.orderSha256}:${asked.price}:${asked.deliverWithinSec}`)).slice(0, 24);
    const now = Date.now();
    const old = this.sql.exec('SELECT * FROM proposals WHERE id = ?', id).toArray()[0] as Json | undefined;
    const state = old ? P.stateOf(old, now) : 'none';
    const answer = (status: number, error: string, view?: Json, retry = false) => ({ accepted: false,
      response: json({ error, proposal: view, statusUrl }, status, retry ? { 'retry-after': String(P.RETRY_AFTER_SEC) } : {}) });
    if (state === 'accepted') return { accepted: true, id };
    if (state === 'refused') return answer(409, 'the operator refused this proposal', P.publicView(old!));
    if (state === 'used') return answer(409, 'this proposal was already used for a deal', P.publicView(old!));
    if (state === 'pending') return answer(503, 'the proposal waits for the operator; ask again once it is accepted', P.publicView(old!), true);
    const waiting = this.sql.exec("SELECT COUNT(*) AS n FROM proposals WHERE state = 'pending' AND expires_ms > ?", now).one().n as number;
    if (waiting >= P.MAX_PENDING) return answer(503, 'too many proposals wait for the operator; try later', undefined, true);
    const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    this.sql.exec(`INSERT OR REPLACE INTO proposals (id, order_sha256, scope, list_price, offer_price, deliver_within_sec,
      estimate, state, token_hash, created_ms, decided_ms, expires_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, ?)`,
      id, scope.orderSha256, JSON.stringify(scope), listPrice, asked.price, asked.deliverWithinSec,
      JSON.stringify(estimate ?? null), await sha256Hex(token), now, now + P.DECIDE_SEC * 1000);
    const p = this.sql.exec('SELECT * FROM proposals WHERE id = ?', id).one() as Json;
    const ours = this.ourDeliverSec(this.pricing());
    await this.notify(`price proposal: ${P.tokens(asked.price)} for ${P.tokens(listPrice)}`,   // awaited: a person must get it
      P.emailText(p, ours, `${base}/p/${token}`, statusUrl));
    return answer(503, 'the proposal waits for the operator; ask again once it is accepted', P.publicView(p), true);
  }

  private decide(id: string, decision: 'accept' | 'refuse', by: string): { status: number; error?: string; view?: Json } {
    const p = this.sql.exec('SELECT * FROM proposals WHERE id = ?', id).toArray()[0] as Json | undefined;
    if (!p) return { status: 404, error: 'unknown proposal' };
    const state = P.stateOf(p);
    if (state !== 'pending') return { status: 409, error: `the proposal is ${state}` };
    const now = Date.now();
    const next = decision === 'accept' ? 'accepted' : 'refused';
    this.sql.exec('UPDATE proposals SET state = ?, decided_ms = ?, expires_ms = ? WHERE id = ?',
      next, now, decision === 'accept' ? now + P.ACCEPTED_SEC * 1000 : p.expires_ms, id);
    console.log(`proposal ${id} ${next} (${by})`);
    return { status: 200, view: P.publicView(this.sql.exec('SELECT * FROM proposals WHERE id = ?', id).one() as Json) };
  }

  private proposalsOf(orderSha256: string): Response {
    const rows = this.sql.exec('SELECT * FROM proposals WHERE order_sha256 = ? ORDER BY created_ms DESC LIMIT 20', orderSha256).toArray();
    return json({ proposals: rows.map((r) => P.publicView(r)) });
  }

  private async proposalLink(token: string, req: Request): Promise<Response> {
    const p = this.sql.exec('SELECT * FROM proposals WHERE token_hash = ?', await sha256Hex(token)).toArray()[0] as Json | undefined;
    if (!p) return P.page('Unknown link', '<p>No proposal has this link. <code>roaas ops proposals</code> lists them.</p>', 404);
    const st = P.stateOf(p);
    if (st === 'expired' && p.decided_ms == null) {
      return P.page('This link has expired', '<p>The day to decide this proposal has passed. <code>roaas ops proposals</code> lists them.</p>', 410);
    }
    if (st !== 'pending') {                                 // a second click or a reload shows the decision
      const when = p.decided_ms ? new Date(Number(p.decided_ms)).toISOString() : '';
      return P.page(`Already ${st === 'refused' ? 'refused' : 'accepted'}`, `<p>This proposal was ${st === 'refused' ? 'refused' : 'accepted'} at ${when}${st === 'used' ? ', and a deal has used it' : ''}${st === 'expired' ? '; its day to be quoted has passed' : ''}.</p>`);
    }
    if (req.method === 'GET') return P.decisionPage(p, this.ourDeliverSec(this.pricing()));
    if (req.method !== 'POST') return P.page('Not allowed', '<p>Use the buttons on the page.</p>', 405);
    const form = await req.formData().catch(() => null);
    const decision = form?.get('decision');
    if (decision !== 'accept' && decision !== 'refuse') return P.page('No decision', '<p>Use the buttons on the page.</p>', 400);
    const d = this.decide(p.id, decision, 'email link');
    if (d.error) return P.page('Not decided', `<p>${d.error}</p>`, d.status);
    return decision === 'accept'
      ? P.page('Accepted', `<p>The buyer can now ask for the quote again and gets an offer at ${P.tokens(p.offer_price)}, until ${d.view!.expiresAt}. You will get an email when it is funded.</p>`)
      : P.page('Refused', '<p>The buyer sees the proposal as refused. Nothing was paid.</p>');
  }

  private async start(req: Request, origin: string): Promise<Response> {
    const body = (await req.json().catch(() => ({}))) as Json;
    const cid = String(body.commitmentId ?? '');
    if (!/^0x[0-9a-f]{64}$/.test(cid)) return json({ error: 'commitmentId must be 0x and 64 lowercase hex' }, 400);
    const idem = req.headers.get('idempotency-key');
    if (idem && idem !== cid) return json({ error: 'Idempotency-Key must be the commitment ID' }, 400);
    const existing = this.sql.exec('SELECT id FROM jobs WHERE commitment_id = ?', cid).toArray()[0];
    if (existing) return json({ jobId: existing.id });                      // same key, same job (after a restart)
    const q = this.sql.exec('SELECT * FROM quotes WHERE id = ?', String(body.quoteId ?? '')).toArray()[0] as Json | undefined;
    if (!q) return json({ error: 'unknown quoteId' }, 404);
    const qs = JSON.parse(q.scope), s = body.scope ?? {};
    if (['task', 'nonce', 'orderSha256', 'orderText'].some((k) => qs[k] !== s[k])) return json({ error: 'scope differs from the quote' }, 409);
    const c = await this.commitment(cid);
    if (!c.ok) return json({ error: 'the commitment is not Held', detail: c.why }, 409);
    if (c.description !== undefined && !c.description.includes(qs.orderSha256)) return json({ error: 'the commitment does not name the quoted order' }, 409);
    const buyer = (c.buyer ?? q.buyer ?? '').toLowerCase();
    const deliverBy = c.deliverByMs ?? Number(q.created_ms) + Number(q.deliver_within_sec) * 1000;
    const id = `job-${cid.slice(2, 26)}`;
    const now = Date.now();
    this.sql.exec('INSERT INTO jobs (id, commitment_id, quote_id, buyer, scope, state, detail, created_ms, updated_ms, deliver_by_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, cid, q.id, buyer, q.scope, 'started', '', now, now, deliverBy);
    this.sql.exec('INSERT INTO events (job_id, ts, state, detail) VALUES (?, ?, ?, ?)', id, now, 'started', cid);
    if (q.proposal_id) this.sql.exec("UPDATE proposals SET state = 'used' WHERE id = ?", q.proposal_id);
    // D35: the offer of a proposal the operator approved (by email, on the /inbox page, or roaas ops) is approved.
    const pre = this.sql.exec("SELECT via, decided_ms FROM inbox WHERE commitment_id = ? AND state = 'approved'", cid).toArray()[0] as Json | undefined;
    if (pre) this.sql.exec('UPDATE jobs SET approved_by = ?, approved_ms = ? WHERE id = ?', `proposal approved ${pre.via}`, pre.decided_ms, id);
    const mode = this.status().approval as string | null;
    const link = mode === 'email' ? `${this.env.PUBLIC_BASE || origin}/j/${await this.newJobToken(id)}` : null;
    const j = this.job(id)!;
    if (this.releasing()) this.agent()?.send(JSON.stringify(this.jobMessage(j, origin)));
    const dealPrice = c.price ?? String(q.price);           // the deal's terms; our quote only when they are not read
    this.sql.exec('UPDATE jobs SET deal_price = ? WHERE id = ?', dealPrice, id);
    const quoted = dealPrice !== String(q.price) ? ` (our quote was ${P.tokens(String(q.price))})` : '';
    const priceLine = `Price ${P.tokens(dealPrice)}${quoted}${q.proposal_id ? ` (proposal ${q.proposal_id})` : ''}`;
    this.notify(`job ${id} funded${pre ? ' (approved)' : mode === 'email' ? ': approve it' : ''}`,
      I.fundedEmail(j, priceLine, mode, pre ? `${pre.via}, ${new Date(Number(pre.decided_ms)).toISOString()}` : null, link));
    return json({ jobId: id });
  }

  private async result(id: string): Promise<Response> {
    const j = this.job(id);
    if (!j) return json({ error: 'unknown job' }, 404);
    if (j.state !== 'packaged' && j.state !== 'delivered') return json({ state: j.state, detail: j.detail }, 202);
    const data = this.getFile(`e/${id}.json`);
    if (!data) return json({ state: j.state, detail: 'episode missing' }, 202);
    if (j.state === 'packaged') {
      this.setState(id, 'delivered', 'fetched by the seller adapter');
      this.sql.exec('UPDATE jobs SET settle_next_ms = ? WHERE id = ?', Date.now() + SETTLE_FIRST_MS, id);
      await this.armAlarm(Date.now() + SETTLE_FIRST_MS);
    }
    return new Response(data, { headers: { 'content-type': 'application/json' } });
  }

  private async putTelemetry(id: string, req: Request): Promise<Response> {
    const j = this.job(id);
    if (!j || !['running', 'claimed', 'awaiting_approval'].includes(j.state)) return json({ error: 'no running job with this id' }, 409);
    const data = await req.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', data);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (data.byteLength > 100_000_000) return json({ error: 'telemetry over 100 MB' }, 413);
    this.putFile(`t/${id}.enc`, data);
    this.sql.exec('UPDATE jobs SET telemetry_sha256 = ?, telemetry_bytes = ? WHERE id = ?', hex, data.byteLength, id);
    return json({ ok: true, sha256: hex, bytes: data.byteLength });
  }

  private async putEpisode(id: string, req: Request, origin: string): Promise<Response> {
    const j = this.job(id);
    if (!j || j.state !== 'running') return json({ error: 'no running job with this id' }, 409);
    const text = await req.text();
    if (text.length > MAX_EPISODE_BYTES) return json({ error: `episode over ${MAX_EPISODE_BYTES} bytes` }, 413);
    let doc: Json;
    try { doc = JSON.parse(text); } catch { return json({ error: 'episode is not JSON' }, 400); }
    const scope = JSON.parse(j.scope);
    const ft = doc.full_telemetry ?? {};
    const problems = [];
    if (doc.format !== 'roaas-episode/1') problems.push('format');
    if (doc.order_text !== scope.orderText) problems.push('order_text is not the order of this deal');
    if (doc.manifest?.deal?.commitment_id !== j.commitment_id) problems.push('manifest.deal.commitment_id');
    if (ft.url !== `${this.env.PUBLIC_BASE || origin}/t/${id}.enc`) problems.push('full_telemetry.url');
    if (!j.telemetry_sha256 || ft.ciphertext_sha256 !== j.telemetry_sha256) problems.push('full telemetry not uploaded, or its hash differs');
    if (problems.length) return json({ error: 'episode refused', problems }, 422);
    this.putFile(`e/${id}.json`, new TextEncoder().encode(text).buffer as ArrayBuffer);
    this.setState(id, 'packaged', `${text.length} bytes`);
    this.notify(`job ${id} delivered`, I.deliveredEmail(this.job(id)!, text.length));
    return json({ ok: true });
  }

  // ------------------------------------------------------------------ operator commands (roaas ops ...)
  // ------------------------------------------------------------------ the robot's signed policy (D28)
  // Stored and passed on, never trusted: the lab agent verifies the administrator's Ed25519 signature itself. The
  // checks here only refuse obvious mistakes (another robot, an older version) before they reach the lab.
  private getPolicy(): Response {
    const text = this.kvGet('policy');
    return text ? new Response(text, { headers: { 'content-type': 'application/json' } }) : json({ error: 'no policy yet' }, 404);
  }

  private async putPolicy(req: Request): Promise<Response> {
    const text = await req.text();
    if (text.length > 64_000) return json({ error: 'policy too large' }, 413);
    let signed: Json;
    try { signed = JSON.parse(text); } catch { return json({ error: 'not JSON' }, 400); }
    const p = signed?.policy;
    if (!p || p.schema !== 'roaas-policy/1' || typeof signed.signature !== 'string' || typeof signed.key !== 'string') return json({ error: 'not a signed roaas-policy/1' }, 400);
    if (p.robot !== this.env.ROBOT_ID) return json({ error: `policy for ${String(p.robot).slice(0, 40)}, this is ${this.env.ROBOT_ID}` }, 400);
    const old = this.kvGet('policy');
    const oldVersion = old ? Number(JSON.parse(old).policy?.version ?? 0) : 0;
    if (!Number.isSafeInteger(p.version) || p.version <= oldVersion) return json({ error: `version must be above ${oldVersion}` }, 409);
    this.kvSet('policy', text);
    const ws = this.agent();
    ws?.send(JSON.stringify({ type: 'policy', signed }));
    this.pushPending(this.kvGet('origin') ?? '');           // jobs on hold for want of a policy may now run
    return json({ ok: true, version: p.version, pushed: ws !== undefined });
  }

  private operator(action: string): Response {
    if (action === 'open' || action === 'close') this.kvSet('on_duty', action === 'open' ? '1' : '0');
    else this.kvSet('paused', action === 'pause' ? '1' : '0');
    if (action === 'open' || action === 'resume') this.pushPending(this.kvGet('origin') ?? '');
    return json(this.status());
  }

  private retry(id: string, origin: string): Response {
    const j = this.job(id);
    if (!j) return json({ error: 'unknown job' }, 404);
    if (!['failed', 'declined', 'awaiting_approval', 'claimed', 'started'].includes(j.state)) return json({ error: `job is ${j.state}` }, 409);
    if (Number(j.deliver_by_ms) < Date.now() + 600_000) return json({ error: 'too close to the delivery deadline' }, 409);
    this.setState(id, 'started', 'retry requested by the operator');
    const ws = this.agent();
    ws?.send(JSON.stringify({ ...this.jobMessage(this.job(id)!, this.kvGet('origin') ?? origin), retry: true }));
    return json({ ok: true, pushed: ws !== undefined });
  }

  private async decline(id: string, req: Request): Promise<Response> {
    const j = this.job(id);
    if (!j) return json({ error: 'unknown job' }, 404);
    if (['packaged', 'delivered'].includes(j.state)) return json({ error: `job is ${j.state}` }, 409);
    const body = (await req.json().catch(() => ({}))) as Json;
    const why = String(body.reason ?? 'declined by the operator').slice(0, 300);
    this.setState(id, 'declined', why);
    this.notify(`job ${id} declined`, `${why}\nNothing will be delivered: the buyer can reclaim the payment after deliverBy (${new Date(Number(j.deliver_by_ms)).toISOString()}).`);
    return json({ ok: true });
  }

  // ------------------------------------------------------------------ the lab agent's WebSocket
  private acceptAgent(req: Request, origin: string): Response {
    if (req.headers.get('upgrade') !== 'websocket') return json({ error: 'WebSocket upgrade expected' }, 426);
    for (const old of this.ctx.getWebSockets('agent')) old.close(4000, 'replaced by a new connection');
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ['agent']);
    this.kvSet('origin', origin);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    let m: Json;
    try { m = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); } catch { return; }
    if (m.type === 'hello' || m.type === 'status') {
      this.kvSet('status', JSON.stringify(m.status ?? {}));
      this.kvSet('status_ms', String(Date.now()));
      if (m.type === 'hello') {
        // The agent's on-duty flag counts only when it starts (`fresh`); a reconnect keeps the operator's open/close.
        if (m.fresh !== false) this.kvSet('on_duty', m.status?.on_duty === false ? '0' : '1');
        const policy = this.kvGet('policy');
        if (policy) ws.send(JSON.stringify({ type: 'policy', signed: JSON.parse(policy) }));
        const current = typeof m.status?.job_id === 'string' ? m.status.job_id : null;
        for (const r of this.sql.exec(`SELECT id FROM jobs WHERE state = 'running'`).toArray()) {
          if (r.id === current) continue;                // the same agent, reconnected mid-run: the job goes on
          this.setState(r.id as string, 'failed', INTERRUPTED);
          this.notify(`job ${r.id} interrupted`, INTERRUPTED);
        }
        this.pushPending(this.kvGet('origin') ?? '');
      }
    } else if (m.type === 'validate_result' && typeof m.id === 'string') {
      this.pending.get(m.id)?.(m);
      this.pending.delete(m.id);
    } else if (m.type === 'job_event' && typeof m.job_id === 'string' && LAB_STATES.has(m.state)) {
      const j = this.job(m.job_id);
      if (!j || j.state === 'packaged' || j.state === 'delivered') return;
      this.setState(m.job_id, m.state, String(m.detail ?? '').slice(0, 500));
      if (m.state === 'failed' || m.state === 'declined') this.notify(`job ${m.job_id} ${m.state}`, String(m.detail ?? ''));
      if (m.state === 'awaiting_approval' && String(m.detail ?? '').startsWith('waiting for the operator\'s approval by email')
          && !j.approved_by && !j.approve_token_hash) {
        const link = `${this.env.PUBLIC_BASE || this.kvGet('origin') || ''}/j/${await this.newJobToken(m.job_id)}`;
        this.notify(`job ${m.job_id}: approve it`, I.fundedEmail(this.job(m.job_id)!, 'Price: see the funded email', 'email', null, link));
      }
      if (m.state === 'running') this.notify(`job ${m.job_id} running`, 'The robot is running this job now.');
    }
  }

  async webSocketClose(ws: WebSocket, code: number) {
    ws.close(code, 'closing');
    if (this.kvGet('on_duty') === '1' && this.ctx.getWebSockets('agent').length === 0 && code !== 4000) {
      this.notify('lab agent disconnected', `The lab agent disconnected (code ${code}) while the operator is on duty: no quotes are accepted until it reconnects.`);
    }
  }
}
