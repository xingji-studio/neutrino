# Prompt caching

Neutrino preserves the full task instructions and uses provider prompt caching to reuse unchanged input prefixes. It does not cache model answers or replace fresh file reads, commands, approvals, or independent verification with prior results.

## Request layout

Standard keeps its system instructions, tool schema and execution history across plan steps. It appends the active step as a runtime notice. The initial completion requirement stays fixed in the system prompt while later tool evidence can require completion. Under context or budget pressure, packing retains the newest successful request boundary that fits the hard context and budget limits, then uses remaining room for the original request, active step and recent tool exchanges. Successful request boundaries are matched by message fields, so rebuilding API message objects at a plan handoff retains an unchanged dispatched prefix. The task ledger retains the exact recorded results, including outputs excerpted for the executor. Approval prompts put the original task, risk level and complete proposal before the independent reviewer assignment. Dispatch tracking uses weak references to live message objects.

Standard can use room above its soft packing target to retain a previously dispatched boundary alongside the latest evidence. If the prefix includes earlier chat turns, those messages stay in their original order. Independent completion review appends new evidence and protocol corrections. It can shorten a long reviewer reply before appending it when doing so keeps the previous request intact. The first output-limit retry keeps the previous input when it fits and asks for a concise fresh verdict. A repeated truncation or context-limit error uses a compact cumulative request.

The executor can refer repeated exact file ranges to any earlier authorized read of the same path, including reads no longer present after a context checkpoint. Each reference identifies a full evidence-ledger result and can be expanded with `read_task_evidence`. References match exact line text and version. Within a review, identical checker versions share one source by path and SHA-256, including when the reviewer requests pages. Each check still requires its own dependency assessment and complete source coverage.

Standard can request up to eight JS or TS declarations in one `read_file` call using `symbols: ["Factory.resolve", "getOptions"]`. Names follow the file outline. An exact qualified name takes priority, and a short name must resolve to one scope. The reader scans the full syntax tree even if the first outline page was truncated. It returns numbered source ranges including attached JSDoc and the file hash, up to 256 lines and 16 KiB. To continue, pass the line pairs in `next_ranges` to `ranges` for pages of up to 128 lines and 8 KiB. Use `match` separately to find callers. An ambiguous or missing declaration produces an error before any partial selection is returned.

For budgeted independent reviews, repeated lists of evidence IDs can refer to a preceding check in the same phase. The complete list and both its current and historical subsets must match in order. Each requirement retains its own description and audit flag. The runtime uses the original lists for validation. Standard approval requests keep proposal arguments and the stated reason in separate JSON fields. Historical activity uses compact rows with role, tool name and the same excerpt as before.

Under a shared review reserve, long repeated file reads and successful command and check outputs can reference matching text already shown to the executor, including after a context checkpoint removes the earlier message. A bounded task-local index retains only recent successful output projections. References match exact visible lines and identify the original evidence record, which remains available through `read_task_evidence`. Failed command output is not deduplicated. Short source ranges supply exact text for edits. Review requests include the full original task once and point requirement IDs to their original paragraphs or list items. Reviewers can use chronological operation numbers to retrieve original evidence IDs and exact arguments or results. The global reviewer evaluates the complete request and integrates the focused findings.

Standard plans configurable test and build output around fresh case directories. Each case can directly run a shared checker with the case as its working directory. Declare the checker and relevant implementation files in `input_paths`. The runtime retains the checker version alongside each case's fixtures so independent review can inspect what ran. It rechecks the original input files after execution, so newly generated files can exceed the fixture snapshot limit. The compact evidence index can retain the latest successful workspace allocation so the executor can retrieve its case IDs after a checkpoint. Failed checks identify mutated snapshot paths or unobserved dependencies. On POSIX, a literal stdout or stderr redirect to `/dev/null` does not itself trigger file-write review. The risk assessment still examines the other redirects, commands and destinations.

The TUI and Web/Pro main-agent builders mark the end of the base agent prompt with an internal `cachePrefixLength` hint. The system suffix holds goals, task policies and acceptance criteria. Standard step changes and checkpoints live in the conversation history. The provider receives the prompt text with its ordinary message fields.

For the official Anthropic endpoint (`api.anthropic.com`), the client splits the system text at this boundary and enables three reuse levels:

1. An explicit breakpoint after the last tool definition.
2. An explicit breakpoint after the static system prefix.
3. Top-level automatic caching for the growing conversation.

This keeps the tool/static prefix reusable when a new task, plan step, plugin suffix, or conversation compaction changes later content. Unmarked callers still get tool, system, and conversation caching. Original signed thinking blocks and tool results remain intact. If imported conversation blocks already contain explicit cache controls, that policy takes precedence: Neutrino adds no new controls, avoiding slot-limit and mixed-TTL conflicts.

For the official OpenAI endpoint (`api.openai.com`), older GPT and o-series models receive a deterministic `prompt_cache_key`. The key hashes the model, tool definitions, and up to 4,096 characters of the stable initial system prefix. It excludes user messages and changing suffixes. It contains no plaintext prompt or API key. GPT-5.6 and later use their automatic routing without an added key.

Custom OpenAI/Anthropic-compatible endpoints receive no new provider-specific cache fields. DeepSeek retains its existing automatic prefix-caching protocol. Tool ordering, sampling, reasoning effort, output limits, and provider retention settings are unchanged.

## Accounting and measurement

Anthropic reports uncached input, cache reads, and cache writes separately. Neutrino includes all three in `UsageInfo.prompt`, context tracking, and task token budgets. Opt-in diagnostic `provider_attempt_end` events include:

- `input_tokens`: total input, including cache reads and writes.
- `cached_input_tokens`: provider-reported cache reads or total input minus reported misses when only misses are available.
- `cache_creation_input_tokens`: provider-reported cache writes, when supplied.

Aggregate token hit rate as `sum(cached_input_tokens) / sum(input_tokens)` across the same measured requests. Missing or conflicting cache counts make the full-run rate unknown. Partial streaming usage updates retain previously reported cache counters.

The official comparison reports input and hit counts for planning, execution, approval, review and reporting. It also reports whether a checkpoint was budget-limited and retained a prior request boundary. The gateway ledger supplies the full-run counts.

The benchmark gateway compares complete wire messages with the last 12 successfully metered requests on the same API protocol and with identical system, tool, and relevant request settings. It matches up to 2,048 messages per request and records only counts, byte lengths, and the matching prior attempt ID. Prompt fingerprints stay in memory. When the entire earlier prompt is an exact message prefix, `prompt_prefix_usage.prior_input_shortfall_proxy` sums the positive difference between that earlier input count and the current cache hit count. Token boundaries and provider serialization can still affect this estimate. Official cache hit rates continue to use provider-reported counts.

Run the offline transport regression with:

```sh
npm run test:prompt-cache
```

The regression captures mocked requests and checks prefix stability, task and hook boundaries, append-only history, signed blocks, imported cache policies, provider compatibility, and streaming/non-streaming accounting. It makes no external provider calls and does not establish a live hit-rate improvement. A production comparison must use matched workloads, models, effort, and context settings, recording cache reads/writes, total input, latency, and realized cost before and after the change.

Caching still depends on provider minimum prefix lengths, routing/load, and expiry. The Anthropic policy uses the provider's default five-minute cache lifetime, with an initial cache-write charge; it neither prewarms the cache nor opts into longer retention.

Provider references, checked November 25, 2026:

- [Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- [DeepSeek context caching](https://api-docs.deepseek.com/guides/kv_cache/)
