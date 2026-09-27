import { z } from "zod/v4";
import { publicationMarkerV2, type PublicationIntentV2Identity } from "../storage/repository-types.js";
import { sha256Hex } from "../contracts/canonical.js";
import { assertQualityPublicationFormat } from "./publication-renderer.js";
import { detectReviewSecrets, UnsafeReviewSecretError } from "./review-secret-safety.js";

const identity = z
  .string()
  .min(1)
  .max(1_024)
  .refine((value) => value.trim() === value, "Identity whitespace is forbidden");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const target = z.enum(["formal_review", "comment_review"]);
const commentReason = z.enum(["self_authored", "not_requested"]);
const verdict = z.enum(["APPROVED", "CHANGES_REQUESTED"]);

/** Host-private admission only: never a model tool argument and never attachable to an existing run. */
export const qualityProductionAdmissionSchema = z
  .strictObject({
    jobId: identity,
    jobClaimToken: identity,
    evidenceEpoch: digest,
    requestEpoch: identity.optional(),
    requestAuthority: z.enum(["assignment", "manual"]),
    manualRequestEpoch: identity.optional(),
    reviewConfigId: identity,
    policyDigest: digest,
    description: z.strictObject({
      observedDescriptionDigest: digest,
      projectionDigest: digest,
      descriptionSnapshotKey: identity,
    }),
    ciFingerprint: digest.optional(),
    observedCiFingerprint: digest,
    admittedViewerLogin: identity,
    publicationTarget: target,
    commentReason: commentReason.optional(),
    requestedPreset: identity,
    profileDigest: digest,
    runtimeDigest: digest,
    promptDigest: digest,
    claimStartedAt: z.number().int().safe().nonnegative(),
  })
  .refine(
    (value) => (value.publicationTarget === "comment_review") === (value.commentReason !== undefined),
    "Only comment review requires a comment reason",
  )
  .refine(
    (value) =>
      value.requestAuthority === "manual"
        ? value.manualRequestEpoch !== undefined && Number.isFinite(Date.parse(value.manualRequestEpoch))
        : value.manualRequestEpoch === undefined,
    "Manual review requires its original explicit request epoch",
  );

export type QualityProductionAdmission = z.infer<typeof qualityProductionAdmissionSchema>;

const publicationIdentitySchema = z.strictObject({
  channel: z.literal("review"),
  repositoryId: identity,
  pullRequestNumber: z.number().int().safe().positive(),
  headSha: commit,
  baseSha: commit,
  verdict,
  evidenceEpoch: digest,
  requestEpoch: identity.optional(),
  ciFingerprint: digest.optional(),
  reviewConfigId: identity,
  policyDigest: digest,
  observedDescriptionDigest: digest,
  projectionDigest: digest,
  descriptionSnapshotKey: identity,
});

/** Shape validation is not admission. Publication boundaries must re-read this authority from the durable store. */
export const publishedQualityAuthoritySchema = z
  .strictObject({
    qualityRunId: z.uuid(),
    sealDigest: digest,
    snapshotDigest: digest,
    admissionDigest: digest,
    body: z.string().min(1),
    bodyDigest: digest,
    identity: publicationIdentitySchema,
    owner: z.strictObject({ jobId: identity, jobClaimToken: identity, jobEpoch: digest }),
    publicationTarget: target,
    viewerLogin: identity,
    commentReason: commentReason.optional(),
  })
  .refine(
    (value) => (value.publicationTarget === "comment_review") === (value.commentReason !== undefined),
    "Only comment review requires a comment reason",
  );

export type PublishedQualityAuthority = Omit<z.infer<typeof publishedQualityAuthoritySchema>, "identity"> & {
  readonly identity: PublicationIntentV2Identity & { readonly channel: "review" };
};

/** Attach host-only routing markers without changing any sealed analysis bytes. */
export function buildQualityPublicationBody(input: PublishedQualityAuthority): string {
  const authority = publishedQualityAuthoritySchema.parse(input);
  assertQualityPublicationFormat(authority.body, authority.identity.verdict);
  if (detectReviewSecrets(authority.body).length) throw new UnsafeReviewSecretError();
  if (sha256Hex(authority.body) !== authority.bodyDigest || /<!--\s*parang:/i.test(authority.body))
    throw new Error("Quality body is inconsistent or contains a reserved publication marker");
  const { requestEpoch, ciFingerprint, ...requiredIdentity } = authority.identity;
  const marker = publicationMarkerV2({
    ...requiredIdentity,
    ...(requestEpoch === undefined ? {} : { requestEpoch }),
    ...(ciFingerprint === undefined ? {} : { ciFingerprint }),
  });
  return `${authority.body}\n\n${marker}${
    authority.publicationTarget === "comment_review"
      ? `\n<!-- parang:gjc-comment-review:${authority.identity.headSha} -->`
      : ""
  }`;
}
