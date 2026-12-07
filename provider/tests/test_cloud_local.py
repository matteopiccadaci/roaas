"""Phase 5, end to end on this machine: the real Worker under `wrangler dev` (local Durable Object and R2), the lab
agent over its WebSocket, the fake CR3A, and this test playing Crow's seller adapter (quote, start, result).

Run with ROAAS_CLOUD_E2E=1 (needs `npm install` in cloud/). With CROW_REPO set, the delivery also goes through
Crow's own check-delivery.ts against the rehearsal terms.
"""
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

import pytest

from conftest import KIT, REPO, free_port
from roaas.core import approval, crypto
from roaas.core.tasks import encode_task
from roaas.core.verify import verify_delivery

pytestmark = [pytest.mark.robot,
              pytest.mark.skipif(os.environ.get("ROAAS_CLOUD_E2E") != "1", reason="set ROAAS_CLOUD_E2E=1")]
ADAPTER_KEY, LAB_TOKEN, ADMIN_TOKEN = "test-adapter-key", "test-lab-token", "test-admin-token"
PRICING = {"token": "0x00000000000000000000000000000000000000aa", "deliver_within_sec": 86400,
           "joint_waypoints": {"formula": "base + per_waypoint x waypoints", "base": "20000000", "per_waypoint": "1000000"},
           "repeatability": {"formula": "x", "base": "30000000", "per_waypoint": "1000000"}}
WRANGLER_LOG = {}


