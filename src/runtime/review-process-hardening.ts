/**
 * Applies `/proc` hardening before the review child resolves any credential.
 *
 * The pinned SDK's environment module loads `<GJC_CODING_AGENT_DIR>/.env` into
 * `process.env` while it is imported, so a call inside `runReviewProcess` would
 * leave a window in which this process had already read provider secrets but
 * was still inspectable through `/proc/<pid>/{environ,mem,root,fd}`. ESM
 * evaluates a module's dependencies in import order, so importing this module
 * first in `gjc-review-process.ts` runs `PR_SET_DUMPABLE=0` before the
 * `@gajae-code/ai` graph loads: the same loader reads the same files, so
 * resolution semantics are unchanged and only the exposed window closes.
 */
import { DUMPABLE_HARDENING_FAILURE_NOTICE, disableProcessDumpable } from "./process-hardening.js";

/** Hardening result at module load; the cached backstop call returns the same value. */
export const REVIEW_PROCESS_HARDENED = disableProcessDumpable();
if (!REVIEW_PROCESS_HARDENED) process.stderr.write(`${DUMPABLE_HARDENING_FAILURE_NOTICE}\n`);
