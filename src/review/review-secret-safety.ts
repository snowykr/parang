import { createHash } from "node:crypto";

export type ReviewSecretKind =
  | "pem_private_key"
  | "github_token"
  | "aws_access_key"
  | "aws_secret_key"
  | "provider_api_key"
  | "slack_token"
  | "credential_literal";

export interface ReviewSecretOmission {
  readonly path: string;
  readonly kind: ReviewSecretKind;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ReviewSecretScan {
  readonly omissions: readonly ReviewSecretOmission[];
  readonly omissionLimitExceeded: boolean;
}

/** Deliberately contains no input, validation issue, or secret-bearing property name. */
export class UnsafeReviewSecretError extends Error {
  constructor() {
    super("Review source omitted because it contains credential material");
    this.name = "UnsafeReviewSecretError";
  }
}

const omissionLimit = 8_192;
const maximumBytes = 3 * 8 * 1_024 * 1_024 + 4_096;
const credentialSuffixes = [
  "api_key",
  "apikey",
  "access_token",
  "auth_token",
  "token",
  "password",
  "passwd",
  "client_secret",
  "secret",
];
const awsSecretKey = /^(?:aws[_-]?)?secret[_-]?access[_-]?key$/i;
const literalCharacters = /^[A-Za-z0-9_+/.=~!@$%^&*?:,;-]{20,4096}$/;
const privateKeyTypes = ["", "RSA ", "EC ", "DSA ", "OPENSSH ", "ENCRYPTED "] as const;
const patterns: readonly [ReviewSecretKind, RegExp][] = [
  ["github_token", /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
  ["aws_access_key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["provider_api_key", /\bsk-(?:proj-|svcacct-|ant-[A-Za-z0-9]+-)?[A-Za-z0-9_-]{20,}\b/g],
  ["slack_token", /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g],
];
const assignment = /\b([A-Za-z][A-Za-z0-9_-]{0,127})["']?\s*[:=]\s*(["'`])([^\s"'`\\]{20,4096})\2/g;
const awsAssignment =
  /\b(?:aws[_-]?)?secret[_-]?access[_-]?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Only credential-named, long opaque literals qualify; identifiers and prose do not. */
function opaqueLiteral(value: string): boolean {
  if (!literalCharacters.test(value) || !/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) return false;
  const frequencies = new Map<string, number>();
  for (const character of value) frequencies.set(character, (frequencies.get(character) ?? 0) + 1);
  if (frequencies.size < 10) return false;
  let entropy = 0;
  for (const count of frequencies.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy >= 3.5;
}

function credentialName(value: string): boolean {
  // Prefixes are common (service_api_key), but parsing them must remain linear
  // even for a hostile identifier consisting of many underscore-separated words.
  const normalized = value.replace(/-/g, "_").toLowerCase();
  return credentialSuffixes.some((suffix) => normalized === suffix || normalized.endsWith(`_${suffix}`));
}

/**
 * Enumerated high-confidence signatures, not a claim to recognize every secret.
 * Locators describe JSON members, never source.path values. A secret-bearing or
 * non-identifier key uses a JSONPath wildcard so its name cannot leak via audit.
 */
export function scanReviewSecrets(value: unknown): ReviewSecretScan {
  const omissions: ReviewSecretOmission[] = [];
  const ancestors = new Set<object>();
  let omissionLimitExceeded = false;
  let nodes = 0;
  let bytes = 0;
  const text = (input: string, path: string, key?: string): boolean => {
    let found = false;
    const spans = new Set<string>();
    const retain = (secret: string, kind: ReviewSecretKind, offset: number): void => {
      found = true;
      const span = `${offset}:${secret.length}`;
      if (spans.has(span)) return;
      spans.add(span);
      if (omissions.length === omissionLimit) {
        omissionLimitExceeded = true;
        return;
      }
      omissions.push({ path, kind, sha256: digest(secret), bytes: Buffer.byteLength(secret) });
    };
    // Scan each finite PEM label linearly; repeated unterminated headers must
    // not turn a bounded source into quadratic regex backtracking.
    for (const type of privateKeyTypes) {
      const begin = `-----BEGIN ${type}PRIVATE KEY-----`;
      const end = `-----END ${type}PRIVATE KEY-----`;
      let offset = input.indexOf(begin);
      while (offset !== -1) {
        const finish = input.indexOf(end, offset + begin.length);
        if (finish === -1) break;
        retain(input.slice(offset, finish + end.length), "pem_private_key", offset);
        if (omissionLimitExceeded) return found;
        offset = input.indexOf(begin, finish + end.length);
      }
    }
    for (const [kind, pattern] of patterns) {
      for (const match of input.matchAll(pattern)) {
        retain(match[0], kind, match.index!);
        if (omissionLimitExceeded) return found;
      }
    }
    for (const match of input.matchAll(awsAssignment)) {
      retain(match[1]!, "aws_secret_key", match.index! + match[0].lastIndexOf(match[1]!));
      if (omissionLimitExceeded) return found;
    }
    if (key && awsSecretKey.test(key) && /^[A-Za-z0-9/+=]{40}$/.test(input)) retain(input, "aws_secret_key", 0);
    for (const match of input.matchAll(assignment)) {
      if (credentialName(match[1]!) && opaqueLiteral(match[3]!))
        retain(match[3]!, "credential_literal", match.index! + match[0].lastIndexOf(match[3]!));
      if (omissionLimitExceeded) return found;
    }
    if (key && credentialName(key) && opaqueLiteral(input)) retain(input, "credential_literal", 0);
    return found;
  };
  const visit = (item: unknown, path: string, depth: number, key?: string): void => {
    if (omissionLimitExceeded) return;
    if (++nodes > 100_000 || depth > 64) throw new Error("Review secret scan structural limit exceeded");
    if (typeof item === "string") {
      bytes += Buffer.byteLength(item);
      if (bytes > maximumBytes) throw new Error("Review secret scan byte limit exceeded");
      text(item, path, key);
    } else if (typeof item === "object" && item !== null) {
      if (ancestors.has(item)) throw new Error("Review secret scan requires acyclic JSON");
      const array = Array.isArray(item);
      if (!array && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
        throw new Error("Review secret scan requires plain JSON objects");
      const keys = Object.keys(item);
      if (keys.length > 100_000 || (array && item.length !== keys.length))
        throw new Error("Review secret scan collection limit exceeded");
      ancestors.add(item);
      for (const [index, name] of keys.entries()) {
        bytes += Buffer.byteLength(name);
        if (bytes > maximumBytes) throw new Error("Review secret scan byte limit exceeded");
        if (array && name !== String(index)) throw new Error("Review secret scan requires JSON arrays");
        const property = Object.getOwnPropertyDescriptor(item, name);
        if (!property || !("value" in property)) throw new Error("Review secret scan forbids accessors");
        const unsafeName = !array && text(name, `${path}.*`);
        const child = array
          ? `${path}[${index}]`
          : !unsafeName && /^[A-Za-z_$][A-Za-z0-9_$]{0,47}$/.test(name)
            ? `${path}.${name}`
            : `${path}.*`;
        visit(property.value, child, depth + 1, name);
        if (omissionLimitExceeded) break;
      }
      ancestors.delete(item);
    } else if (item !== null && typeof item !== "boolean" && !(typeof item === "number" && Number.isFinite(item))) {
      throw new Error("Review secret scan requires JSON values");
    }
  };
  visit(value, "$", 0);
  return { omissions, omissionLimitExceeded };
}

export function detectReviewSecrets(value: unknown): readonly ReviewSecretOmission[] {
  return scanReviewSecrets(value).omissions;
}
