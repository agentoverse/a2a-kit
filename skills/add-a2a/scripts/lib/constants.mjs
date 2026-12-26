// Names and numbers that every part of the tester shares.

export const KIT_VERSION = '0.5.0';
export const DEFAULT_PROFILE_ID = 'a2a-1.0';
export const KIT_SCHEMA_VERSION = 1;

// Defaults. Command-line options change some of them; only a caller of run() that passes `deps` (the tests) can change
// the rest. The numbers that belong to a platform (syncLimitSeconds and so on) have no option: see platform.mjs.
export const DEFAULT_LIMITS = Object.freeze({
  // One request that should be answered at once: the card, GetTask, CancelTask, error probes. --timeout-seconds
  requestTimeoutSeconds: 30,
  // One message, from sending it until its final answer, by waiting or by polling. --task-seconds
  taskSeconds: 300,
  // No new check starts after this time. Time spent in long-running scenarios does not count. --run-seconds
  runDeadlineSeconds: 1800,
  // One reply of a call. --max-reply-mb
  maxReplyBytes: 10 * 1024 * 1024,
  // The body of the oversized request. --big-body-mb
  bigBodyBytes: 5 * 1024 * 1024,
  maxTotalBytes: 200 * 1024 * 1024,
  maxCardBytes: 1024 * 1024,
  cardTimeoutSeconds: 30,

  // Agentoverse only.
  syncLimitSeconds: 205,
  platformCardTimeoutSeconds: 10,
  sendTimeoutSeconds: 30,
  pollDeadlineSeconds: 60,
  // A test message that takes longer than this gets a warning: it is only a part of the check that has the limit above.
  slowTestMessageSeconds: 40,
  platformReplyBytes: 262144,
  // Task transport: the step budget of the card (default 600, at most 1500), plus this much grace.
  taskBudgetDefaultSeconds: 600,
  taskBudgetMaxSeconds: 1500,
  taskGraceSeconds: 60,

  // A cancel scenario waits this long for the work to begin, then lets it run this long, before it cancels.
  cancelStartSeconds: 30,
  cancelAfterSeconds: 2,
  cancelWaitSeconds: 10,
  cancelSettleSeconds: 2,
  // An answer to CancelTask that takes longer than this gets a warning. Without an answer in requestTimeoutSeconds it fails.
  slowCancelSeconds: 6,
  // --work-count: the pause between two readings that must be equal before a job is sent.
  workCountPauseMs: 1000,
  // A message that takes this much longer than three times its usual time gets a warning: it may have waited for other work.
  slowNextMs: 2000,
  // How long a quick message may take while a slow job runs in another conversation.
  besideJobSeconds: 10,
  // How long a plain repeat of a running message is watched. An agent that does not wait comes back sooner.
  repeatWaitSeconds: 3,
  // A behaviour scenario that took at least this long can serve as the running job for a second message.
  runningJobMs: 300,
  // A caller hangs up after this long, or after half the time the job needs, whichever comes first.
  hangUpSeconds: 1,
  // How long a quick job may take when the caller hung up before, or while somebody else's question is open.
  patienceSeconds: 30,
  // After a follow-up a slow agent may still show its old question. When it stays unchanged this long, it counts as the answer.
  followUpGraceSeconds: 30,
  // How long a stream may stay open after the task has ended.
  streamCloseSeconds: 5,
  // A send with returnImmediately that is held longer than this gets a warning.
  heldSendSeconds: 5,
  // A long-running scenario that ends sooner than this did not exercise the time limit. The report says so.
  timeLimitExerciseSeconds: 5,
  concurrentRecheckMs: 1000,
  pollIntervalMs: 500,
  maxPollIntervalMs: 3000,
  maxRedirects: 3,
  maxScenarioFileBytes: 1024 * 1024,
});

export const TASK_STATES = {
  TASK_STATE_SUBMITTED: 'submitted',
  TASK_STATE_WORKING: 'working',
  TASK_STATE_COMPLETED: 'completed',
  TASK_STATE_FAILED: 'failed',
  TASK_STATE_CANCELED: 'canceled',
  TASK_STATE_INPUT_REQUIRED: 'input-required',
  TASK_STATE_REJECTED: 'rejected',
  TASK_STATE_AUTH_REQUIRED: 'auth-required',
};
export const FINAL_STATES = new Set(['completed', 'failed', 'canceled', 'rejected']);
export const STOP_STATES = new Set([...FINAL_STATES, 'input-required', 'auth-required']);

// The scenario file uses the wire names. Inside the tester the short names are used.
export const EXPECT_STATE_NAMES = new Map([...Object.entries(TASK_STATES), ['JSONRPC_ERROR', 'error']]);
const WIRE_NAME = new Map([...EXPECT_STATE_NAMES].map(([wire, short]) => [short, wire]));
export const wireName = (s) => WIRE_NAME.get(s) || s;

export const KINDS = ['failure', 'needs-input', 'non-interactive', 'duplicate', 'long-running', 'cancel', 'behaviour'];
export const KIND_CHECK = {
  failure: 'kit.failure',
  'needs-input': 'kit.needs-input',
  'non-interactive': 'kit.non-interactive',
  duplicate: 'kit.duplicate',
  'long-running': 'kit.time-limit',
  cancel: 'kit.cancel',
  behaviour: 'kit.behaviour',
};

export const GREETING = 'Hello. This is a harmless connection test. Please reply with a short greeting.';
export const OTHER_VERSIONS = ['0.3', '1.1', '99.0'];
export const CONCURRENT_SENDS = 8;

export class UsageError extends Error {}
