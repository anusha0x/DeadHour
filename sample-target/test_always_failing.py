def compute_timeout_ms(base_ms: int, multiplier: float) -> float:
    return base_ms * multiplier


def test_deterministic_regression_bug():
    """
    Intentionally ALWAYS-FAILING test (deterministic bug, NOT flaky):
    Exists to verify Scout scores consistent failures as 0.00 (isFlaky=False)
    and does not waste LLM tokens trying to fix a normal regression.
    """
    actual = compute_timeout_ms(100, 2.0)
    expected = 150.0  # Known mismatch: reproduces a 0/N deterministic failure
    assert actual == expected, f"Expected timeout {expected}ms, got {actual}ms"
