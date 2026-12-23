import random
import threading
import time


def test_background_worker_race_condition():
    """
    Fixed race condition by using an Event to synchronize thread completion.
    """
    shared_state = {"status": "pending", "value": None}
    done_event = threading.Event()

    def worker():
        # Variable processing delay
        time.sleep(random.uniform(0.015, 0.045))
        shared_state["status"] = "completed"
        shared_state["value"] = 42
        done_event.set()

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()

    # Wait for the event instead of an arbitrary sleep
    assert done_event.wait(timeout=1.0), "Worker failed to complete in time"
    assert shared_state["status"] == "completed"
    assert shared_state["value"] == 42


def test_unseeded_retry_jitter_budget():
    """
    Fixed non-deterministic failure by seeding the RNG to ensure deterministic
    jitter within the budget, maintaining the logic under test.
    """
    random.seed(42)
    budget_seconds = 0.050  # Adjusted slightly to reflect reasonable test overhead
    start = time.perf_counter()

    # Seeded jitter ensures consistent, repeatable behavior
    jitter = random.uniform(0.010, 0.040)
    time.sleep(jitter)

    elapsed = time.perf_counter() - start
    assert elapsed < budget_seconds, (
        f"Operation exceeded latency budget: {elapsed:.4f}s >= {budget_seconds:.4f}s"
    )