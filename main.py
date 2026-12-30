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
from contextlib import asynccontextmanager, closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, model_validator

ROOT = Path(__file__).parent
FRONTEND_DIST = ROOT / "frontend" / "dist"
DB_PATH = Path(os.getenv("RESILIENCE_DB_PATH", str(ROOT / "data" / "resilience_lab.sqlite3")))
DB_LOCK = threading.Lock()


def initialize_database():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(DB_PATH, timeout=10)) as connection, connection:
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=NORMAL")
        connection.execute("""CREATE TABLE IF NOT EXISTS experiment_runs (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            params_json TEXT NOT NULL,
            result_json TEXT NOT NULL
        )""")
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_experiment_runs_session_time ON experiment_runs(session_id, created_at DESC)"
        )


@asynccontextmanager
async def lifespan(_app: FastAPI):
    initialize_database()
    yield


app = FastAPI(title="Resilience Lab", version="2.1.0", lifespan=lifespan)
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
    load_pattern: Literal["spike", "ramp_up"] = "spike"

    @model_validator(mode="after")
    def validate_backoff_range(self):
        if self.base_backoff_ms > self.max_backoff_ms:
            raise ValueError("base_backoff_ms must be less than or equal to max_backoff_ms")
        return self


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
    with DB_LOCK, closing(sqlite3.connect(DB_PATH, timeout=10)) as connection, connection:
        connection.execute("PRAGMA synchronous=NORMAL")
        connection.execute(
            "INSERT INTO experiment_runs(id, session_id, created_at, params_json, result_json) VALUES (?, ?, ?, ?, ?)",
            (run_id, session_id, created_at, json.dumps(params), json.dumps(result)),
        )
        connection.execute(
            "DELETE FROM experiment_runs WHERE id NOT IN (SELECT id FROM experiment_runs ORDER BY created_at DESC LIMIT 5000)"
        )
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
    with closing(sqlite3.connect(DB_PATH, timeout=10)) as connection:
        connection.row_factory = sqlite3.Row
        rows = connection.execute(
            "SELECT id, created_at, params_json, result_json FROM experiment_runs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
            (session_id, limit),
        ).fetchall()
    return {
        "runs": [
            {
                "id": row["id"],
                "createdAt": row["created_at"],
                "params": json.loads(row["params_json"]),
                "result": json.loads(row["result_json"]),
            }
            for row in rows
        ]
    }


@app.delete("/api/experiments/history")
def clear_experiment_history(session_id: str = Header(alias="X-Lab-Session")):
    session_id = validate_session(session_id)
    with DB_LOCK, closing(sqlite3.connect(DB_PATH, timeout=10)) as connection, connection:
        connection.execute("DELETE FROM experiment_runs WHERE session_id = ?", (session_id,))
    return {"deleted": True}


