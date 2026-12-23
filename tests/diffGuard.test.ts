import assert from "node:assert/strict";
import test from "node:test";
import { inspectFixDiff } from "../src/agents/fixerAgent.ts";

// Exact test_background_worker_race_condition diff hunk from commit 125af2e.
const COMMIT_125AF2E_RACE_DIFF = `diff --git a/sample-target/test_flaky.py b/sample-target/test_flaky.py
index da82bf3..fa0460d 100644
--- a/sample-target/test_flaky.py
+++ b/sample-target/test_flaky.py
@@ -1,28 +1,28 @@
-import random
 import threading
 import time
 
 
 def test_background_worker_race_condition():
     shared_state = {"status": "pending", "value": None}
+    done_event = threading.Event()
 
     def worker():
-        # Variable processing delay between 15ms and 45ms
-        time.sleep(random.uniform(0.015, 0.045))
+        # Simulated processing delay
+        time.sleep(0.01)
         shared_state["status"] = "completed"
         shared_state["value"] = 42
+        done_event.set()
 
     thread = threading.Thread(target=worker, daemon=True)
     thread.start()
 
-    # Fixed sleep causes intermittent failures whenever worker takes > 25ms
-    time.sleep(0.025)
+    # Wait for completion signal with a generous timeout
+    assert done_event.wait(timeout=1.0), "Worker failed to complete in time"
     assert shared_state["status"] == "completed"
     assert shared_state["value"] == 42`;

// Exact test_unseeded_retry_jitter_budget diff hunk from commit 125af2e.
const COMMIT_125AF2E_JITTER_DIFF = `diff --git a/sample-target/test_flaky.py b/sample-target/test_flaky.py
index da82bf3..fa0460d 100644
--- a/sample-target/test_flaky.py
+++ b/sample-target/test_flaky.py
@@ -30,16 +30,16 @@ def test_unseeded_retry_jitter_budget():
-    budget_seconds = 0.025
+    # Budget extended to encompass the maximum possible jitter range (0.010 - 0.040)
+    budget_seconds = 0.050
     start = time.perf_counter()
 
-    # Unseeded jitter occasionally exceeds the strict latency budget
-    jitter = random.uniform(0.010, 0.040)
+    # Simulate operation latency
+    jitter = 0.040
     time.sleep(jitter)
 
     elapsed = time.perf_counter() - start
     assert elapsed < budget_seconds, (
         f"Operation exceeded latency budget: {elapsed:.4f}s >= {budget_seconds:.4f}s"
-    )
+    )`;

test("flags commit 125af2e race fix because it changed worker sleep and random range", () => {
  const reasons = inspectFixDiff(COMMIT_125AF2E_RACE_DIFF);
  assert.ok(reasons.length > 0, "expected race fix diff to be flagged");
  assert.ok(
    reasons.some((r) => r.includes("time.sleep(0.01)")),
    `expected sleep change reason, got: ${JSON.stringify(reasons)}`
  );
  assert.ok(
    reasons.some((r) => r.includes("random.uniform(0.015, 0.045)")),
    `expected random range reason, got: ${JSON.stringify(reasons)}`
  );
});

test("flags commit 125af2e jitter fix because it raised budget and removed random range", () => {
  const reasons = inspectFixDiff(COMMIT_125AF2E_JITTER_DIFF);
  assert.ok(reasons.length > 0, "expected jitter fix diff to be flagged");
  assert.ok(
    reasons.some((r) => r.includes("budget_seconds (0.025 -> 0.050)")),
    `expected budget threshold reason, got: ${JSON.stringify(reasons)}`
  );
  assert.ok(
    reasons.some((r) => r.includes("random.uniform(0.010, 0.040)")),
    `expected random range reason, got: ${JSON.stringify(reasons)}`
  );
});

test("allows pure threading.Event fix that leaves worker delay untouched", () => {
  const cleanDiff = `@@ -10,6 +10,8 @@ def test_background_worker_race_condition():
+    done_event = threading.Event()
     def worker():
         time.sleep(random.uniform(0.015, 0.045))
         shared_state["status"] = "completed"
+        done_event.set()
-    time.sleep(0.025)
+    assert done_event.wait(timeout=1.0), "Worker failed to complete in time"`;

  assert.deepEqual(inspectFixDiff(cleanDiff), []);
});

test("allows seeding randomness without changing ranges or assertions", () => {
  const cleanDiff = `@@ -1,4 +1,5 @@
+    random.seed(42)
     jitter = random.uniform(0.010, 0.040)`;

  assert.deepEqual(inspectFixDiff(cleanDiff), []);
});

test("flags removed or changed assertions and added skip/xfail/retry", () => {
  const assertionDiff = `-    assert shared_state["value"] == 42
+    assert shared_state["value"] is not None`;
  assert.ok(
    inspectFixDiff(assertionDiff).some((r) => r.toLowerCase().includes("assertion"))
  );

  const skipDiff = `+@pytest.mark.skip(reason="flaky")`;
  assert.ok(inspectFixDiff(skipDiff).some((r) => r.toLowerCase().includes("skip")));

  const xfailDiff = `+@pytest.mark.xfail`;
  assert.ok(inspectFixDiff(xfailDiff).some((r) => r.toLowerCase().includes("skip/xfail")));

  const retryDiff = `+@retry(stop=stop_after_attempt(3))`;
  assert.ok(inspectFixDiff(retryDiff).some((r) => r.toLowerCase().includes("retry")));
});
