import json


def extract_branch_slug(raw: str) -> str:
    cleaned = "".join(ch.lower() if ch.isalnum() else "-" for ch in raw)
    return cleaned.strip("-")[:48]


def parse_checkpoint_stage(payload: str) -> str:
    data = json.loads(payload)
    stage = data.get("stage", "")
    if stage not in {"scout", "fixer", "reporter", "completed"}:
        raise ValueError(f"Unknown stage: {stage}")
    return stage


def test_extract_branch_slug():
    assert extract_branch_slug("sample-target/test_flaky.py") == "sample-target-test-flaky-py"


def test_parse_checkpoint_stage_valid():
    payload = json.dumps({"version": 1, "stage": "fixer"})
    assert parse_checkpoint_stage(payload) == "fixer"


def test_parse_checkpoint_stage_rejects_invalid():
    try:
        parse_checkpoint_stage(json.dumps({"stage": "unknown"}))
    except ValueError as exc:
        assert "Unknown stage" in str(exc)
    else:
        raise AssertionError("Expected ValueError for invalid stage")
