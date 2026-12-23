def calculate_backoff_ms(attempt: int, base_ms: int = 1500) -> int:
    if attempt <= 0:
        raise ValueError("attempt must be positive")
    return base_ms * attempt


def calculate_flakiness_score(pass_count: int, fail_count: int, total_runs: int) -> float:
    if total_runs <= 0:
        return 0.0
    return round((4 * pass_count * fail_count) / (total_runs**2), 4)


def test_linear_backoff_schedule():
    assert [calculate_backoff_ms(i) for i in (1, 2, 3)] == [1500, 3000, 4500]


def test_backoff_rejects_non_positive_attempt():
    try:
        calculate_backoff_ms(0)
    except ValueError as exc:
        assert "positive" in str(exc)
    else:
        raise AssertionError("Expected ValueError for attempt=0")


def test_flakiness_score_values():
    assert calculate_flakiness_score(5, 0, 5) == 0.0
    assert calculate_flakiness_score(0, 5, 5) == 0.0
    assert calculate_flakiness_score(2, 3, 5) == 0.96
    assert calculate_flakiness_score(5, 5, 10) == 1.0
