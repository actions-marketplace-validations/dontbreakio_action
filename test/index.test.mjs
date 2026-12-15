import test from 'node:test';
import assert from 'node:assert/strict';

import { getInput, requestJson, pollUntilTerminal } from '../index.mjs';

// ---------------------------------------------------------------------------
// getInput: verify GitHub's INPUT_<NAME> env var convention, including that
// dashes in the input name are preserved (only spaces become underscores).
// ---------------------------------------------------------------------------

test('getInput reads INPUT_<NAME> with dashes preserved', () => {
  process.env['INPUT_SUITE-ID'] = '  42  ';
  try {
    assert.equal(getInput('suite-id'), '42');
  } finally {
    delete process.env['INPUT_SUITE-ID'];
  }
});

test('getInput throws when a required input is missing', () => {
  delete process.env['INPUT_MISSING-THING'];
  assert.throws(() => getInput('missing-thing', { required: true }), /Input required and not supplied: missing-thing/);
});

// ---------------------------------------------------------------------------
// requestJson: normalizes network errors, non-JSON bodies, and success.
// ---------------------------------------------------------------------------

test('requestJson surfaces network errors without throwing', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => {
    throw new Error('getaddrinfo ENOTFOUND');
  };
  try {
    const result = await requestJson('http://example.invalid/x', {});
    assert.ok(result.networkError);
    assert.match(result.networkError.message, /ENOTFOUND/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('requestJson reports a parse error for non-JSON bodies', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response('<html>not json</html>', { status: 200 });
  try {
    const result = await requestJson('http://example.invalid/x', {});
    assert.equal(result.data, null);
    assert.ok(result.parseError);
    assert.equal(result.response.ok, true);
  } finally {
    global.fetch = originalFetch;
  }
});

test('requestJson returns parsed data on success', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ status: 'passed' }), { status: 200 });
  try {
    const result = await requestJson('http://example.invalid/x', {});
    assert.deepEqual(result.data, { status: 'passed' });
    assert.equal(result.parseError, null);
  } finally {
    global.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// pollUntilTerminal: polling cadence, timeout, and transient-failure
// tolerance. Uses an injected virtual clock/wait so the test runs instantly.
// ---------------------------------------------------------------------------

function virtualClock() {
  let currentTime = 0;
  return {
    now: () => currentTime,
    wait: async (ms) => {
      currentTime += ms;
    },
  };
}

function fetchSequence(steps) {
  let call = 0;
  return async () => {
    const step = steps[Math.min(call, steps.length - 1)];
    call += 1;
    if (step.error) {
      throw step.error;
    }
    return new Response(JSON.stringify(step.body), { status: step.status ?? 200 });
  };
}

test('pollUntilTerminal resolves once a terminal status is returned', async () => {
  const originalFetch = global.fetch;
  global.fetch = fetchSequence([
    { body: { status: 'pending', totalTests: 5 } },
    { body: { status: 'running', totalTests: 5, passed: 2 } },
    { body: { status: 'passed', totalTests: 5, passed: 5, failed: 0, durationMs: 1234, reportUrl: 'https://example.test/r' } },
  ]);
  const { now, wait } = virtualClock();
  try {
    const { timedOut, result } = await pollUntilTerminal({
      baseUrl: 'http://example.invalid',
      runId: 'run-1',
      apiKey: 'k',
      pollIntervalMs: 1000,
      timeoutMs: 60000,
      now,
      wait,
    });
    assert.equal(timedOut, false);
    assert.equal(result.status, 'passed');
    assert.equal(result.passed, 5);
  } finally {
    global.fetch = originalFetch;
  }
});

test('pollUntilTerminal reports a timeout once the deadline elapses', async () => {
  const originalFetch = global.fetch;
  global.fetch = fetchSequence([{ body: { status: 'running', totalTests: 5, passed: 1 } }]);
  const { now, wait } = virtualClock();
  try {
    const { timedOut, result } = await pollUntilTerminal({
      baseUrl: 'http://example.invalid',
      runId: 'run-1',
      apiKey: 'k',
      pollIntervalMs: 1000,
      timeoutMs: 2500,
      now,
      wait,
    });
    assert.equal(timedOut, true);
    assert.equal(result.status, 'running');
  } finally {
    global.fetch = originalFetch;
  }
});

test('pollUntilTerminal tolerates transient failures and recovers', async () => {
  const originalFetch = global.fetch;
  let call = 0;
  global.fetch = async () => {
    call += 1;
    if (call <= 2) {
      throw new Error('temporary network blip');
    }
    return new Response(JSON.stringify({ status: 'passed', passed: 3, failed: 0, totalTests: 3 }), { status: 200 });
  };
  const { now, wait } = virtualClock();
  try {
    const { timedOut, result } = await pollUntilTerminal({
      baseUrl: 'http://example.invalid',
      runId: 'run-1',
      apiKey: 'k',
      pollIntervalMs: 1000,
      timeoutMs: 60000,
      now,
      wait,
    });
    assert.equal(timedOut, false);
    assert.equal(result.status, 'passed');
    assert.equal(call, 3);
  } finally {
    global.fetch = originalFetch;
  }
});

test('pollUntilTerminal gives up after 3 consecutive failures', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => {
    throw new Error('persistent network blip');
  };
  const { now, wait } = virtualClock();
  try {
    await assert.rejects(
      pollUntilTerminal({
        baseUrl: 'http://example.invalid',
        runId: 'run-1',
        apiKey: 'k',
        pollIntervalMs: 1000,
        timeoutMs: 60000,
        now,
        wait,
      }),
      /Giving up after 3 consecutive polling failures/
    );
  } finally {
    global.fetch = originalFetch;
  }
});

