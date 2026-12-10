# Internal operation events

`src/host/events.ts` owns the internal `operation.state` contract. It is not part of the public channel SDK.

- The runtime assigns one `operationId` per accepted application startup attempt. Requests joining an already-running start do not create a second operation; retries after completion get a new ID.
- The runtime emits `running/starting`, then `running/health` when startup succeeds, and one terminal `succeeded` or `failed` event. Failure includes the phase and a bounded diagnostic; success includes preview URLs. Producers must not emit further updates after a terminal event.
- TUI updates one card per operation ID. Interactive Console prints terminal results only. Host logs preserve the stage transitions. Standalone workspace commands are unchanged.
- Channel completion delivery and follow-up scheduling retain their existing paths; operation events do not independently send another channel message. Sandbox startup still uses its existing progress aggregation path. Neither uses the assistant reply stream.
- Do not infer operation identity or status from human-readable text. Extend the typed event contract before adding another operation type.

## Delivery boundary

- Interactive CLI/TUI submissions and automatic startup have no outbound channel. A connected channel does not opt local input or system progress into forwarding.
- Channel ingress binds the submitting plugin ID and original chat. Runtime follow-ups retain both; only the matching Host connection can send or enqueue channel notifications. Outboxes remain scoped to the configured channel account.
- Task notices are published to the Host event bus independently of channel delivery, including local terminal results.
