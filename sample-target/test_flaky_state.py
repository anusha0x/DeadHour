import time


def test_pythonhashseed_set_order():
    """
    Intentionally flaky test #3 (non-deterministic set iteration order):
    Python randomizes hash seeds per interpreter process, so indexing the
    first element of a set changes across fresh pytest invocations.
    """
    items = {"alpha", "beta", "gamma"}
    first = next(iter(items))
    assert first in {"alpha", "beta"}, (
        f"Unexpected first item from unordered set: {first!r}"
    )


def test_wall_clock_millisecond_parity():
    """
    Intentionally flaky test #4 (wall-clock dependence):
    Asserts against live millisecond wall-clock time instead of injecting
    a deterministic clock or fixture.
    """
    bucket = (time.time_ns() // 1_000_000) % 10
    assert bucket < 6, f"Wall-clock bucket {bucket} exceeded expected window (< 6)"
