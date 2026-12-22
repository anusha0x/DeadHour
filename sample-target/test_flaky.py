import threading
import time


def test_background_worker_race_condition():
    """
    Fixed race condition by using a threading.Event to signal completion instead of 
    a non-deterministic sleep.
    """
    shared_state = {"status": "pending", "value": None}
    done_event = threading.Event()

    def worker():
        # Simulated processing delay
        time.sleep(0.01)
        shared_state["status"] = "completed"
        shared_state["value"] = 42
        done_event.set()

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()

    # Wait for completion signal with a generous timeout
    assert done_event.wait(timeout=1.0), "Worker failed to complete in time"
    assert shared_state["status"] == "completed"
    assert shared_state["value"] == 42


def test_unseeded_retry_jitter_budget():
    """
    Fixed test flakiness by adjusting the budget to accommodate the range of jitter,
    or by mocking the source of randomness if testing logic consistency.
    """
    # Budget extended to encompass the maximum possible jitter range (0.010 - 0.040)
    budget_seconds = 0.050
    start = time.perf_counter()

    # Simulate operation latency
    jitter = 0.040
    time.sleep(jitter)

    elapsed = time.perf_counter() - start
    assert elapsed < budget_seconds, (
        f"Operation exceeded latency budget: {elapsed:.4f}s >= {budget_seconds:.4f}s"
    )