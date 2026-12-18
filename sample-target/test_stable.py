def normalize_test_name(name: str) -> str:
    return name.strip().lower().replace(" ", "_")


def test_normalize_test_name():
    assert normalize_test_name("  Flaky Worker Test ") == "flaky_worker_test"


def test_flakiness_bounds():
    pass_count = 5
    total_runs = 5
    score = (4 * pass_count * (total_runs - pass_count)) / (total_runs**2)
    assert score == 0.0