// ─── partial runs must not gate green ────────────────────────────────────────

test('decideOutcome fails a "passed" run that the API marks partial', async () => {
  const { decideOutcome } = await import('../index.mjs');
  const outcome = decideOutcome({ status: 'passed', passed: 3, failed: 0, partial: true, notLaunched: 2 }, false);
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.partial, true);
  assert.equal(outcome.notLaunched, 2);
  assert.match(outcome.message, /partial/i);
});

test('decideOutcome keeps a clean passed run green', async () => {
  const { decideOutcome } = await import('../index.mjs');
  const outcome = decideOutcome({ status: 'passed', passed: 3, failed: 0, partial: false, notLaunched: 0 }, false);
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.partial, false);
});

test('decideOutcome fails on failed, cancelled and timeout', async () => {
  const { decideOutcome } = await import('../index.mjs');
  assert.equal(decideOutcome({ status: 'failed', passed: 1, failed: 1 }, false).exitCode, 1);
  assert.equal(decideOutcome({ status: 'cancelled', passed: 0, failed: 0 }, false).exitCode, 1);
  assert.equal(decideOutcome({ status: 'running' }, true).exitCode, 1);
  assert.equal(decideOutcome({ status: 'running' }, true).finalStatus, 'timeout');
});

test('decideOutcome keeps a run with unverified AI checks green but reports them', async () => {
  const { decideOutcome } = await import('../index.mjs');
  const outcome = decideOutcome({ status: 'passed', passed: 3, failed: 0, partial: false, notLaunched: 0, needsReview: 2 }, false);
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.needsReview, 2);
  assert.match(outcome.message, /2 AI check\(s\) could not run/);
});

test('buildSummaryMarkdown lists AI checks that need review', async () => {
  const { buildSummaryMarkdown } = await import('../index.mjs');
  const md = buildSummaryMarkdown({ testName: 'Checkout', status: 'passed', passed: 3, failed: 0, totalTests: 3, needsReview: 1 });
  assert.match(md, /\*\*Needs review:\*\* 1 AI check\(s\) could not run/);
});

// ─── screens that did not run (a check's phone or laptop isn't built) ───────

const addATodoPhoneNotBuilt = {
  status: 'passed',
  passed: 1,
  failed: 0,
  totalTests: 1,
  partial: true,
  notLaunched: 0,
  screensNotRun: 1,
  screensNotRunDetail: [{ uuid: 'test-uuid-1', title: 'Add a to-do', devices: ['mobile'] }],
};

test('decideOutcome names the check whose phone is not built, and never says "0 check(s) never launched"', async () => {
  const { decideOutcome } = await import('../index.mjs');
  const outcome = decideOutcome(addATodoPhoneNotBuilt, false);
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.partial, true);
  assert.equal(outcome.screensNotRun, 1);
  assert.deepEqual(outcome.screensNotRunDetail, addATodoPhoneNotBuilt.screensNotRunDetail);
  assert.doesNotMatch(outcome.message, /never launched/);
  assert.match(
    outcome.message,
    /"Add a to-do" did not run on the phone, as its phone isn't built: build it or switch the phone off in the check's Screens\./
  );
  assert.match(outcome.message, /Treating as a failure\.$/);
});

