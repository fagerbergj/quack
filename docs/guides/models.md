# Configure model providers

This guide explains how to declare LLM providers and model limits in `deployment.json`, hide non-chat models from live discovery, bound GPU concurrency with `@quack/capacity`, and control how sessions pick a model.

## Step 1: Declare providers in `deployment.json`

Add each provider under `providers` in `deployment.json` and optionally set a fallback `defaultModel`:

```json
{
  "providers": {
    "local": {
      "baseUrl": "http://llm-swap:11436/v1",
      "apis": ["openai-completions", "systemone"],
      "capacity": 4,
      "models": {
        "qwen4-35b": {
          "contextWindow": 262144,
          "maxTokens": 32768,
          "reasoning": true,
          "images": true,
          "price": { "input": 0.06, "output": 0.36, "cacheRead": 0.003 }
        },
        "clef": {
          "api": "systemone",
          "contextWindow": 16384,
          "images": true,
          "capacity": 1,
          "price": { "input": 0.24 }
        }
      },
      "hide": ["qwen3-embed", "clef-flash"]
    }
  },
  "defaultModel": "local/qwen4-35b"
}
```

Set the API key environment variable for every configured provider (`QUACK_<PROVIDER_UPPER>_API_KEY` by default, or `apiKeyEnv` when overridden). For local routers that do not require auth, pass any non-empty placeholder such as `QUACK_LOCAL_API_KEY=none`.

## Step 2: Understand model discovery and `hide`

Quack builds the available session model list by combining hand-written entries under `providers.<id>.models` with models returned by `GET {baseUrl}/models` (excluding decision models such as `api: "systemone"` and embedding models):

- **Caching** - The distributor caches discovery results for 60 seconds (or 5 seconds after a listing failure) and shares in-flight requests.
- **Peer alias matching** - A listed ID matching a hand-written name or ending in `/<name>` (for example, `jaison/qwen3.8-27b` matching `qwen3.8-27b`) uses the hand-written limits and runs under the hand-written name.
- **Hidden models** - Add embedding models or judge-only endpoints to `hide` so they never appear in the composer model picker.
- **Listed-only fallback limits** - A discovered model with no hand-written entry runs as `<provider>/<listed-id>`, reading context limits from `meta.n_ctx`, `context_length`, or `max_model_len` (defaulting to a 32k context window and 8k max output tokens).

## Step 3: Set concurrency capacity

Mount `"capacity": {}` under `extensions` and set `capacity` (positive integer) on each GPU-backed provider, with optional per-model `capacity` overrides under `providers.<id>.models.<modelId>.capacity` (positive integer for a dedicated bucket, `0` to opt out of the provider limit, or omitted to inherit the provider bucket). Every session and classifier call acquires a lease from `@quack/capacity` before calling a gated model and releases it when the call finishes or pauses on a human approval/question. Sessions waiting for a slot display a `Waiting…` state in the web UI and Sessions API.

## How sessions pick a model

When a session starts a run, Quack picks the first available model in this order:

1. **Session pick** - Set in the composer model picker or via `PATCH /sessions/{key}` (`{ "model": "provider/model" | null }`).
2. **Agent bundle `model`** - Optional `model` field in `agents/<name>/agent.json`.
3. **Settings default** - Set on `#/settings` or via `PATCH /settings` (`{ "defaultModel": "provider/model" | null }`), persisted in `settings.json` inside `QUACK_DATA_DIR`.
4. **Deployment `defaultModel`** - Fallback in `deployment.json`.
5. **First available model** - Used when `defaultModel` is unset on a fresh install.

Changing a session pick or Settings default applies immediately for idle sessions and on the next run for busy sessions. Judge models (`judgeModel`, `decisionModel`) and extension models (`embedModel`, `visionModel`) follow their own config fields and are unaffected by session model picks.

## Verification

- **List resolved models** - Run `curl -s http://<quack-host>/models | jq` and confirm expected chat models appear while `hide` entries and `systemone` providers are excluded.
- **Validate config** - Run `node packages/runtime/src/validate.ts` and confirm `defaultModel` resolves against a configured provider with `0 failed`.
- **Check Settings UI** - Open `#/settings` in the browser and verify you can view and switch the default model.
