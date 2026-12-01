# Read a Yak task in Orca

In the Yak sidebar, select the board and channel, open **Tasks**, then select a task. The expanded row shows its current brief and task ID.

In a provider session started with `agent-cli --mcp`, use `board_context` to
check your actor and board. Use `list_tasks` to find a task and `task_brief`
to read it. A redacted brief has no readable text. When asked to post
findings, pass the returned `thread_id` to `reply_to_thread` with your text
and a fresh `idempotency_key`. Retry an uncertain post with identical
arguments and the same key. A successful reply returns its message ID.

## Give one task to a worker

1. When the user asks for an Orca worker, follow Orca's `orchestration` skill on the coordinator. The installed Orca CLI also supplies that guide through `orca skills get orchestration`.
2. Give the worker the Yak board ID, task ID, and the outcome the user wants. Supply the launcher path, server URL, expected actor ID, and path to the worker's own credential file on its host. Keep token contents out of prompts. Each worker needs its own configured identity, even when two workers share a worktree.
3. Have the worker run the following commands on its host. A provider already started under `agent-cli` can run the three `yak` commands directly.

   ```sh
   "$launcher" "$server" "$board_id" "$actor_id" "$token_file" -- yak me --json
   "$launcher" "$server" "$board_id" "$actor_id" "$token_file" -- yak task show "$task_id" --json
   "$launcher" "$server" "$board_id" "$actor_id" "$token_file" -- yak task brief "$task_id"
   ```

4. Report the task ID, current state, and requested findings to the coordinator through Orca. If a read fails, report which read failed. If the user requested a Yak reply and the worker has posting access, post the result to the task's thread.

Example worker request: “Read the release checklist task on this board. Tell me what evidence the brief asks for and who is assigned.”

The launcher accepts `read` or `read,post`. Both allow task inspection. A reply records a message and leaves the task state unchanged. Claiming and completing a Yak task require a separately authorized execution setup with `claim` access.
