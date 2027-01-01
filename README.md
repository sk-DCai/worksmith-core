# Worksmith Core

What happens when an agent asks for approval, pauses, and receives the same answer twice? Worksmith records decisions alongside the tool calls they belong to. When a turn resumes, it checks the conversation for a result that already settled the request.

## Trace an approval

1. The [protocol tests](packages/protocol/test/approval-settlement.test.ts) define when a request is settled.
2. The [resume logic](packages/agent-core/src/turn-loop/turn-approval-resume.ts) decides which responses still need processing.
3. The [replay tests](packages/agent-core/src/turn-loop/__tests__/turn-approval-resume.test.ts) cover repeated decisions and a harder case where a later request reuses an earlier call ID.

The [turn loop](packages/agent-core/src/turn-loop/run-agent-turn.ts) brings together model calls, tool execution and recovery. This repository includes the runtime and its shared protocol. The desktop application and hosted services are separate.

## Local checks

The commands below typecheck and test both packages. The tests run with local fixtures and require no provider accounts.

Use Node.js 24.15 or later in the 24.x series and `pnpm@11.5.1`.

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
```

## License

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES) for the included dependencies and adapted code.

## About this history

This public extract follows changes to the selected components on the main branch. It preserves dates for the included revisions. The export filters private material, replaces commit messages with file summaries and uses non-deliverable addresses for historical contributors. These changes produce new commit IDs. The local checks above apply to the current version.