test('decideOutcome keeps the never-launched count next to the screens that did not run', async () => {
  const { decideOutcome } = await import('../index.mjs');
  const outcome = decideOutcome({ ...addATodoPhoneNotBuilt, notLaunched: 2 }, false);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.message, /2 check\(s\) never launched/);
  assert.match(outcome.message, /"Add a to-do" did not run on the phone/);
});

test('decideOutcome names every screen of every check, and an untitled check as "A check"', async () => {
  const { decideOutcome } = await import('../index.mjs');
  const outcome = decideOutcome(
    {
      ...addATodoPhoneNotBuilt,
      screensNotRun: 3,
      screensNotRunDetail: [
        { uuid: 'a', title: 'Checkout. ', devices: ['desktop', 'mobile'] },
        { uuid: 'b', title: null, devices: ['mobile'] },
      ],
    },
    false
  );
  assert.match(outcome.message, /"Checkout" did not run on the laptop, as its laptop isn't built/);
  assert.match(outcome.message, /"Checkout" did not run on the phone, as its phone isn't built/);
  assert.match(outcome.message, /A check did not run on the phone, as its phone isn't built/);
});

test('decideOutcome falls back to the count when the API sends no detail', async () => {
  const { decideOutcome } = await import('../index.mjs');
  const outcome = decideOutcome({ status: 'passed', passed: 1, failed: 0, partial: true, notLaunched: 0, screensNotRun: 2 }, false);
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.screensNotRun, 2);
  assert.doesNotMatch(outcome.message, /never launched/);
  assert.match(outcome.message, /2 screen\(s\) did not run because they are not built yet/);
});

test('decideOutcome does not print a zero count for a partial run with no counts (skipped tests, older API)', async () => {
  const { decideOutcome } = await import('../index.mjs');
  const outcome = decideOutcome({ status: 'passed', passed: 2, failed: 0, partial: true, notLaunched: 0, skipped: 1 }, false);
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.screensNotRun, 0);
  assert.doesNotMatch(outcome.message, /\b0 (test|check)\(s\)/);
  assert.match(outcome.message, /partial/);
});

test('buildSummaryMarkdown lists the check and the screen that is not built', async () => {
  const { buildSummaryMarkdown } = await import('../index.mjs');
  const md = buildSummaryMarkdown({
    testName: 'Smoke',
    status: 'passed',
    passed: 1,
    failed: 0,
    totalTests: 1,
    partial: true,
    notLaunched: 0,
    screensNotRun: 1,
    screensNotRunDetail: addATodoPhoneNotBuilt.screensNotRunDetail,
  });
  assert.match(md, /^\*\*Partial run:\*\* yes — Add a to-do: phone not built$/m);
  assert.doesNotMatch(md, /never launched/);
});

test('buildSummaryMarkdown keeps the never-launched count only when it is above 0', async () => {
  const { buildSummaryMarkdown } = await import('../index.mjs');
  const both = buildSummaryMarkdown({
    status: 'passed',
    partial: true,
    notLaunched: 2,
    screensNotRun: 2,
    screensNotRunDetail: [{ uuid: 'a', title: 'Checkout', devices: ['desktop', 'mobile'] }],
  });
  assert.match(both, /^\*\*Partial run:\*\* yes — 2 check\(s\) never launched; Checkout: laptop and phone not built$/m);

  const neither = buildSummaryMarkdown({ status: 'passed', partial: true, notLaunched: 0 });
  assert.match(neither, /^\*\*Partial run:\*\* yes/m);
  assert.doesNotMatch(neither, /never launched/);
});

/**
 * Run the action once with the given inputs and a fake API that answers every
 * launch with one passed check. Returns the launch URLs it was called with,
 * the log lines, any thrown error and the exit code, and restores the
 * environment afterwards.
 */
async function runWithInputs(inputs) {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { run } = await import('../index.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'dontbreak-action-'));
  const env = {
    'INPUT_GROUP-ID': '',
    'INPUT_SUITE-ID': '',
    'INPUT_API-KEY': 'key',
    INPUT_SECRET: 'secret',
    'INPUT_BASE-URL': 'http://example.invalid',
    GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    ...inputs,
  };
  const savedEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);

  const originalFetch = global.fetch;
  const originalLog = console.log;
  const launchUrls = [];
  const logged = [];
  global.fetch = async (url) => {
    if (String(url).includes('/api/launch/suite/')) {
      launchUrls.push(String(url));
      return new Response(JSON.stringify({ status: 'running', runId: 'run-1', testName: 'Smoke', launched: 1, totalTests: 1 }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ status: 'passed', passed: 1, failed: 0, totalTests: 1 }), { status: 200 });
  };
  console.log = (line) => logged.push(String(line));

  let error = null;
  try {
    await run();
  } catch (err) {
    error = err;
  } finally {
    console.log = originalLog;
    global.fetch = originalFetch;
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { launchUrls, logged, error, exitCode };
}

test('run() launches the group named by group-id', async () => {
  const { launchUrls, error, exitCode } = await runWithInputs({ 'INPUT_GROUP-ID': 'group-1' });
  assert.equal(error, null);
  assert.deepEqual(launchUrls, ['http://example.invalid/api/launch/suite/group-1']);
  assert.equal(exitCode, 0);
});

test('run() still accepts the old suite-id input', async () => {
  const { launchUrls, error } = await runWithInputs({ 'INPUT_SUITE-ID': 'old-1' });
  assert.equal(error, null);
  assert.deepEqual(launchUrls, ['http://example.invalid/api/launch/suite/old-1']);
});

test('run() prefers group-id when both inputs are set', async () => {
  const { launchUrls } = await runWithInputs({ 'INPUT_GROUP-ID': 'group-1', 'INPUT_SUITE-ID': 'old-1' });
  assert.deepEqual(launchUrls, ['http://example.invalid/api/launch/suite/group-1']);
});

test('run() asks for group-id when neither input is set', async () => {
  const { launchUrls, error } = await runWithInputs({});
  assert.deepEqual(launchUrls, []);
  assert.match(error.message, /Input required and not supplied: group-id/);
});

test('run() speaks of the group and its checks in the log', async () => {
  const { logged } = await runWithInputs({ 'INPUT_GROUP-ID': 'group-1' });
  assert.ok(logged.some((line) => /^Launching DontBreak group group-1 against /.test(line)));
  assert.ok(logged.some((line) => line === 'Launched 1 of 1 checks.'));
  assert.ok(!logged.some((line) => /suite/i.test(line)), 'no log line says suite');
});

test('buildSummaryMarkdown names the group, not a suite', async () => {
  const { buildSummaryMarkdown } = await import('../index.mjs');
  const md = buildSummaryMarkdown({ testName: 'Smoke', status: 'passed', passed: 1, failed: 0, totalTests: 1 });
  assert.match(md, /^## DontBreak: journey checks$/m);
  assert.match(md, /^\*\*Group:\*\* Smoke$/m);
  assert.doesNotMatch(md, /suite/i);
});

test('run() writes the screens-not-run output and the summary line for a check whose phone is not built', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { run } = await import('../index.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'dontbreak-action-'));
  const outputPath = join(dir, 'output');
  const summaryPath = join(dir, 'summary');
  const env = {
    'INPUT_SUITE-ID': 'suite-1',
    'INPUT_API-KEY': 'key',
    INPUT_SECRET: 'secret',
    'INPUT_BASE-URL': 'http://example.invalid',
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: summaryPath,
  };
  const savedEnv = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);

  const originalFetch = global.fetch;
  const originalLog = console.log;
  const logged = [];
  global.fetch = async (url) =>
    String(url).includes('/api/launch/suite/')
      ? new Response(
          JSON.stringify({
            status: 'running',
            runId: 'run-1',
            testName: 'Smoke',
            launched: 1,
            totalTests: 1,
            partial: true,
            screensNotRun: 1,
            screensNotRunDetail: addATodoPhoneNotBuilt.screensNotRunDetail,
            message:
              "Test suite launched, but not on every screen. \"Add a to-do\" did not run on the phone, as its phone isn't built: build it or switch the phone off in the check's Screens.",
          }),
          { status: 200 }
        )
      : new Response(JSON.stringify(addATodoPhoneNotBuilt), { status: 200 });
  console.log = (line) => logged.push(String(line));

  try {
    await run();
    const outputs = readFileSync(outputPath, 'utf8');
    assert.match(outputs, /^partial=true$/m);
    assert.match(outputs, /^not-launched=0$/m);
    assert.match(outputs, /^screens-not-run=1$/m);
    const summary = readFileSync(summaryPath, 'utf8');
    assert.match(summary, /^\*\*Partial run:\*\* yes — Add a to-do: phone not built$/m);
    const errorLine = logged.find((line) => line.startsWith('::error::'));
    assert.ok(errorLine, 'the step reports an error annotation');
    assert.doesNotMatch(errorLine, /never launched/);
    assert.match(errorLine, /"Add a to-do" did not run on the phone/);
    assert.equal(process.exitCode, 1);
  } finally {
    console.log = originalLog;
    global.fetch = originalFetch;
    process.exitCode = 0;
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
