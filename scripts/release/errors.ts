/** The release was refused before anything changed. */
export class Refusal extends Error {}
export class UsageError extends Error {}
/** Something was written before the failure; the message says what and how to continue. */
export class PartialFailure extends Error {}
/** Git or GitHub could not be read. This says nothing about the release itself. */
export class Unavailable extends Error {}