def call(base, method, path, body=None, key=ADAPTER_KEY, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    h = {"Content-Type": "application/json", **({"X-ROaaS-Key": key} if key else {}), **(headers or {})}
    req = urllib.request.Request(base + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return r.status, raw
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def call_headers(base, method, path, body=None, key=ADAPTER_KEY):
    """As call, with the answer's headers too."""
    data = json.dumps(body).encode() if body is not None else None
    h = {"Content-Type": "application/json", **({"X-ROaaS-Key": key} if key else {})}
    req = urllib.request.Request(base + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read(), r.headers
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers


class FakeSeller:
    """Crow's seller Worker as the job API sees it for approval by email (D35): GET /requests, POST approve|decline."""
    APPROVER = "test-approver"

    def __init__(self):
        import http.server
        self.items, self.calls, self.deals = [], [], []
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def answer(self, code, body):
                raw = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def authorized(self):
                return self.headers.get("authorization") == f"Bearer {FakeSeller.APPROVER}"

            def do_GET(self):
                m = re.match(r"^/v1/commitments/(0x[0-9a-f]{64})$", self.path)
                if m:                                       # Crow's operator, for the deal's close: always Released
                    outer.deals.append(m.group(1))
                    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                    return self.answer(200, {"commitmentId": m.group(1), "escrowState": "Released", "finalAt": now,
                                             "settledAt": now, "deadlines": {}})
                if self.path != "/requests" or not self.authorized():
                    return self.answer(401, {"type": "unauthorized"})
                self.answer(200, {"items": outer.items})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
                m = re.match(r"^/requests/(0x[0-9a-f]{64})/(approve|decline)$", self.path)
                if not m or not self.authorized():
                    return self.answer(401, {"type": "unauthorized"})
                outer.calls.append((m.group(1), m.group(2), body))
                it = next((i for i in outer.items if i["requestId"] == m.group(1)), None)
                if it is None or it["status"] != "pending":
                    return self.answer(409, {"type": "invalid_state", "detail": "not pending"})
                if m.group(2) == "decline":
                    it["status"] = "declined"
                    return self.answer(200, {"requestId": it["requestId"], "status": "declined"})
                it.update(status="offered", commitmentId="0x" + "c5" * 32, price=it["proposed"])
                self.answer(200, {"requestId": it["requestId"], "status": "offered", "commitmentId": it["commitmentId"],
                                  "price": it["price"]})

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", free_port()), H)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


@pytest.fixture(scope="module")
def seller():
    s = FakeSeller()
    yield s
    s.server.shutdown()


@pytest.fixture(scope="module")
def cloud(tmp_path_factory, seller):
    port = free_port()
    WRANGLER_LOG["path"] = tmp_path_factory.mktemp("wrangler-log") / "wrangler.log"
    log = open(WRANGLER_LOG["path"], "w")
    env = dict(os.environ, WRANGLER_SEND_METRICS="false", CI="1")
    proc = subprocess.Popen(
        ["npx", "--no-install", "wrangler", "dev", "--port", str(port), "--ip", "127.0.0.1",
         "--persist-to", str(tmp_path_factory.mktemp("wrangler-state")),
         "--var", f"ADAPTER_KEY:{ADAPTER_KEY}", "--var", f"LAB_TOKEN:{LAB_TOKEN}", "--var", f"ADMIN_TOKEN:{ADMIN_TOKEN}", "--var", "SKIP_HELD_CHECK:1",
         "--var", "LOG_NOTIFY_BODY:1",                     # the proposal emails' links, read back from the log
         # the public https address the deployed Worker would have (links in deliveries must be https)
         "--var", "PUBLIC_BASE:https://roaas-dev.example.workers.dev",
         "--var", f"PRICING_JSON:{json.dumps(PRICING)}",
         "--var", f"SELLER_URL:{seller.url}", "--var", f"INBOX_APPROVER:{FakeSeller.APPROVER}",
         "--var", f"OPERATORS:{seller.url}"],                # the deal's close is read there (the held check is skipped)
        cwd=REPO / "cloud", stdout=log, stderr=subprocess.STDOUT, env=env, start_new_session=True)
    base = f"http://127.0.0.1:{port}"
    t0 = time.time()
    while time.time() - t0 < 90:
        try:
            if call(base, "GET", "/api/status", key=None)[0] == 200:
                break
        except OSError:
            pass
        time.sleep(0.5)
    else:
        import signal
        os.killpg(proc.pid, signal.SIGTERM)
        pytest.fail("wrangler dev did not start; see " + log.name)
    yield base
    import signal
    os.killpg(proc.pid, signal.SIGTERM)                    # wrangler AND its workerd child (which holds ports)
    proc.wait(10)


@pytest.fixture(scope="module")
def agent(cloud, fake_robot, robot_info, signer, tmp_path_factory):
    from roaas.agent.agent import LabAgent
    from roaas.robots import get_adapter
    from roaas.robots.dobot_cr3a.kit import signers
    from roaas.settlement import crow_terms as ct
    fp = signers.fingerprint(signer.public_key())
    # Crow is not running here: the deal's terms are the rehearsal terms filled for the job's order, as an operator
    # would serve them.
    fetch = lambda job: ct.terms_for(ct.template(get_adapter("dobot_cr3a"), fp, rehearsal=True), job["scope"])  # noqa: E731
    lines = []
    a = LabAgent(cloud=cloud, token=LAB_TOKEN, robot_info=robot_info, host="127.0.0.1",
                 approval=approval.SimulatorOnly(), signer=signer, out_dir=tmp_path_factory.mktemp("agent-episodes"),
                 log=lines.append, fetch_terms=fetch, **fake_robot.ports)
    th = threading.Thread(target=a.run, daemon=True)
    th.start()
    t0 = time.time()
    while time.time() - t0 < 30 and not json.loads(call(cloud, "GET", "/api/status", key=None)[1]).get("accepting"):
        time.sleep(0.5)
    yield a, lines
    a.stop.set()


def scope_of(order: bytes, task="joint_waypoints"):
    from roaas.settlement.crow_terms import scope_for_order
    s = scope_for_order(order)
    assert s["task"] == task
    return s


ORDER = encode_task("dobot_cr3a", "joint_waypoints", "cloud-e2e-001", "0123456789abcdef0123456789abcdef",
                    {"speed_factor": 100, "waypoints": [[5, -5, 10, 10, -10, 20], [-5, 5, -10, -10, 10, -20]]},
                    issued_at_utc="2026-11-25T00:00:00Z")


def test_status_shows_the_lab_online(cloud, agent):
    st = json.loads(call(cloud, "GET", "/api/status", key=None)[1])
    assert st["online"] and st["accepting"] and st["ready"] and st["robot"] == "dobot_cr3a", st


def test_quote_guards(cloud, agent):
    scope = scope_of(ORDER)
    assert call(cloud, "POST", "/api/crow/quote", {"scope": scope}, key="wrong")[0] == 401
    bad = dict(scope, orderSha256="0" * 64)
    code, body = call(cloud, "POST", "/api/crow/quote", {"buyer": "0xb", "scope": bad})
    assert code == 400 and b"orderSha256" in body
    assert "orderSha256" in json.loads(body)["reason"]              # Crow's Worker tells the buyer (T-666)
    far = encode_task("dobot_cr3a", "joint_waypoints", "far-001", "fedcba9876543210fedcba9876543210",
                      {"speed_factor": 30, "waypoints": [[25, 0, 0, 0, 0, 0]]})
    code, body = call(cloud, "POST", "/api/crow/quote", {"buyer": "0xb", "scope": scope_of(far)})
    assert code == 422 and b"J1 = 25" in body                       # refused by the LAB's own Python rules
    reason = json.loads(body)["reason"]
    assert reason.startswith("The lab's limits refuse this order: ") and "J1 = 25" in reason and len(reason) <= 200


def test_validate_is_public_and_detailed(cloud, agent):
    code, body = call(cloud, "POST", "/api/validate", {"orderText": ORDER.decode()}, key=None)
    assert code == 200 and json.loads(body)["estimate"]["segments"] == 3


def test_full_job_through_the_cloud(cloud, agent, tmp_path):
    a, lines = agent
    scope = scope_of(ORDER)
    code, body = call(cloud, "POST", "/api/crow/quote", {"buyer": "0x" + "b" * 40, "scope": scope})
    assert code == 200, body
    q = json.loads(body)
    assert q["price"] == {"token": PRICING["token"], "amount": "22000000"} and q["deliverWithinSec"] > 7200
    cid = "0x" + "c1" * 32
    start = {"commitmentId": cid, "quoteId": q["quoteId"], "scope": scope}
    code, body = call(cloud, "POST", "/api/crow/jobs", start, headers={"Idempotency-Key": cid})
    assert code == 200, body
    job_id = json.loads(body)["jobId"]
    assert json.loads(call(cloud, "POST", "/api/crow/jobs", start, headers={"Idempotency-Key": cid})[1])["jobId"] == job_id
    t0 = time.time()
    while time.time() - t0 < 90:
        code, body = call(cloud, "GET", f"/api/crow/jobs/{job_id}/result")
        if code == 200:
            break
        assert code == 202, body
        time.sleep(1)
    else:
        pytest.fail("no result; agent log:\n" + "\n".join(lines))
    doc = json.loads(body)
    assert doc["manifest"]["deal"]["commitment_id"] == cid and doc["order_text"] == ORDER.decode()
    assert doc["full_telemetry"]["url"] == f"https://roaas-dev.example.workers.dev/t/{job_id}.enc"
    code, ciphertext = call(cloud, "GET", f"/t/{job_id}.enc", key=None)
    assert code == 200
    results = verify_delivery(body, expected_order=ORDER, fingerprint=doc["manifest"]["signer"]["pubkey_sha256"],
                              telemetry_ciphertext=ciphertext)
    assert all(r.ok for r in results), [r.line() for r in results if not r.ok]
    assert json.loads(call(cloud, "GET", "/api/status", key=None)[1])["queue"] == 0
    # Crow closes the deal: one last, clear email; the job's timeline ends with it
    for _ in range(80):
        if f"job {job_id} COMPLETED AND PAID: 22 tUSDC" in WRANGLER_LOG["path"].read_text(errors="replace"):
            break
        time.sleep(0.5)
    else:
        pytest.fail("no final email in the Worker's log")
    log = WRANGLER_LOG["path"].read_text(errors="replace")
    assert "Everything went well" in log and "Crow released the payment to the lab" in log
    d = json.loads(lab_call(cloud, "GET", f"/api/lab/jobs/{job_id}")[1])
    assert d["job"]["escrow_state"] == "Released" and d["events"][-1]["state"] == "released"

    if os.environ.get("CROW_REPO"):
        from roaas.robots import get_adapter
        from roaas.settlement import crow_terms as ct
        terms = ct.terms_for(ct.template(get_adapter("dobot_cr3a"), doc["manifest"]["signer"]["pubkey_sha256"],
                                         rehearsal=True), scope)
        (tmp_path / "terms.json").write_text(json.dumps(terms))
        (tmp_path / "delivery.json").write_bytes(body)
        r = subprocess.run(["node", "examples/check-delivery.ts", str(tmp_path / "terms.json"), str(tmp_path / "delivery.json")],
                           cwd=os.environ["CROW_REPO"], capture_output=True, text=True, timeout=120)
        assert r.returncode == 0, r.stdout + r.stderr


def lab_call(base, method, path, body=None):
    return call(base, method, path, body, key=None, headers={"Authorization": f"Bearer {LAB_TOKEN}"})


def test_the_same_ask_gets_the_same_quote(cloud, agent):
    """D37: Crow's seller Worker forgets its inbox at each restart (Q15) and prices each request again. The same ask
    gets the same quote while it is valid: no new row, so it does not count against QUOTES_PER_HOUR."""
    wait_accepting(cloud)
    order = encode_task("dobot_cr3a", "joint_waypoints", "same-ask-001", "5a" * 16,
                        {"speed_factor": 30, "waypoints": [[5, -5, 10, 10, -10, 20]]}, issued_at_utc="2026-12-07T00:00:00Z")
    scope = scope_of(order)
    code, body = call(cloud, "POST", "/api/crow/quote", {"scope": scope})
    assert code == 200, body
    first = json.loads(body)
    code, body = call(cloud, "POST", "/api/crow/quote", {"scope": scope})                 # asked again
    assert code == 200, body
    second = json.loads(body)
    assert second["quoteId"] == first["quoteId"] and second["price"] == first["price"]
    assert second["deliverWithinSec"] == first["deliverWithinSec"] and second["validForSec"] <= first["validForSec"]
    code, body = call(cloud, "POST", "/api/crow/quote", {"buyer": "0xc", "scope": scope})  # another buyer: its own
    assert code == 200 and json.loads(body)["quoteId"] != first["quoteId"]
    other = scope_of(encode_task("dobot_cr3a", "joint_waypoints", "same-ask-002", "5b" * 16,
                                 {"speed_factor": 30, "waypoints": [[5, -5, 10, 10, -10, 20]]},
                                 issued_at_utc="2026-12-07T00:00:00Z"))
    code, body = call(cloud, "POST", "/api/crow/quote", {"scope": other})                  # another order: its own
    assert code == 200 and json.loads(body)["quoteId"] != first["quoteId"]
    assert lab_call(cloud, "POST", "/api/lab/ops/pause", {})[0] == 200                     # paused: no quote, even again
    try:
        assert call(cloud, "POST", "/api/crow/quote", {"scope": scope})[0] == 503
    finally:
        lab_call(cloud, "POST", "/api/lab/ops/resume", {})


def test_operator_pause_and_off_duty(cloud, agent):
    scope = scope_of(ORDER)
    assert lab_call(cloud, "POST", "/api/lab/ops/pause", {})[0] == 200
    code, body, headers = call_headers(cloud, "POST", "/api/crow/quote", {"scope": scope})
    assert code == 503 and b"paused by the operator" in body
    assert headers["Retry-After"] == "900"                          # Crow's Worker asks again later (T-672)
    st = json.loads(lab_call(cloud, "POST", "/api/lab/ops/resume", {})[1])
    assert st["accepting"] and not st["paused"]
    lab_call(cloud, "POST", "/api/lab/ops/close", {})
    code, body = call(cloud, "POST", "/api/crow/quote", {"scope": scope})
    assert code == 503 and b"operator off duty" in body
    assert json.loads(lab_call(cloud, "POST", "/api/lab/ops/open", {})[1])["accepting"]
    assert call(cloud, "POST", "/api/lab/ops/pause", {}, key=None)[0] == 401          # needs the lab token
    r = subprocess.run([sys.executable, "-m", "roaas.cli", "ops", "status", "--cloud", cloud], capture_output=True,
                       text=True, timeout=60, env=dict(os.environ, ROAAS_LAB_TOKEN=LAB_TOKEN, PYTHONPATH=str(REPO / "provider")))
    assert r.returncode == 0 and "ACCEPTING JOBS" in r.stdout, r.stdout + r.stderr


# ------------------------------------------------------------------ price proposals (D30)
TWO_WAYPOINTS = {"speed_factor": 50, "waypoints": [[5, -5, 10, 10, -10, 20], [-5, 5, -10, -10, 10, -20]]}   # list: 22


def proposal_scope(tag, nonce):
    return scope_of(encode_task("dobot_cr3a", "joint_waypoints", f"proposal-{tag}", nonce, TWO_WAYPOINTS,
                                issued_at_utc="2026-12-02T00:00:00Z"))


def link_tokens():
    """The one-time links of the proposal emails so far (logged, not sent, in local tests)."""
    return re.findall(r"/p/([A-Za-z0-9_-]{43})", WRANGLER_LOG["path"].read_text(errors="replace"))


def new_link_token(before):
    """The link of the first proposal email logged after `before` (the log can lag behind the answer)."""
    for _ in range(40):
        found = [t for t in dict.fromkeys(link_tokens()) if t not in before]
        if found:
            return found[0]
        time.sleep(0.25)
    pytest.fail("no new proposal link in the Worker's log")


def form(base, path, fields):
    data = "&".join(f"{k}={v}" for k, v in fields.items()).encode()
    req = urllib.request.Request(base + path, data=data, method="POST",
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def test_quote_options_at_or_above_our_terms_need_no_operator(cloud, agent):
    scope = proposal_scope("list", "11" * 16)
    for opts, price, window in [({"offerPrice": "22000000"}, "22000000", 86400),
                                ({"offerPrice": "30000000"}, "22000000", 86400),    # never above the list price
                                ({"deliverWithinSec": 4 * 86400}, "22000000", 4 * 86400)]:
        code, body = call(cloud, "POST", "/api/crow/quote", {"scope": scope, "options": opts})
        assert code == 200, body
        q = json.loads(body)
        assert q["price"]["amount"] == price and q["deliverWithinSec"] == window, (opts, q)
    for bad in ({"offerPrice": "21.5"}, {"offerPrice": 21000000}, {"deliverWithinSec": 7200},
                {"deliverWithinSec": 15 * 86400}):
        code, body = call(cloud, "POST", "/api/crow/quote", {"scope": scope, "options": bad})
        assert code == 400 and b"options." in body, (bad, body)


def test_a_lower_price_waits_for_the_operator_then_prices_the_quote(cloud, agent):
    scope = proposal_scope("accept", "22" * 16)
    ask = {"scope": scope, "options": {"offerPrice": "21000000", "deliverWithinSec": 4 * 86400}}
    before = set(link_tokens())
    code, body = call(cloud, "POST", "/api/crow/quote", ask)
    assert code == 503, body
    first = json.loads(body)
    assert first["proposal"]["state"] == "pending" and first["statusUrl"].endswith("/api/proposals/" + scope["orderSha256"])
    token = new_link_token(before)
    code, body = call(cloud, "POST", "/api/crow/quote", ask)                 # asked again: the same proposal, no new mail
    assert code == 503 and json.loads(body)["proposal"]["id"] == first["proposal"]["id"]
    time.sleep(2)
    assert set(link_tokens()) == before | {token}
    public = json.loads(call(cloud, "GET", f"/api/proposals/{scope['orderSha256']}", key=None)[1])
    assert [(p["state"], p["offerPrice"]) for p in public["proposals"]] == [("pending", "21000000")]
    assert "token" not in json.dumps(public) and token not in json.dumps(public)

    code, page = call(cloud, "GET", f"/p/{token}", key=None)                 # the email's link only shows the page
    assert code == 200 and b"21 tUSDC" in page and b"22 tUSDC" in page and b"4 days" in page
    assert json.loads(call(cloud, "GET", f"/api/proposals/{scope['orderSha256']}", key=None)[1])["proposals"][0]["state"] == "pending"
    code, page = form(cloud, f"/p/{token}", {"decision": "accept"})
    assert code == 200 and b"Accepted" in page
    code, page = form(cloud, f"/p/{token}", {"decision": "refuse"})       # a second click shows the decision
    assert code == 200 and b"Already accepted" in page
    assert call(cloud, "GET", f"/p/{token}", key=None)[0] == 200

    code, body = call(cloud, "POST", "/api/crow/quote", ask)
    assert code == 200, body
    q = json.loads(body)
    assert q["price"]["amount"] == "21000000" and q["deliverWithinSec"] == 4 * 86400
    # a deal at that price uses the proposal up (paused, so the agent does not run it)
    assert lab_call(cloud, "POST", "/api/lab/ops/pause", {})[0] == 200
    try:
        cid = "0x" + "d2" * 32
        code, body = call(cloud, "POST", "/api/crow/jobs", {"commitmentId": cid, "quoteId": q["quoteId"], "scope": scope},
                          headers={"Idempotency-Key": cid})
        assert code == 200, body
        job_id = json.loads(body)["jobId"]
        assert lab_call(cloud, "POST", f"/api/lab/jobs/{job_id}/decline", {"reason": "test"})[0] == 200
    finally:
        lab_call(cloud, "POST", "/api/lab/ops/resume", {})
    code, body = call(cloud, "POST", "/api/crow/quote", ask)
    assert code == 409 and b"already used" in body


def test_the_operator_can_refuse_from_the_lab_pc(cloud, agent):
    scope = proposal_scope("refuse", "33" * 16)
    ask = {"scope": scope, "options": {"offerPrice": "1000000"}}
    before = set(link_tokens())
    assert call(cloud, "POST", "/api/crow/quote", ask)[0] == 503
    token = new_link_token(before)
    pid = next(p["id"] for p in json.loads(lab_call(cloud, "GET", "/api/lab/proposals")[1])
               if p["orderSha256"] == scope["orderSha256"])
    assert call(cloud, "GET", "/api/lab/proposals", key=None)[0] == 401
    r = subprocess.run([sys.executable, "-m", "roaas.cli", "ops", "refuse", pid, "--cloud", cloud], capture_output=True,
                       text=True, timeout=60, env=dict(os.environ, ROAAS_LAB_TOKEN=LAB_TOKEN, PYTHONPATH=str(REPO / "provider")))
    assert r.returncode == 0 and "refused" in r.stdout, r.stdout + r.stderr
    code, body = call(cloud, "POST", "/api/crow/quote", ask)
    assert code == 409 and b"refused" in body
    code, page = call(cloud, "GET", f"/p/{token}", key=None)               # the link shows the decision
    assert code == 200 and b"Already refused" in page
    r = subprocess.run([sys.executable, "-m", "roaas.cli", "ops", "proposals", "--cloud", cloud], capture_output=True,
                       text=True, timeout=60, env=dict(os.environ, ROAAS_LAB_TOKEN=LAB_TOKEN, PYTHONPATH=str(REPO / "provider")))
    assert r.returncode == 0 and f"{pid}  refused   1 tUSDC for 22 tUSDC" in r.stdout, r.stdout


def test_the_agent_window_shows_each_order_check(cloud, agent):
    a, lines = agent
    scope = proposal_scope("window", "55" * 16)
    assert call(cloud, "POST", "/api/crow/quote", {"scope": scope})[0] == 200
    assert any("order check" in l and "proposal-window, joint_waypoints, 2 waypoints, speed 50%: OK" in l for l in lines), lines[-5:]


def test_test_email_says_why_nothing_was_sent(cloud, agent):
    code, body = lab_call(cloud, "POST", "/api/lab/test-email", {})
    assert code == 502 and json.loads(body)["answer"] == "RESEND_API_KEY is not set", body
    assert call(cloud, "POST", "/api/lab/test-email", {}, key=None)[0] == 401
    r = subprocess.run([sys.executable, "-m", "roaas.cli", "ops", "test-email", "--cloud", cloud], capture_output=True,
                       text=True, timeout=60, env=dict(os.environ, ROAAS_LAB_TOKEN=LAB_TOKEN, PYTHONPATH=str(REPO / "provider")))
    assert r.returncode != 0 and "email NOT sent" in r.stderr and "RESEND_API_KEY is not set" in r.stderr, r.stderr


def test_a_shorter_window_also_waits_for_the_operator(cloud, agent):
    scope = proposal_scope("short", "44" * 16)
    code, body = call(cloud, "POST", "/api/crow/quote", {"scope": scope, "options": {"deliverWithinSec": 3 * 3600}})
    assert code == 503 and json.loads(body)["proposal"]["offerPrice"] == "22000000"


# ------------------------------------------------------------------------------------------------ approval by email (D35)
def logged_link(kind, after=0):
    """The newest /<kind>/<token> link in the Worker's log after offset `after` (emails are logged in local tests)."""
    for _ in range(60):
        found = re.findall(rf"/{kind}/([A-Za-z0-9_-]{{43}})", WRANGLER_LOG["path"].read_text(errors="replace")[after:])
        if found:
            return found[-1]
        time.sleep(0.5)
    pytest.fail(f"no /{kind}/ link in the Worker's log")


def wait_accepting(cloud, seconds=40):
    """Earlier tests connect as the agent themselves; the real agent reconnects within seconds."""
    t0 = time.time()
    while time.time() - t0 < seconds:
        if json.loads(call(cloud, "GET", "/api/status", key=None)[1]).get("accepting"):
            return
        time.sleep(0.5)
    pytest.fail("the agent did not come back")


def test_a_request_from_crows_inbox_is_approved_from_the_email(cloud, agent, seller):
    wait_accepting(cloud)
    scope = proposal_scope("inbox", "44" * 16)
    rid = "0x" + "a1" * 32
    expires = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3600))
    seller.items.append({"requestId": rid, "status": "pending", "buyer": "0x" + "BB" * 20, "scope": scope,
                         "proposed": {"token": PRICING["token"], "amount": "21000000"},
                         "catalogue": {"token": PRICING["token"], "amount": "22000000"},
                         "receivedAt": expires, "expiresAt": expires})
    log_at = len(WRANGLER_LOG["path"].read_text(errors="replace"))
    code, body = call(cloud, "POST", "/api/crow/quote", {"scope": scope})     # the seller Worker prices it first
    assert code == 200, body
    quote = json.loads(body)
    token = logged_link("r", log_at)                                         # read within seconds, then emailed
    rows = json.loads(lab_call(cloud, "GET", "/api/lab/inbox")[1])
    assert [(r["id"], r["state"], r["proposed"], r["buyer"]) for r in rows] == [(rid, "pending", "21000000", "0x" + "bb" * 20)]
    code, page = call(cloud, "GET", f"/r/{token}", key=None)                 # the link only shows the page
    assert code == 200 and b"21 tUSDC" in page and b"22 tUSDC" in page and b"Approve" in page and seller.calls == []
    code, page = form(cloud, f"/r/{token}", {"decision": "approve"})
    assert code == 200 and b"Approved" in page and b"0x" + b"c5" * 32 in page, page
    assert [(c[0], c[1]) for c in seller.calls] == [(rid, "approve")] and "by email" in seller.calls[0][2]["by"]
    code, page = form(cloud, f"/r/{token}", {"decision": "decline"})      # a second click: the outcome, nothing sent
    assert code == 200 and b"Approved by email" in page and len(seller.calls) == 1
    code, page = call(cloud, "GET", f"/r/{token}", key=None)
    assert code == 200 and b"Approved by email" in page
    row = json.loads(lab_call(cloud, "GET", "/api/lab/inbox")[1])[0]
    assert (row["state"], row["via"], row["commitmentId"]) == ("approved", "by email", "0x" + "c5" * 32)

    # The buyer funds that offer: the job arrives already approved (paused, so the simulator agent does not run it).
    assert lab_call(cloud, "POST", "/api/lab/ops/pause", {})[0] == 200
    try:
        cid = "0x" + "c5" * 32
        code, body = call(cloud, "POST", "/api/crow/jobs", {"commitmentId": cid, "quoteId": quote["quoteId"], "scope": scope},
                          headers={"Idempotency-Key": cid})
        assert code == 200, body
        job_id = json.loads(body)["jobId"]
        jobs = {j["id"]: j for j in json.loads(lab_call(cloud, "GET", "/api/lab/jobs")[1])}
        assert jobs[job_id]["approved_by"] == "proposal approved by email"
        d = json.loads(lab_call(cloud, "GET", f"/api/lab/jobs/{job_id}")[1])                  # roaas ops job
        assert d["job"]["approved_by"] == "proposal approved by email" and d["job"]["quotedPrice"] == "22000000"
        assert d["request"]["id"] == rid and d["request"]["via"] == "by email" and d["events"][0]["state"] == "started"
        assert "approve_token_hash" not in d["job"] and "orderText" not in json.dumps(d)
        assert json.loads(lab_call(cloud, "GET", "/api/lab/jobs/last")[1])["job"]["id"] == job_id
        t0 = time.time()                                                     # the email's log line can lag behind
        while "You approved its proposal (by email" not in WRANGLER_LOG["path"].read_text(errors="replace") \
                and time.time() - t0 < 15:
            time.sleep(0.25)
        assert "You approved its proposal (by email" in WRANGLER_LOG["path"].read_text(errors="replace")
        assert lab_call(cloud, "POST", f"/api/lab/jobs/{job_id}/decline", {"reason": "test"})[0] == 200
    finally:
        lab_call(cloud, "POST", "/api/lab/ops/resume", {})


def test_a_declined_request_and_a_job_approved_from_the_lab_pc(cloud, agent, seller):
    wait_accepting(cloud)
    scope = proposal_scope("inbox-decline", "55" * 16)
    rid = "0x" + "a2" * 32
    expires = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3600))
    seller.items.append({"requestId": rid, "status": "pending", "buyer": "0x" + "cc" * 20, "scope": scope,
                         "proposed": {"token": PRICING["token"], "amount": "22000000"},
                         "catalogue": {"token": PRICING["token"], "amount": "22000000"},
                         "receivedAt": expires, "expiresAt": expires})
    log_at = len(WRANGLER_LOG["path"].read_text(errors="replace"))
    code, body = call(cloud, "POST", "/api/crow/quote", {"scope": scope})
    assert code == 200, body
    logged_link("r", log_at)
    code, body = lab_call(cloud, "POST", f"/api/lab/inbox/{rid}/decline", {})
    assert code == 200 and json.loads(body)["state"] == "declined", body
    assert seller.calls[-1][:2] == (rid, "decline")
    assert lab_call(cloud, "POST", f"/api/lab/inbox/{rid}/approve", {})[0] == 409

    # A funded job nobody approved yet (a direct quote): `roaas ops approve <job>` approves it.
    quote = json.loads(call(cloud, "POST", "/api/crow/quote", {"scope": scope})[1])        # a paused lab quotes nothing
    assert lab_call(cloud, "POST", "/api/lab/ops/pause", {})[0] == 200
    try:
        cid = "0x" + "d5" * 32
        job_id = json.loads(call(cloud, "POST", "/api/crow/jobs", {"commitmentId": cid, "quoteId": quote["quoteId"],
                                                                   "scope": scope}, headers={"Idempotency-Key": cid})[1])["jobId"]
        jobs = {j["id"]: j for j in json.loads(lab_call(cloud, "GET", "/api/lab/jobs")[1])}
        assert jobs[job_id]["approved_by"] is None
        code, body = lab_call(cloud, "POST", f"/api/lab/jobs/{job_id}/approve", {})
        assert code == 200 and json.loads(body) == {"ok": True, "pushed": False}, body       # paused: not sent yet
        jobs = {j["id"]: j for j in json.loads(lab_call(cloud, "GET", "/api/lab/jobs")[1])}
        assert jobs[job_id]["approved_by"] == "roaas ops"
        assert lab_call(cloud, "POST", f"/api/lab/jobs/{job_id}/decline", {"reason": "test"})[0] == 200
    finally:
        lab_call(cloud, "POST", "/api/lab/ops/resume", {})


