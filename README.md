# DontBreak GitHub Action

Run a group of [DontBreak](https://dontbreak.io) user journey checks from your GitHub Actions workflow, and gate your pipeline on the result.

DontBreak walks your site's key journeys (sign-up, log-in, checkout) in real browsers, the way a customer would. This action starts a group of those checks through the DontBreak API, waits for the run to finish, and fails the job if a check fails, the run is cancelled, or it times out. Set `wait: 'false'` if you only want to start the group and move on.

## Quick start

```yaml
- name: Run DontBreak checks
  uses: dontbreakio/action@v1
  with:
    group-id: 'your-group-uuid'
    api-key: ${{ secrets.DONTBREAK_API_KEY }}
    secret: ${{ secrets.DONTBREAK_SECRET }}
```

1. In DontBreak, open **More → CI/CD pipelines** in the sidebar, find the **GitHub Actions** card and click **Make a key**. Copy the API key and secret right away: they are shown only once. (Tokens from Settings → API tokens can't start runs; the API answers them with 403.)
2. Store them as [repository secrets](https://docs.github.com/en/actions/security-guides/encrypted-secrets) named `DONTBREAK_API_KEY` and `DONTBREAK_SECRET`.
3. The group ID is the UUID of a DontBreak **group**. The API starts groups, not single checks, so first put the checks you want to gate on into a group: **Groups** in the sidebar, then open the group and copy the UUID from the address bar.

Workflows written for versions before v1.3.0 pass `suite-id` instead of `group-id`. That still works the same way.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `group-id` | yes | — | UUID of the group of checks to run. |
| `suite-id` | no | — | Old name for `group-id`. Still works; use `group-id` in new workflows. |
| `api-key` | yes | — | DontBreak API key (Bearer token). Store as a secret. |
| `secret` | yes | — | The DontBreak secret that comes with the API key. Store as a secret. |
| `base-url` | no | `https://app.dontbreak.io` | Base URL of the DontBreak API. |
| `wait` | no | `'true'` | Wait for the run to finish and gate the job on the result. Set `'false'` to fire-and-forget. |
| `timeout-minutes` | no | `'30'` | Maximum time to wait for a result before failing with status `timeout`. |
| `poll-interval` | no | `'10'` | Seconds between status polls while waiting. |

## Outputs

| Output | Description |
| --- | --- |
| `run-id` | Unique ID of this run. |
| `status` | `passed`, `failed`, `cancelled`, `timeout`, or `running` (when `wait: 'false'`). |
| `passed` | Number of checks that passed. |
| `failed` | Number of checks that failed. |
| `partial` | `true` when some checks in the group never launched (quota, capacity, cancelled stage), or a check ran without a screen it is switched on for because that screen has no steps yet, such as a phone not built (`screens-not-run`). The step fails in that case even if `status` is `passed`, and the error and the job summary name each check and screen, e.g. `Add a to-do: phone not built`. |
| `not-launched` | Number of checks in the group that never launched. |
| `screens-not-run` | Number of screens that did not run because they are not built yet (one per check and screen). Build the screen, or switch it off in the check's **Settings** → **Screens**. |
| `needs-review` | Number of AI checks that couldn't run because the AI service was unavailable. They don't fail the run; the step logs a warning and the job summary lists them. |
| `report-url` | Link to the full report in DontBreak. |

## Gate behavior

With `wait: 'true'` (the default), the job step:

- exits **0** when every check in the group passes,
- exits **non-zero** when the run ends `failed` or `cancelled`, when it is `partial` (see [Outputs](#outputs)), or when `timeout-minutes` elapses,
- writes a job summary with the result, pass/fail counts, duration, and a link to the report.

A quota-exhausted or inactive subscription fails the launch immediately with a clear error (HTTP 402), as do invalid credentials (401), a disabled integration (403), and an unknown group (404). The step never reports green unless checks actually ran.

## Fire-and-forget

```yaml
- name: Start DontBreak checks (don't wait)
  uses: dontbreakio/action@v1
  with:
    group-id: 'your-group-uuid'
    api-key: ${{ secrets.DONTBREAK_API_KEY }}
    secret: ${{ secrets.DONTBREAK_SECRET }}
    wait: 'false'
```

The step succeeds as soon as the group is launched (`status` output is `running`); results arrive via your DontBreak Slack/email alerts, or poll them yourself:

```bash
curl -H "Authorization: Bearer $DONTBREAK_API_KEY" \
  -H "Accept: application/json" \
  https://app.dontbreak.io/api/results/run/{run-id}
```

## Using outputs

```yaml
- name: Run DontBreak checks
  id: checks
  uses: dontbreakio/action@v1
  with:
    group-id: 'your-group-uuid'
    api-key: ${{ secrets.DONTBREAK_API_KEY }}
    secret: ${{ secrets.DONTBREAK_SECRET }}

- name: Show report link
  if: always()
  env:
    STATUS: ${{ steps.checks.outputs.status }}
    REPORT: ${{ steps.checks.outputs.report-url }}
  run: echo "Checks finished with $STATUS — $REPORT"
```

## Security

- Always pass `api-key` and `secret` from GitHub secrets — never commit them.
- Regenerating credentials in DontBreak invalidates the old pair immediately; update your repository secrets when you rotate.
- The action has zero runtime dependencies and never logs your credentials.

## Requirements

- A DontBreak account on a plan or its free trial (each check in the group uses one run per screen).
- A GitHub Actions key made under **More → CI/CD pipelines**.

## License

[ISC](LICENSE)
