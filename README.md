# FroggyAI Company Conversation Archive

This branch is reserved for the Company system's durable conversation and audit archive.

## Access boundary

- The orchestration backend is the only component allowed to append archive records.
- Company agents must not receive Git credentials, branch write access, or archive read access.
- Agents submit proposed events to the orchestrator; the backend validates, timestamps, sequences, redacts, and persists them.
- The Company Console is a separately authenticated read-only viewer.
- Never store passwords, access tokens, private keys, session cookies, or other credentials here.
- Never store private model reasoning. Archive only messages intentionally communicated between agents, user-visible progress, decisions, tool-call metadata, and actual tool results.

## Conversation fidelity

Every communicated agent message is a separate ordered event. Preserve the exact message text, speaker identity, task ID, event ID, and server timestamp. Do not replace the transcript with summaries. Tool calls and tool results are separate events and must reflect real executions.

## Record format

Conversation files use newline-delimited JSON (JSONL), one event per line. Each event follows this shape:

```json
{
  "schema_version": 1,
  "event_id": "unique-id",
  "sequence": 1,
  "timestamp": "2026-01-01T00:00:00.000Z",
  "task_id": "task-id",
  "type": "agent_message",
  "agent_id": "M1",
  "agent_name": "Arthur",
  "content": "A message actually sent by this agent."
}
```

Allowed event types include `task_created`, `agent_message`, `tool_call_started`, `tool_call_finished`, `file_change`, `test_result`, `review_decision`, and `task_status`. Event payloads must be validated against an allow-list before persistence.

## Append and integrity rules

- Use monotonically increasing per-task sequence numbers and unique event IDs.
- Append new records; do not rewrite earlier transcript lines during normal operation.
- Failed writes must be retried idempotently using the event ID.
- Record failed tool calls and permission denials as events too.
- Redact secrets before an event is committed.
- Keep the archive backend-owned. Do not treat this branch as an agent workspace.

## Implementation status

This branch establishes the archive contract only. It does not mean the 15-agent development team, backend event writer, or Company Console is already implemented or running. Those components must be added and tested on the application branch before real conversations appear here.