def test_lab_offline_means_no_quotes_and_jobs_wait(cloud, agent):
    a, _ = agent
    order2 = encode_task("dobot_cr3a", "joint_waypoints", "cloud-e2e-002", "abcdefabcdefabcdefabcdefabcdef01",
                         {"speed_factor": 100, "waypoints": [[3, -3, 6, 6, -6, 12]]})
    scope2 = scope_of(order2)
    code, body = call(cloud, "POST", "/api/crow/quote", {"scope": scope2})
    assert code == 200, body
    quote2 = json.loads(body)["quoteId"]
    a.stop.set()
    t0 = time.time()
    while time.time() - t0 < 15 and json.loads(call(cloud, "GET", "/api/status", key=None)[1])["online"]:
        time.sleep(0.5)
    code, body, headers = call_headers(cloud, "POST", "/api/crow/quote", {"buyer": "0xb", "scope": scope_of(ORDER)})
    assert code == 503 and b"not available" in body
    assert headers["Retry-After"] == "900" and "reason" in json.loads(body)
    # a deal funded while the lab is away waits; the operator can decline it, or ask for it again
    cid = "0x" + "d2" * 32
    code, body = call(cloud, "POST", "/api/crow/jobs", {"commitmentId": cid, "quoteId": quote2, "scope": scope2})
    assert code == 200, body
    job = json.loads(body)["jobId"]
    assert lab_call(cloud, "POST", f"/api/lab/jobs/{job}/decline", {"reason": "robot under maintenance"})[0] == 200
    assert {j["id"]: j["state"] for j in json.loads(lab_call(cloud, "GET", "/api/lab/jobs")[1])}[job] == "declined"
    code, body = lab_call(cloud, "POST", f"/api/lab/jobs/{job}/retry", {})
    assert code == 200 and json.loads(body)["pushed"] is False                       # nobody connected
    assert {j["id"]: j["state"] for j in json.loads(lab_call(cloud, "GET", "/api/lab/jobs")[1])}[job] == "started"
    assert call(cloud, "GET", f"/api/crow/jobs/{job}/result")[0] == 202


