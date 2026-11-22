/**
 * Bun flags for a process whose working directory is a reviewed checkout.
 *
 * Bun loads `<cwd>/bunfig.toml` (including its `preload` modules) and
 * `<cwd>/.env*` before the entrypoint runs. An absolute script path and an
 * explicit spawn environment do not change that. Started in a checkout without
 * these flags, a Bun process executes pull-request code and takes pull-request
 * environment before any hardening of its own: inside the review sandbox that is
 * while the credential envelope is still readable on stdin, and for a host
 * helper it is outside the sandbox altogether.
 *
 * `--config` replaces the discovered bunfig with an empty one and
 * `--no-env-file` disables dotenv loading. They must precede the entrypoint.
 */
export const BUN_UNTRUSTED_CWD_ARGS = ["--config=/dev/null", "--no-env-file"] as const;

/**
 * Directory the sandboxed review process starts in: the sandbox's private,
 * empty runtime directory, never the checkout.
 *
 * The flags above stop Bun's own loaders, but the pinned SDK environment module
 * parses `<cwd>/.env*` again when it is first imported and installs those values
 * into the process environment. Starting outside the checkout leaves that loader
 * nothing to read; the review process changes into the checkout only after its
 * static import graph, which includes that module, has been evaluated.
 */
export const REVIEW_PROCESS_START_DIRECTORY = "/tmp/runtime";
