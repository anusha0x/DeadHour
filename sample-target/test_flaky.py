import random
import threading
import time


def test_background_worker_race_condition():
    """
    Intentionally flaky test #1 (race condition):
    Starts a background worker thread with variable latency and sleeps for a
    fixed duration instead of joining the thread or waiting on a threading.Event.
    """
    shared_state = {"status": "pending", "value": None}

    def worker():
        # Variable processing delay between 15ms and 45ms
        time.sleep(random.uniform(0.015, 0.045))
        shared_state["status"] = "completed"
        shared_state["value"] = 42

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()

    # Fixed sleep causes intermittent failures whenever worker takes > 25ms
    time.sleep(0.025)
    assert shared_state["status"] == "completed"
    assert shared_state["value"] == 42


def test_unseeded_retry_jitter_budget():
    """
    Intentionally flaky test #2 (non-deterministic timing & unseeded randomness):
    Simulates a cache/retry operation whose latency depends on unseeded
    random jitter and asserts a strict wall-clock budget.
    """
    budget_seconds = 0.025
    start = time.perf_counter()

    # Unseeded jitter occasionally exceeds the strict latency budget
    jitter = random.uniform(0.010, 0.040)
    time.sleep(jitter)

    elapsed = time.perf_counter() - start
    assert elapsed < budget_seconds, (
        f"Operation exceeded latency budget: {elapsed:.4f}s >= {budget_seconds:.4f}s"
    )