def test_a_run_cut_by_a_crash_fails_and_is_never_resent(cloud, agent):
    """After the previous test the real agent is gone and one job waits ('started'). A stand-in agent drives it to
    'running', then disconnects as a crash would. Reconnecting with that job in hand keeps it; a fresh agent (a
    restart) turns it into 'failed' and is not sent it again; only `roaas ops retry` sends it."""
    from websockets.sync.client import connect
    jobs = lambda: {j["commitment_id"]: j for j in json.loads(lab_call(cloud, "GET", "/api/lab/jobs")[1])}  # noqa: E731
    jid = jobs()["0x" + "d2" * 32]["id"]
    ws_url = cloud.replace("http://", "ws://") + "/api/lab/ws"
    auth = {"Authorization": f"Bearer {LAB_TOKEN}"}
    status = {"robot": "dobot_cr3a", "ready": True, "on_duty": True, "busy": False, "job_id": None}

    def pushed(ws, seconds=2.0):
        got, t0 = [], time.time()
        while time.time() - t0 < seconds:
            try:
                m = json.loads(ws.recv(timeout=0.3))
            except TimeoutError:
                continue
            if m.get("type") == "job":
                got.append(m["job"]["id"])
        return got

    with connect(ws_url, additional_headers=auth) as ws:
        ws.send(json.dumps({"type": "hello", "status": status}))
        assert jid in pushed(ws)                                   # never approved: sent again on connect
        for st in ("claimed", "awaiting_approval", "running"):
            ws.send(json.dumps({"type": "job_event", "job_id": jid, "state": st}))
        time.sleep(0.5)
        assert jobs()["0x" + "d2" * 32]["state"] == "running"
    with connect(ws_url, additional_headers=auth) as ws:           # same agent, connection blip mid-run
        ws.send(json.dumps({"type": "hello", "status": dict(status, busy=True, job_id=jid)}))
        assert jid not in pushed(ws)
        assert jobs()["0x" + "d2" * 32]["state"] == "running"
    with connect(ws_url, additional_headers=auth) as ws:           # a restarted agent: nothing in hand
        ws.send(json.dumps({"type": "hello", "status": status}))
        assert jid not in pushed(ws)
        j = jobs()["0x" + "d2" * 32]
        assert j["state"] == "failed" and j["detail"].startswith("interrupted"), j
        code, body = lab_call(cloud, "POST", f"/api/lab/jobs/{jid}/retry", {})
        assert code == 200 and json.loads(body)["pushed"] is True
        assert jid in pushed(ws)                                   # only the operator's retry sends it again


