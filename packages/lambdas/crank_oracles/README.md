# crank_oracles

AWS Lambda (`dev-crank-oracles`, us-east-1, profile `kairos`) that cranks the
on-chain oracles. Driven by an EventBridge Scheduler that invokes it once per
minute; on `:00`/`:30` it also runs `updateRateIndex()` and `crankTWAROracles()`.

## ⏸️ Schedule currently PAUSED (disabled 2026-06-19)

The EventBridge schedule `dev-crank-oracles-schedule` is set to **`State: DISABLED`**
— the lambda is not being invoked (no RPC usage, no gas spend, no error logs).

Reasons it was paused:
- The lambda isn't in active use right now.
- `updateRateIndex()` fails with `BAD_DATA` because `SWAP_CORE_ABI` in
  `constants.ts` is stale vs. the deployed Base SwapCore
  (`0xD8F2639cEf2602D63f27596DfD6Dfb3Fc4Eb8f96`) — the `Market` struct changed
  in a redeploy. **Update that ABI (and the `market.isPaused` → `market.terminated`
  check in `updateRateIndex`) before running again.**

A disabled schedule costs nothing (you only pay per invocation) and re-enables instantly.

### Re-enable it exactly as it was

Restores the every-minute schedule with the same target, role, and retry policy:

```bash
aws scheduler update-schedule \
  --name dev-crank-oracles-schedule \
  --profile kairos --region us-east-1 \
  --state ENABLED \
  --schedule-expression 'cron(* * ? * * *)' \
  --schedule-expression-timezone 'America/New_York' \
  --flexible-time-window 'Mode=OFF' \
  --target 'Arn=arn:aws:lambda:us-east-1:453229563488:function:dev-crank-oracles,RoleArn=arn:aws:iam::453229563488:role/kairos-eventbridge-scheduler-role,RetryPolicy={MaximumEventAgeInSeconds=86400,MaximumRetryAttempts=185}'
```

Verify:

```bash
aws scheduler get-schedule --name dev-crank-oracles-schedule --profile kairos --region us-east-1 \
  --query '{State:State,Cron:ScheduleExpression,Tz:ScheduleExpressionTimezone}'
```

> ⚠️ Note: running `./deploy/deploy.sh dev` re-creates the schedule as **ENABLED**
> by default. After a deploy while paused, re-disable with the same command but
> `--state DISABLED`.

To pause again, use the re-enable command above with `--state DISABLED`.
