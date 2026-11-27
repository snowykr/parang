import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every test process owns a fresh key; no reusable private key is committed.
const directory = mkdtempSync(join(tmpdir(), "parang-test-tls-"));
export const testCertificatePath = join(directory, "cert.pem");
export const testKeyPath = join(directory, "key.pem");
const generated = Bun.spawnSync(
  [
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Parang test fixture only",
    "-addext",
    "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
    "-keyout",
    testKeyPath,
    "-out",
    testCertificatePath,
  ],
  { stdout: "pipe", stderr: "pipe" },
);
if (generated.exitCode !== 0) {
  rmSync(directory, { recursive: true, force: true });
  throw new Error("OpenSSL is required to generate ephemeral TLS test fixtures");
}
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
export const testTls = {
  cert: readFileSync(testCertificatePath, "utf8"),
  key: readFileSync(testKeyPath, "utf8"),
};