def _job_ids(ws, seconds=2.0, answer_validate=False):
    """Job ids the cloud sends to a stand-in agent within `seconds`; optionally answers the lab's quote checks."""
    got, t0 = [], time.time()
    while time.time() - t0 < seconds:
        try:
            m = json.loads(ws.recv(timeout=0.3))
        except TimeoutError:
            continue
        if m.get("type") == "job":
            got.append(m["job"]["id"])
        elif m.get("type") == "validate" and answer_validate:
            ws.send(json.dumps({"type": "validate_result", "id": m["id"], "ok": True, "errors": [], "warnings": [],
                                "estimate": {"motion_s": 2, "motion_upper_s": 4, "recording_upper_s": 20, "segments": 2}}))
    return got


def test_paid_jobs_wait_while_paused_and_start_on_resume(cloud, agent):
    """D27: in automatic mode the pause keeps the arm still, so a job funded meanwhile is not sent until resume."""
    from websockets.sync.client import connect
    ws_url = cloud.replace("http://", "ws://") + "/api/lab/ws"
    status = {"robot": "dobot_cr3a", "ready": True, "on_duty": True, "busy": False, "job_id": None}
    order3 = encode_task("dobot_cr3a", "joint_waypoints", "cloud-e2e-003", "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
                         {"speed_factor": 50, "waypoints": [[2, -2, 4, 4, -4, 8]]})
    scope3 = scope_of(order3)
    with connect(ws_url, additional_headers={"Authorization": f"Bearer {LAB_TOKEN}"}) as ws:
        ws.send(json.dumps({"type": "hello", "status": status}))
        _job_ids(ws, 1.0)
        out = {}
        th = threading.Thread(target=lambda: out.update(q=call(cloud, "POST", "/api/crow/quote", {"scope": scope3})))
        th.start()
        _job_ids(ws, 4.0, answer_validate=True)
        th.join(10)
        code, body = out["q"]
        assert code == 200, body
        assert lab_call(cloud, "POST", "/api/lab/ops/pause", {})[0] == 200
        cid = "0x" + "e3" * 32
        code, body = call(cloud, "POST", "/api/crow/jobs", {"commitmentId": cid, "quoteId": json.loads(body)["quoteId"],
                                                           "scope": scope3}, headers={"Idempotency-Key": cid})
        assert code == 200, body
        jid = json.loads(body)["jobId"]
        assert jid not in _job_ids(ws)                                  # paused: the job waits in the cloud
        assert lab_call(cloud, "POST", "/api/lab/ops/resume", {})[0] == 200
        assert jid in _job_ids(ws)                                      # resumed: sent to the lab
        assert lab_call(cloud, "POST", "/api/lab/ops/close", {})[0] == 200
        ws.send(json.dumps({"type": "hello", "status": status, "fresh": False}))     # the agent reconnects
        assert jid not in _job_ids(ws)                                  # still off duty: a reconnect does not reopen
        st = json.loads(call(cloud, "GET", "/api/status", key=None)[1])
        assert st["on_duty"] is False, st
        assert lab_call(cloud, "POST", "/api/lab/ops/open", {})[0] == 200


