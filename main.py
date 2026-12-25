"""Concurrency and resilience playground with isolated, in-memory scenarios."""
from __future__ import annotations

import asyncio
import json
import math
import os
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

ROOT = Path(__file__).parent
FRONTEND_DIST = ROOT / "frontend" / "dist"
DB_PATH = Path(os.getenv("RESILIENCE_DB_PATH", str(ROOT / "data" / "resilience_lab.sqlite3")))
DB_LOCK = threading.Lock()
app = FastAPI(title="Resilience Lab", version="2.0.0")
if (FRONTEND_DIST / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=FRONTEND_DIST / "assets"), name="assets")


@app.get("/")
def home():
    entry = FRONTEND_DIST / "resilience-lab.html"
    if entry.is_file():
        return FileResponse(entry)
    return {"message": "Start the Vite development server in frontend/ or build the frontend first."}


@app.get("/api/health")
def health():
    return {"status": "ok", "service": "resilience-lab", "mode": "isolated-simulation"}


class Experiment(BaseModel):
    clients: int = Field(default=50, ge=10, le=100)
    capacity: int = Field(default=35, ge=1, le=100)
    base_latency_ms: int = Field(default=30, ge=0, le=1000)
    chaos_delay_ms: int = Field(default=350, ge=0, le=3000)
    inject_429: bool = False
    rate_limit_enabled: bool = True
    rate_limit: int = Field(default=70, ge=1, le=100)
    burst_capacity: int = Field(default=40, ge=1, le=100)
    auto_retry_enabled: bool = True
    max_retries: int = Field(default=2, ge=0, le=5)
    base_backoff_ms: int = Field(default=100, ge=25, le=2000)
    max_backoff_ms: int = Field(default=1200, ge=50, le=5000)
    timeout_ms: int = Field(default=500, ge=100, le=5000)
    idempotency_enabled: bool = True
    duplicate_percent: int = Field(default=10, ge=0, le=50)
    optimistic_lock: bool = True
    graceful_degradation: bool = True
    heavy_slots: int = Field(default=8, ge=1, le=50)


@app.on_event("startup")
def initialize_database():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(DB_PATH, timeout=10) as connection:
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=NORMAL")
        connection.execute("""CREATE TABLE IF NOT EXISTS experiment_runs (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            params_json TEXT NOT NULL,
            result_json TEXT NOT NULL
        )""")
        connection.execute("CREATE INDEX IF NOT EXISTS idx_experiment_runs_session_time ON experiment_runs(session_id, created_at DESC)")


class TokenBucket:
    """One in-memory token bucket per experiment, measured with a monotonic clock."""
    def __init__(self, capacity: int, refill_per_second: int):
        self.capacity = float(capacity)
        self.refill_per_second = float(refill_per_second)
        self.tokens = float(capacity)
        self.updated_at = time.perf_counter()
        self.lock = asyncio.Lock()

    async def consume(self) -> tuple[bool, int]:
        async with self.lock:
            now = time.perf_counter()
            self.tokens = min(self.capacity, self.tokens + (now - self.updated_at) * self.refill_per_second)
            self.updated_at = now
            if self.tokens < 1:
                return False, math.ceil((1 - self.tokens) / self.refill_per_second * 1000)
            self.tokens -= 1
            return True, 0


def persist_run(session_id: str, params: dict, result: dict) -> tuple[str, str]:
    run_id = str(uuid.uuid4())
    created_at = datetime.now(timezone.utc).isoformat()
    with DB_LOCK, sqlite3.connect(DB_PATH, timeout=10) as connection:
        connection.execute("PRAGMA synchronous=NORMAL")
        connection.execute(
            "INSERT INTO experiment_runs(id, session_id, created_at, params_json, result_json) VALUES (?, ?, ?, ?, ?)",
            (run_id, session_id, created_at, json.dumps(params), json.dumps(result)),
        )
        connection.execute("DELETE FROM experiment_runs WHERE id NOT IN (SELECT id FROM experiment_runs ORDER BY created_at DESC LIMIT 5000)")
    return run_id, created_at


