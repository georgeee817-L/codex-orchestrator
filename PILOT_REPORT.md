# Windows pilot results

The pre-plugin pilot exercised the core runner and verifier with a signed-in Codex CLI on Windows. The original pilot recorded the following observations.

| Exercise | Observed outcome |
|---|---|
| Multiline Chinese input, quotes and repeated task ID | Input survived the handoff. Repeating the same task returned the existing result. |
| Long review, timeout and cancellation | A review ran for about eight minutes. A deliberately short timeout preserved the isolated worktree. Concurrent work on the locked project was rejected. |
| File boundaries | The configured Windows sandbox denied an attempted out-of-scope write. Independent change verification checked the delivery scope. |
| Integration and resume | A producer/consumer contract mismatch was detected. The corrected candidate passed. A follow-up recovered the intended conversation context. |

These observations apply to the original pilot environment. Testing a new installation should also cover the installed plugin, CLI version, sandbox implementation and process cancellation.