def test_signed_policy_is_stored_and_passed_on(cloud, agent, tmp_path):
    """D28, D29: the administrator publishes a signed policy, from a policy file as the administration workflow does;
    the cloud keeps it, refuses older versions, other robots and the lab's token, and hands it to the lab agent."""
    from roaas.core import policy as P
    from websockets.sync.client import connect
    key = tmp_path / "admin.pem"
    P.keygen(key)
    priv = P.load_private(key)
    (tmp_path / "admin.pem.pub").write_text(P.public_line(priv.public_key()))
    env = dict(os.environ, ROAAS_ADMIN_TOKEN=ADMIN_TOKEN, ADMIN_POLICY_KEY=key.read_text(),
               PYTHONPATH=str(REPO / "provider"))

    def policy(*args, token=ADMIN_TOKEN):
        return subprocess.run([sys.executable, "-m", "roaas.cli", "policy", *args],
                              capture_output=True, text=True, timeout=60, env=dict(env, ROAAS_ADMIN_TOKEN=token))
    assert "no policy in the cloud yet" in policy("show", "--cloud", cloud).stdout
    spec = tmp_path / "dobot_cr3a.json"
    spec.write_text(json.dumps({"cloud": cloud, "robot": "dobot_cr3a", "note": "test",
                                "auto": {"buyers": ["0x" + "ab" * 20], "max_speed": 75, "jobs_per_day": 10, "warning_s": 10}}))
    r = policy("set", "--from", str(spec), "--key-env", "ADMIN_POLICY_KEY", "--token-env", "ROAAS_ADMIN_TOKEN",
               token=LAB_TOKEN)
    assert r.returncode != 0 and "401" in r.stderr, r.stdout + r.stderr                    # the lab token cannot
    r = policy("set", "--from", str(spec), "--key-env", "ADMIN_POLICY_KEY", "--if-changed")
    assert r.returncode == 0 and "published policy v1" in r.stdout, r.stdout + r.stderr
    r = policy("set", "--from", str(spec), "--key-env", "ADMIN_POLICY_KEY", "--if-changed")
    assert "unchanged (v1 in the cloud)" in r.stdout, r.stdout + r.stderr                 # no new version for nothing
    spec.write_text(spec.read_text().replace('"max_speed": 75', '"max_speed": 50'))
    r = policy("set", "--from", str(spec), "--key-env", "ADMIN_POLICY_KEY", "--if-changed")
    assert "published policy v2" in r.stdout and "speed up to 50%" in r.stdout, r.stdout + r.stderr
    r = policy("show", "--cloud", cloud, "--policy-key", str(tmp_path / "admin.pem.pub"), token=LAB_TOKEN)
    assert "v2" in r.stdout and "signature: VALID" in r.stdout, r.stdout + r.stderr       # the lab may read it
    admin = {"Authorization": f"Bearer {ADMIN_TOKEN}"}
    old = P.sign(P.make("dobot_cr3a", 1, buyers=[], max_speed=100, jobs_per_day=10, warning_s=0), priv)
    assert call(cloud, "PUT", "/api/lab/policy", old, key=None, headers=admin)[0] == 409   # no going back
    other = P.sign(P.make("another_robot", 9, buyers=[], max_speed=10, jobs_per_day=1, warning_s=0), priv)
    assert call(cloud, "PUT", "/api/lab/policy", other, key=None, headers=admin)[0] == 400
    newer = P.sign(P.make("dobot_cr3a", 3, buyers=[], max_speed=10, jobs_per_day=1, warning_s=0), priv)
    assert lab_call(cloud, "PUT", "/api/lab/policy", newer)[0] == 401                      # the lab token cannot publish
    assert call(cloud, "GET", "/api/lab/policy", key=None)[0] == 401                        # no token, no read
    ws_url = cloud.replace("http://", "ws://") + "/api/lab/ws"
    with connect(ws_url, additional_headers={"Authorization": f"Bearer {LAB_TOKEN}"}) as ws:
        ws.send(json.dumps({"type": "hello", "fresh": False,
                            "status": {"robot": "dobot_cr3a", "ready": True, "on_duty": True, "busy": False}}))
        got, t0 = None, time.time()
        while time.time() - t0 < 3 and got is None:
            try:
                m = json.loads(ws.recv(timeout=0.3))
            except TimeoutError:
                continue
            if m.get("type") == "policy":
                got = m["signed"]
    assert got is not None and P.verify(got, priv.public_key(), robot="dobot_cr3a")["version"] == 2
