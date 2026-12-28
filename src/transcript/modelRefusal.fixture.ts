/**
 * What Codex writes when the provider refuses the seat's model (#563).
 *
 * CAPTURED from a rollout whose `session_meta.cli_version` is 0.153.4, on 2026-12-28. It is a
 * claim about another program's error format, so the version is part of the fixture.
 *
 * `MODEL_REFUSAL_MESSAGE` is byte-for-byte the `error.message` of the errored `task_complete`:
 * a JSON document carried as a STRING, beside a `codex_error_info` that says only `other`.
 */
export const MODEL_REFUSAL_MESSAGE =
  `{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found","subreason":"model_not_in_accessible_catalog"}}`

export const MODEL_REFUSAL_ERROR = {
  message: MODEL_REFUSAL_MESSAGE,
  codex_error_info: 'other',
}

/**
 * CONSTRUCTED, not captured: another 400 in the same envelope, wearing the refusal's own English.
 *
 * The prose is copied deliberately. A recogniser reading the sentence instead of the code would
 * accept this one, and that is the mistake the negative tests exist to catch.
 */
export const UNRELATED_400_ERROR = {
  message: JSON.stringify({
    type: 'error',
    status: 400,
    error: {
      type: 'invalid_request_error',
      message: "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.",
      code: 'unsupported_parameter',
    },
  }),
  codex_error_info: 'other',
}