def validate_session(session_id: str) -> str:
    if not 16 <= len(session_id) <= 64:
        raise HTTPException(status_code=400, detail="Invalid lab session identifier")
    return session_id


@app.get("/api/experiments/history")
def experiment_history(
    session_id: str = Header(alias="X-Lab-Session"),
    limit: int = Query(default=30, ge=1, le=30),
):
    session_id = validate_session(session_id)
    with sqlite3.connect(DB_PATH, timeout=10) as connection:
        connection.row_factory = sqlite3.Row
        rows = connection.execute(
            "SELECT id, created_at, params_json, result_json FROM experiment_runs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
            (session_id, limit),
        ).fetchall()
    return {"runs": [{"id": row["id"], "createdAt": row["created_at"],
                      "params": json.loads(row["params_json"]), "result": json.loads(row["result_json"])} for row in rows]}


@app.delete("/api/experiments/history")
def clear_experiment_history(session_id: str = Header(alias="X-Lab-Session")):
    session_id = validate_session(session_id)
    with DB_LOCK, sqlite3.connect(DB_PATH, timeout=10) as connection:
        connection.execute("DELETE FROM experiment_runs WHERE session_id = ?", (session_id,))
    return {"deleted": True}


def percentile95(values: list[float]) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    return ordered[max(0, math.ceil(len(ordered) * .95) - 1)]