def percentile(values: list[float], ratio: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    return ordered[max(0, math.ceil(len(ordered) * ratio) - 1)]


def percentile95(values: list[float]) -> float:
    return percentile(values, 0.95)


def client_delay_seconds(client_id: int, total_clients: int, load_pattern: str) -> float:
    """Calculate arrival offset for spike vs 3-stage ramp-up load patterns."""
    if load_pattern != "ramp_up":
        return client_id * 0.004
    # Three-stage ramp-up (approx. 10 -> 30 -> 60% of traffic density) within ~1.0s.
    stage_one = max(1, round(total_clients * 0.2))
    stage_two = max(stage_one + 1, round(total_clients * 0.5))
    if client_id < stage_one:
        return (client_id / stage_one) * 0.45
    if client_id < stage_two:
        span = max(1, stage_two - stage_one)
        return 0.45 + ((client_id - stage_one) / span) * 0.35
    span = max(1, total_clients - stage_two)
    return 0.80 + ((client_id - stage_two) / span) * 0.22


def build_diagnosis(
    req: Experiment,
    *,
    success: int,
    conflict: int,
    rate_limited: int,
    chaos_429: int,
    timeout_errors: int,
    degraded_accepted: int,
    duplicate_hits: int,
    duplicate_accepted: int,
    optimistic_conflicts: int,
    optimistic_retries: int,
    retries: int,
    p95_ms: float,
    error_rate: float,
    attempt_error_rate: float,
) -> dict:
    total_429 = rate_limited + chaos_429
    if duplicate_accepted > 0:
        return {
            "code": "duplicate_risk",
            "label": "二重予約リスク検知",
            "severity": "alert",
            "summary": f"冪等性キーOFFのため重複リクエスト {duplicate_accepted} 件が新規予約として通過しました。",
            "next_action_label": "設計ガイドで冪等性キーを確認",
            "next_action_route": "/design",
        }
    if total_429 > 0 or (retries > 0 and attempt_error_rate > error_rate):
        if retries > 0 and error_rate < attempt_error_rate:
            return {
                "code": "retry_storm",
                "label": "429再試行の連鎖",
                "severity": "warn",
                "summary": f"一時的な429/遅延で {retries} 回再試行が発生。初回エラー率 {attempt_error_rate}% を最終 {error_rate}% まで圧縮しました。",
                "next_action_label": "復旧・再試行ラボでバックオフを見る",
                "next_action_route": "/recovery",
            }
        return {
            "code": "retry_storm",
            "label": "429再試行の連鎖",
            "severity": "alert",
            "summary": f"HTTP 429 が {total_429} 件発生し、一部が上限または制限で拒否されています。",
            "next_action_label": "復旧・再試行ラボでバックオフを見る",
            "next_action_route": "/recovery",
        }
    if timeout_errors > 0:
        return {
            "code": "timeout_pressure",
            "label": "遅延タイムアウト発生",
            "severity": "alert",
            "summary": f"処理時間がタイムアウト閾値（{req.timeout_ms} ms）を超え、{timeout_errors} 件が 504 になりました。",
            "next_action_label": "復旧・再試行ラボでタイムアウトを試す",
            "next_action_route": "/recovery",
        }
    if optimistic_conflicts > 0 and p95_ms >= max(req.base_latency_ms * 1.8, 80):
        return {
            "code": "lock_contention",
            "label": "ロック競合でp95悪化",
            "severity": "warn",
            "summary": f"楽観ロックの version 競合が {optimistic_conflicts} 回（再試行 {optimistic_retries} 回）起き、p95 が {round(p95_ms, 1)} ms に伸びました。",
            "next_action_label": "設計ガイドで楽観ロックを確認",
            "next_action_route": "/design",
        }
    if degraded_accepted > 0:
        return {
            "code": "degraded_stable",
            "label": "受付継続で保護中",
            "severity": "info",
            "summary": f"重い処理枠の上限到達時に {degraded_accepted} 件を受付継続（accepted）へ逃がし、入口を保護しました。",
            "next_action_label": "設計ガイドでデグラデーションを確認",
            "next_action_route": "/design",
        }
    if conflict > 0:
        return {
            "code": "capacity_guard",
            "label": "枠不足で正常拒否",
            "severity": "good" if duplicate_accepted == 0 else "warn",
            "summary": f"予約枠 {req.capacity} に対して {success} 件を確定し、超過分 {conflict} 件を 409 で正常にブロックしました。",
            "next_action_label": "履歴で条件と差分を比較する",
            "next_action_route": "/history",
        }
    return {
        "code": "healthy",
        "label": "安定処理",
        "severity": "good",
        "summary": f"同時 {req.clients} リクエストを p95 {round(p95_ms, 1)} ms・エラー率 {error_rate}% で安定処理しました（重複吸収 {duplicate_hits} 件）。",
        "next_action_label": "履歴で結果を振り返る",
        "next_action_route": "/history",
    }


async def simulate_experiment(req: Experiment) -> dict:
    """Run concurrent virtual clients against one atomic in-memory reservation pool."""
    started = time.perf_counter()
    state_lock = asyncio.Lock()
    idem_lock = asyncio.Lock()
    token_bucket = TokenBucket(req.burst_capacity, req.rate_limit)
    remaining, version, active_heavy = req.capacity, 0, 0
    counters = {
        "success": 0,
        "conflict": 0,
        "backoff_retries": 0,
        "optimistic_retries": 0,
        "optimistic_conflicts": 0,
        "duplicate_hits": 0,
        "heavy_processed": 0,
    }
    results: dict[str, dict] = {}
    inflight: dict[str, asyncio.Future] = {}
    completed: list[dict] = []
    retry_log: list[dict] = []
    queue_waits_ms: list[float] = []
    base_clients = max(1, req.clients - round(req.clients * req.duplicate_percent / 100))

    def is_replay_client(client_id: int) -> bool:
        return client_id >= base_clients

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
                return {
                    "status": "429",
                    "reason": "rate_limit",
                    "retry_after_ms": retry_after_ms,
                    "elapsed_ms": (time.perf_counter() - started_at) * 1000,
                }

        if attempt_index == 0 and req.chaos_delay_ms and req.inject_429 and client_id % 6 == 0:
            await asyncio.sleep(req.chaos_delay_ms / 1000)
            if (time.perf_counter() - started_at) * 1000 + req.base_latency_ms > req.timeout_ms:
                return {
                    "status": "504",
                    "reason": "slow_timeout",
                    "elapsed_ms": (time.perf_counter() - started_at) * 1000,
                }
        if attempt_index == 0 and req.inject_429 and client_id % 5 == 0:
            return {
                "status": "429",
                "reason": "chaos",
                "retry_after_ms": req.base_backoff_ms,
                "elapsed_ms": (time.perf_counter() - started_at) * 1000,
            }

        lock_requested = time.perf_counter()
        async with state_lock:
            saturated = active_heavy >= req.heavy_slots
            if req.graceful_degradation and saturated:
                queue_waits_ms.append((time.perf_counter() - lock_requested) * 1000)
                return {"status": "accepted", "elapsed_ms": (time.perf_counter() - started_at) * 1000}
            active_heavy += 1
        queue_waits_ms.append((time.perf_counter() - lock_requested) * 1000)

        try:
            if req.base_latency_ms:
                await asyncio.sleep(req.base_latency_ms / 1000)
            if (time.perf_counter() - started_at) * 1000 > req.timeout_ms:
                return {
                    "status": "504",
                    "reason": "slow_timeout",
                    "elapsed_ms": (time.perf_counter() - started_at) * 1000,
                }

            if not req.optimistic_lock:
                async with state_lock:
                    if remaining <= 0:
                        counters["conflict"] += 1
                        return {
                            "status": "409",
                            "reason": "capacity",
                            "elapsed_ms": (time.perf_counter() - started_at) * 1000,
                        }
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
                    return {
                        "status": "409",
                        "reason": "capacity",
                        "elapsed_ms": (time.perf_counter() - started_at) * 1000,
                    }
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
                    await asyncio.sleep(0.001 * (attempt + 1))
            counters["conflict"] += 1
            return {
                "status": "409",
                "reason": "optimistic_conflict",
                "elapsed_ms": (time.perf_counter() - started_at) * 1000,
            }
        finally:
            async with state_lock:
                active_heavy -= 1

    async def reserve_with_backoff(client_id: int, key: str) -> dict:
        total_started = time.perf_counter()
        retries_for_request = 0
        backoff_wait_total = 0.0
        event_indexes: list[int] = []
        while True:
            outcome = await reserve(client_id, key, retries_for_request)
            retryable = outcome["status"] in ("429", "504")
            if not req.auto_retry_enabled or not retryable or retries_for_request >= req.max_retries:
                result_name = (
                    "recovered"
                    if outcome["status"] in ("200", "202", "accepted")
                    else ("exhausted" if retryable else "stopped")
                )
                for index in event_indexes:
                    retry_log[index]["result"] = result_name
                    retry_log[index]["final_status"] = outcome["status"]
                if backoff_wait_total > 0:
                    queue_waits_ms.append(backoff_wait_total)
                return {
                    **outcome,
                    "elapsed_ms": (time.perf_counter() - total_started) * 1000,
                    "retry_count": retries_for_request,
                    "backoff_wait_ms": round(backoff_wait_total, 1),
                }

            exponential = min(req.max_backoff_ms, req.base_backoff_ms * (2 ** retries_for_request))
            jitter_percent = ((client_id * 37 + retries_for_request * 19) % 31) / 100
            wait_ms = min(req.max_backoff_ms, round(exponential * (1 + jitter_percent)))
            wait_ms = max(wait_ms, int(outcome.get("retry_after_ms", 0)))
            backoff_wait_total += wait_ms
            retry_log.append(
                {
                    "client_id": client_id + 1,
                    "attempt": retries_for_request + 1,
                    "trigger": outcome["reason"],
                    "status": outcome["status"],
                    "retry_after_ms": int(outcome.get("retry_after_ms", 0)),
                    "attempt_latency_ms": round(outcome["elapsed_ms"], 1),
                    "at_ms": round((time.perf_counter() - started) * 1000, 1),
                    "backoff_ms": wait_ms,
                    "result": "waiting",
                    "final_status": "",
                }
            )
            event_indexes.append(len(retry_log) - 1)
            counters["backoff_retries"] += 1
            retries_for_request += 1
            await asyncio.sleep(wait_ms / 1000)

    async def client(client_id: int):
        await asyncio.sleep(client_delay_seconds(client_id, req.clients, req.load_pattern))
        key = key_for(client_id)
        owner = False
        wait_for: asyncio.Future | None = None
        async with idem_lock:
            if req.idempotency_enabled and key in results:
                counters["duplicate_hits"] += 1
                outcome = results[key]
            elif req.idempotency_enabled and key in inflight:
                wait_for = inflight[key]
                outcome = None
            else:
                if req.idempotency_enabled:
                    inflight[key] = asyncio.get_running_loop().create_future()
                owner = True
                outcome = None
        if outcome is None and not owner and wait_for is not None:
            outcome = await wait_for
            counters["duplicate_hits"] += 1
        elif owner:
            try:
                outcome = await reserve_with_backoff(client_id, key)
            except Exception as exc:
                if req.idempotency_enabled:
                    async with idem_lock:
                        future = inflight.pop(key, None)
                        if future is not None and not future.done():
                            future.set_exception(exc)
                raise
            if req.idempotency_enabled:
                async with idem_lock:
                    results[key] = outcome
                    future = inflight.pop(key, None)
                    if future is not None and not future.done():
                        future.set_result(outcome)
        completed.append(
            {
                **outcome,
                "client": client_id,
                "replayed": is_replay_client(client_id),
                "at_ms": (time.perf_counter() - started) * 1000,
            }
        )

    await asyncio.gather(*(client(i) for i in range(req.clients)))
    elapsed_ms = (time.perf_counter() - started) * 1000
    errors = sum(x["status"] in ("409", "429", "504") for x in completed)
    attempts = len(completed) + counters["backoff_retries"]
    attempt_errors = errors + len(retry_log)
    response_conflicts = sum(x["status"] == "409" for x in completed)
    response_rate_limited = sum(x.get("reason") == "rate_limit" for x in completed)
    response_chaos_429 = sum(x.get("reason") == "chaos" for x in completed)
    response_timeouts = sum(x["status"] == "504" for x in completed)
    degraded_accepted = sum(x["status"] == "accepted" for x in completed)
    duplicate_accepted = (
        0
        if req.idempotency_enabled
        else sum(x["replayed"] and x["status"] in ("200", "accepted") for x in completed)
    )
    double_booking_prevented = counters["duplicate_hits"] + (response_conflicts if req.optimistic_lock else 0)
    throughput_rps = round((counters["success"] + degraded_accepted) / max(elapsed_ms / 1000, 0.001), 1)
    queue_wait_avg_ms = round(sum(queue_waits_ms) / len(queue_waits_ms), 1) if queue_waits_ms else 0.0
    queue_wait_p95_ms = round(percentile95(queue_waits_ms), 1)
    latencies = [x["elapsed_ms"] for x in completed]
    p95_ms = round(percentile95(latencies), 1)
    error_rate = round(errors / req.clients * 100, 1)
    attempt_error_rate = round(attempt_errors / attempts * 100, 1) if attempts else 0.0

    # 100 ms buckets make tail latency and error bursts visible on the client chart.
    bucket_width = 100
    observations = [
        {
            "at_ms": x["at_ms"],
            "latency_ms": x["elapsed_ms"],
            "error": x["status"] in ("409", "429", "504"),
        }
        for x in completed
    ]
    observations.extend(
        {"at_ms": x["at_ms"], "latency_ms": x["attempt_latency_ms"], "error": True} for x in retry_log
    )
    max_bucket = max((int(x["at_ms"] // bucket_width) for x in observations), default=0)
    timeline = []
    for bucket_index in range(max_bucket + 1):
        items = [x for x in observations if int(x["at_ms"] // bucket_width) == bucket_index]
        if not items:
            continue
        bucket_errors = sum(x["error"] for x in items)
        timeline.append(
            {
                "t_ms": bucket_index * bucket_width,
                "requests": len(items),
                "p95_ms": round(percentile95([x["latency_ms"] for x in items]), 1),
                "error_rate": round(bucket_errors / len(items) * 100, 1),
            }
        )

    diagnosis = build_diagnosis(
        req,
        success=counters["success"],
        conflict=response_conflicts,
        rate_limited=response_rate_limited,
        chaos_429=response_chaos_429,
        timeout_errors=response_timeouts,
        degraded_accepted=degraded_accepted,
        duplicate_hits=counters["duplicate_hits"],
        duplicate_accepted=duplicate_accepted,
        optimistic_conflicts=counters["optimistic_conflicts"],
        optimistic_retries=counters["optimistic_retries"],
        retries=counters["backoff_retries"],
        p95_ms=p95_ms,
        error_rate=error_rate,
        attempt_error_rate=attempt_error_rate,
    )

    return {
        "clients": req.clients,
        "capacity": req.capacity,
        "remaining": remaining,
        "success": counters["success"],
        "conflict": response_conflicts,
        "rate_limited": response_rate_limited,
        "chaos_429": response_chaos_429,
        "timeout_errors": response_timeouts,
        "degraded_accepted": degraded_accepted,
        "heavy_processed": counters["heavy_processed"],
        "duplicate_hits": counters["duplicate_hits"],
        "duplicate_accepted": duplicate_accepted,
        "double_booking_prevented": double_booking_prevented,
        "replayed_requests": max(0, req.clients - base_clients),
        "retries": counters["backoff_retries"],
        "optimistic_retries": counters["optimistic_retries"],
        "optimistic_conflicts": counters["optimistic_conflicts"],
        "retry_log": retry_log,
        "attempt_error_rate": attempt_error_rate,
        "p95_ms": p95_ms,
        "error_rate": error_rate,
        "throughput_rps": throughput_rps,
        "queue_wait_avg_ms": queue_wait_avg_ms,
        "queue_wait_p95_ms": queue_wait_p95_ms,
        "elapsed_ms": round(elapsed_ms, 1),
        "load_pattern": req.load_pattern,
        "timeline": timeline,
        "diagnosis": diagnosis,
        "note": "予約状態と仮想クライアントはメモリ上、実験履歴はSQLite WALに保存します。実予約DBや外部サービスには接続しません。",
    }


def make_baseline_params(req: Experiment) -> Experiment:
    """Build the unprotected baseline counterpart for A/B comparison."""
    return req.model_copy(
        update={
            "rate_limit_enabled": False,
            "auto_retry_enabled": False,
            "idempotency_enabled": False,
            "optimistic_lock": False,
            "graceful_degradation": False,
        }
    )


def build_comparison(baseline: dict, protected: dict) -> dict:
    p95_delta_ms = round(protected["p95_ms"] - baseline["p95_ms"], 1)
    error_rate_delta = round(protected["error_rate"] - baseline["error_rate"], 1)
    double_booking_diff = baseline["duplicate_accepted"] - protected["duplicate_accepted"]
    success_diff = protected["success"] - baseline["success"]
    degraded_gain = protected["degraded_accepted"] - baseline["degraded_accepted"]
    throughput_diff = round(protected["throughput_rps"] - baseline["throughput_rps"], 1)

    highlights = []
    if double_booking_diff > 0:
        highlights.append(f"二重予約 {double_booking_diff} 件を防止")
    if degraded_gain > 0:
        highlights.append(f"受付継続 +{degraded_gain} 件")
    if error_rate_delta < 0:
        highlights.append(f"エラー率 {error_rate_delta} pt")
    if p95_delta_ms < 0:
        highlights.append(f"p95 {p95_delta_ms} ms")
    headline = (
        "保護ONで " + "・".join(highlights)
        if highlights
        else "同一条件で保護OFFと保護ONの挙動を並べて比較しました。"
    )
    return {
        "p95_delta_ms": p95_delta_ms,
        "error_rate_delta": error_rate_delta,
        "double_booking_diff": double_booking_diff,
        "success_diff": success_diff,
        "degraded_gain": degraded_gain,
        "throughput_diff": throughput_diff,
        "headline": headline,
    }


@app.post("/api/experiments/run")
async def run_experiment(req: Experiment, session_id: str = Header(alias="X-Lab-Session")):
    """Run one concurrent simulation scenario."""
    session_id = validate_session(session_id)
    result = await simulate_experiment(req)
    result["mode"] = "single"
    try:
        run_id, created_at = await asyncio.to_thread(persist_run, session_id, req.model_dump(), result)
        history_persisted = True
    except (sqlite3.Error, OSError):
        run_id, created_at = str(uuid.uuid4()), datetime.now(timezone.utc).isoformat()
        history_persisted = False
    return {
        **result,
        "id": run_id,
        "createdAt": created_at,
        "params": req.model_dump(),
        "history_persisted": history_persisted,
    }


@app.post("/api/experiments/compare")
async def compare_experiment(req: Experiment, session_id: str = Header(alias="X-Lab-Session")):
    """Run unprotected (OFF) and protected (ON) simulations side-by-side under the same load."""
    session_id = validate_session(session_id)
    baseline_req = make_baseline_params(req)
    baseline_result, protected_result = await asyncio.gather(
        simulate_experiment(baseline_req),
        simulate_experiment(req),
    )
    comparison = build_comparison(baseline_result, protected_result)
    snapshot = {
        "before_params": baseline_req.model_dump(),
        "after_params": req.model_dump(),
        "before_remaining": baseline_result["remaining"],
        "after_remaining": protected_result["remaining"],
    }
    stored_result = {
        **protected_result,
        "mode": "ab",
        "baseline": baseline_result,
        "protected": protected_result,
        "comparison": comparison,
        "snapshot": snapshot,
    }
    try:
        run_id, created_at = await asyncio.to_thread(persist_run, session_id, req.model_dump(), stored_result)
        history_persisted = True
    except (sqlite3.Error, OSError):
        run_id, created_at = str(uuid.uuid4()), datetime.now(timezone.utc).isoformat()
        history_persisted = False
    return {
        **stored_result,
        "id": run_id,
        "createdAt": created_at,
        "params": req.model_dump(),
        "history_persisted": history_persisted,
    }


@app.get("/{full_path:path}")
def frontend_route(full_path: str):
    if full_path.startswith("api/"):
        raise HTTPException(status_code=404, detail="API endpoint not found")
    entry = FRONTEND_DIST / "resilience-lab.html"
    if entry.is_file():
        return FileResponse(entry)
    raise HTTPException(status_code=404, detail="Frontend build not found")