@app.post("/api/experiments/run")
async def run_experiment(req: Experiment, session_id: str = Header(alias="X-Lab-Session")):
    """Run concurrent virtual clients against one atomic in-memory reservation pool."""
    session_id = validate_session(session_id)
    started = time.perf_counter()
    state_lock = asyncio.Lock()
    idem_lock = asyncio.Lock()
    token_bucket = TokenBucket(req.burst_capacity, req.rate_limit)
    remaining, version, active_heavy = req.capacity, 0, 0
    counters = {"success": 0, "conflict": 0, "rate_limited": 0, "chaos_429": 0,
                "degraded": 0, "backoff_retries": 0, "optimistic_retries": 0, "optimistic_conflicts": 0,
                "duplicate_hits": 0, "heavy_processed": 0}
    results: dict[str, dict] = {}
    inflight: dict[str, asyncio.Future] = {}
    completed: list[dict] = []
    retry_log: list[dict] = []
    base_clients = max(1, req.clients - round(req.clients * req.duplicate_percent / 100))

    def key_for(client_id: int) -> str:
        if not req.idempotency_enabled:
            return f"request-{client_id}"
        # The tail of the burst replays keys from the head, just like client retries.
        return f"booking-{client_id if client_id < base_clients else client_id - base_clients}"

    async def reserve(client_id: int, key: str, attempt_index: int) -> dict:
        nonlocal remaining, version, active_heavy
        started_at = time.perf_counter()
        if req.rate_limit_enabled:
            allowed, retry_after_ms = await token_bucket.consume()
            if not allowed:
                counters["rate_limited"] += 1
                return {"status": "429", "reason": "rate_limit", "retry_after_ms": retry_after_ms,
                        "elapsed_ms": (time.perf_counter() - started_at) * 1000}

        if attempt_index == 0 and req.chaos_delay_ms and req.inject_429 and client_id % 6 == 0:
            await asyncio.sleep(req.chaos_delay_ms / 1000)
            if (time.perf_counter() - started_at) * 1000 + req.base_latency_ms > req.timeout_ms:
                return {"status": "504", "reason": "slow_timeout", "elapsed_ms": (time.perf_counter() - started_at) * 1000}
        if attempt_index == 0 and req.inject_429 and client_id % 5 == 0:
            counters["chaos_429"] += 1
            return {"status": "429", "reason": "chaos", "retry_after_ms": req.base_backoff_ms,
                    "elapsed_ms": (time.perf_counter() - started_at) * 1000}

        async with state_lock:
            saturated = active_heavy >= req.heavy_slots
            if req.graceful_degradation and saturated:
                counters["degraded"] += 1
                return {"status": "accepted", "elapsed_ms": (time.perf_counter() - started_at) * 1000}
            active_heavy += 1

        try:
            if req.base_latency_ms:
                await asyncio.sleep(req.base_latency_ms / 1000)
            if (time.perf_counter() - started_at) * 1000 > req.timeout_ms:
                return {"status": "504", "reason": "slow_timeout", "elapsed_ms": (time.perf_counter() - started_at) * 1000}

            if not req.optimistic_lock:
                async with state_lock:
                    if remaining <= 0:
                        counters["conflict"] += 1
                        return {"status": "409", "reason": "capacity", "elapsed_ms": (time.perf_counter() - started_at) * 1000}
                    remaining -= 1
                    version += 1
                    counters["success"] += 1
                    counters["heavy_processed"] += 1
                return {"status": "200", "elapsed_ms": (time.perf_counter() - started_at) * 1000}

            for attempt in range(3):
                async with state_lock:
                    observed_version, observed_remaining = version, remaining
                if observed_remaining <= 0:
                    counters["conflict"] += 1
                    return {"status": "409", "reason": "capacity", "elapsed_ms": (time.perf_counter() - started_at) * 1000}
                # Yield between read and compare-and-swap so concurrent writers race.
                await asyncio.sleep(0)
                async with state_lock:
                    if version == observed_version and remaining > 0:
                        remaining -= 1
                        version += 1
                        counters["success"] += 1
                        counters["heavy_processed"] += 1
                        return {"status": "200", "elapsed_ms": (time.perf_counter() - started_at) * 1000}
                counters["optimistic_conflicts"] += 1
                if attempt < 2:
                    counters["optimistic_retries"] += 1
                    await asyncio.sleep(.001 * (attempt + 1))
            counters["conflict"] += 1
            return {"status": "409", "reason": "optimistic_conflict", "elapsed_ms": (time.perf_counter() - started_at) * 1000}
        finally:
            async with state_lock:
                active_heavy -= 1

    async def reserve_with_backoff(client_id: int, key: str) -> dict:
        total_started = time.perf_counter()
        retries_for_request = 0
        event_indexes: list[int] = []
        while True:
            outcome = await reserve(client_id, key, retries_for_request)
            retryable = outcome["status"] in ("429", "504")
            if not req.auto_retry_enabled or not retryable or retries_for_request >= req.max_retries:
                result_name = "recovered" if outcome["status"] in ("200", "202") else ("exhausted" if retryable else "stopped")
                for index in event_indexes:
                    retry_log[index]["result"] = result_name
                    retry_log[index]["final_status"] = outcome["status"]
                return {**outcome, "elapsed_ms": (time.perf_counter() - total_started) * 1000,
                        "retry_count": retries_for_request}

            exponential = min(req.max_backoff_ms, req.base_backoff_ms * (2 ** retries_for_request))
            jitter_percent = ((client_id * 37 + retries_for_request * 19) % 31) / 100
            wait_ms = min(req.max_backoff_ms, round(exponential * (1 + jitter_percent)))
            wait_ms = max(wait_ms, int(outcome.get("retry_after_ms", 0)))
            retry_log.append({"client_id": client_id + 1, "attempt": retries_for_request + 1,
                              "trigger": outcome["reason"], "status": outcome["status"],
                              "retry_after_ms": int(outcome.get("retry_after_ms", 0)),
                              "attempt_latency_ms": round(outcome["elapsed_ms"], 1),
                              "at_ms": round((time.perf_counter() - started) * 1000, 1),
                              "backoff_ms": wait_ms, "result": "waiting", "final_status": ""})
            event_indexes.append(len(retry_log) - 1)
            counters["backoff_retries"] += 1
            retries_for_request += 1
            await asyncio.sleep(wait_ms / 1000)

    async def client(client_id: int):
        # A short ramp makes the time-series useful while requests still overlap heavily.
        await asyncio.sleep(client_id * .004)
        key = key_for(client_id)
        owner = False
        async with idem_lock:
            if req.idempotency_enabled and key in results:
                counters["duplicate_hits"] += 1
                outcome = results[key]
            elif req.idempotency_enabled and key in inflight:
                wait_for = inflight[key]
                outcome = None
            else:
                wait_for = None
                if req.idempotency_enabled:
                    inflight[key] = asyncio.get_running_loop().create_future()
                owner = True
                outcome = None
        if outcome is None and not owner:
            outcome = await wait_for
            counters["duplicate_hits"] += 1
        elif owner:
            outcome = await reserve_with_backoff(client_id, key)
            if req.idempotency_enabled:
                async with idem_lock:
                    results[key] = outcome
                    inflight.pop(key).set_result(outcome)
        completed.append({**outcome, "client": client_id, "at_ms": (time.perf_counter() - started) * 1000})

    await asyncio.gather(*(client(i) for i in range(req.clients)))
    elapsed_ms = (time.perf_counter() - started) * 1000
    errors = sum(x["status"] in ("409", "429", "504") for x in completed)
    attempts = len(completed) + counters["backoff_retries"]
    attempt_errors = errors + len(retry_log)
    response_conflicts = sum(x["status"] == "409" for x in completed)
    response_rate_limited = sum(x.get("reason") == "rate_limit" for x in completed)
    response_chaos_429 = sum(x.get("reason") == "chaos" for x in completed)
    latencies = [x["elapsed_ms"] for x in completed]
    # 100 ms buckets make tail latency and error bursts visible on the client chart.
    bucket_width = 100
    observations = [{"at_ms": x["at_ms"], "latency_ms": x["elapsed_ms"],
                     "error": x["status"] in ("409", "429", "504")} for x in completed]
    observations.extend({"at_ms": x["at_ms"], "latency_ms": x["attempt_latency_ms"], "error": True} for x in retry_log)
    max_bucket = max((int(x["at_ms"] // bucket_width) for x in observations), default=0)
    timeline = []
    for bucket_index in range(max_bucket + 1):
        items = [x for x in observations if int(x["at_ms"] // bucket_width) == bucket_index]
        if not items:
            continue
        bucket_errors = sum(x["error"] for x in items)
        timeline.append({"t_ms": bucket_index * bucket_width, "requests": len(items),
                         "p95_ms": round(percentile95([x["latency_ms"] for x in items]), 1),
                         "error_rate": round(bucket_errors / len(items) * 100, 1)})
    result = {"clients": req.clients, "capacity": req.capacity, "remaining": remaining,
            "success": counters["success"], "conflict": response_conflicts,
            "rate_limited": response_rate_limited, "chaos_429": response_chaos_429,
            "degraded_accepted": sum(x["status"] == "accepted" for x in completed), "heavy_processed": counters["heavy_processed"],
            "duplicate_hits": counters["duplicate_hits"], "retries": counters["backoff_retries"],
            "optimistic_retries": counters["optimistic_retries"], "retry_log": retry_log,
            "optimistic_conflicts": counters["optimistic_conflicts"],
            "attempt_error_rate": round(attempt_errors / attempts * 100, 1) if attempts else 0.0,
            "p95_ms": round(percentile95(latencies), 1), "error_rate": round(errors / req.clients * 100, 1),
            "elapsed_ms": round(elapsed_ms, 1), "timeline": timeline,
            "note": "予約状態と仮想クライアントはメモリ上、実験履歴はSQLite WALに保存します。実予約DBや外部サービスには接続しません。"}
    try:
        run_id, created_at = await asyncio.to_thread(persist_run, session_id, req.model_dump(), result)
        history_persisted = True
    except (sqlite3.Error, OSError):
        run_id, created_at = str(uuid.uuid4()), datetime.now(timezone.utc).isoformat()
        history_persisted = False
    return {**result, "id": run_id, "createdAt": created_at, "params": req.model_dump(),
            "history_persisted": history_persisted}


@app.get("/{full_path:path}")
def frontend_route(full_path: str):
    if full_path.startswith("api/"):
        raise HTTPException(status_code=404, detail="API endpoint not found")
    entry = FRONTEND_DIST / "resilience-lab.html"
    if entry.is_file():
        return FileResponse(entry)
    raise HTTPException(status_code=404, detail="Frontend build not found")
