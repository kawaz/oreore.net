import {
  ACME_DIRECTORY_URLS,
  type AcmeAccount,
  AcmeClient,
  type AcmeOrder,
  CertUtils,
  CryptoKeyUtils,
  DnsUtils,
  type DnsTxtRecord,
} from "@fishballpkg/acme";
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { createDnsUpdater } from "./cloudflare-dns";

const RENEWAL_THRESHOLD_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
// Design rationale: the TXT records are confirmed only at the Cloudflare
// name-server instances nearest to the runner (anycast), while Let's Encrypt
// validates from several regions. Waiting a while longer than the library
// default (5s) lets the records reach the other locations first. A daily run
// costs nothing for the extra minute, while a failed validation costs a day.
const DNS_PROPAGATION_GRACE_MS = 60_000;
// Timeout for each polling step (DNS visibility, order ready, order valid).
// The library default (30s) is shorter than Let's Encrypt's processing under load.
const ACME_STEP_TIMEOUT_MS = 180_000;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const ACME_EMAIL = requireEnv("ACME_EMAIL");
const DOMAINS = requireEnv("DOMAINS").split(",");
const CF_API_TOKEN = requireEnv("CF_API_TOKEN");
const CF_ZONE_ID = requireEnv("CF_ZONE_ID");
const CF_ACCOUNT_ID = requireEnv("CF_ACCOUNT_ID");
const R2_BUCKET = requireEnv("R2_BUCKET");

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: requireEnv("CF_R2_ACCESS_KEY_ID"),
    secretAccessKey: requireEnv("CF_R2_SECRET_ACCESS_KEY"),
  },
});

async function getR2Text(key: string): Promise<string | null> {
  try {
    const res = await s3.send(
      new GetObjectCommand({ Bucket: R2_BUCKET, Key: key })
    );
    return (await res.Body?.transformToString()) ?? null;
  } catch (e: unknown) {
    if (e instanceof Error && e.name === "NoSuchKey") return null;
    throw e;
  }
}

async function putR2Text(key: string, body: string): Promise<void> {
  await s3.send(
    new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, Body: body })
  );
}

async function main() {
  const existingJson = await getR2Text("all.pem.json");
  if (existingJson !== null) {
    const { cert } = JSON.parse(existingJson) as { cert: string; key: string };
    const { notAfter } = CertUtils.decodeValidity(cert);
    const remainingMs = notAfter.getTime() - Date.now();
    const remainingDays = Math.floor(remainingMs / MS_PER_DAY);
    if (remainingMs > RENEWAL_THRESHOLD_DAYS * MS_PER_DAY) {
      console.log(
        `Certificate still valid for ${remainingDays} days. Skipping renewal.`
      );
      return;
    }
    console.log(
      `Certificate expires in ${remainingDays} days. Renewing...`
    );
  } else {
    console.log("No existing certificate found. Requesting new certificate...");
  }

  const client = await AcmeClient.init(ACME_DIRECTORY_URLS.LETS_ENCRYPT);

  const existingAccountKey = await getR2Text("acme-account-key.pem");
  let account;
  if (existingAccountKey !== null) {
    log("Restoring existing ACME account...");
    const keyPair =
      await CryptoKeyUtils.importKeyPairFromPemPrivateKey(existingAccountKey);
    account = await client.login({ keyPair });
  } else {
    log("Creating new ACME account...");
    account = await client.createAccount({ emails: [ACME_EMAIL] });
    const { privateKey } = await CryptoKeyUtils.exportKeyPairToPem(
      account.keyPair
    );
    await putR2Text("acme-account-key.pem", privateKey);
  }

  log(`Requesting certificate for: ${DOMAINS.join(", ")}`);
  const { updateDnsRecords, cleanup } = createDnsUpdater(
    CF_API_TOKEN,
    CF_ZONE_ID
  );

  try {
    const { certificate, certKeyPair } = await requestCertificate(
      account,
      DOMAINS,
      updateDnsRecords
    );

    const { privateKey } = await CryptoKeyUtils.exportKeyPairToPem(certKeyPair);

    const certJson = JSON.stringify({ cert: certificate, key: privateKey });
    await Promise.all([
      putR2Text("all.pem.json", certJson),
      putR2Text("key.pem", privateKey),
      putR2Text("crt.pem", certificate),
      putR2Text("all.pem", certificate + "\n" + privateKey),
    ]);

    log("Certificate renewed and uploaded to R2.");
  } finally {
    await cleanup();
  }
}

// The same steps as AcmeWorkflows.requestCertificate of @fishballpkg/acme,
// written out so that a failed order can print why each authorization failed
// (the library's error only carries the order object, which has no reason).
async function requestCertificate(
  account: AcmeAccount,
  domains: string[],
  updateDnsRecords: (records: DnsTxtRecord[]) => Promise<void>
): Promise<{ certificate: string; certKeyPair: CryptoKeyPair }> {
  const order = await account.createOrder({ domains });
  log(`Order created: ${order.url}`);
  try {
    const challenges = order.authorizations.map((authorization) => {
      const challenge = authorization.findDns01Challenge();
      if (challenge === undefined) {
        throw new Error(
          `No dns-01 challenge in authorization ${authorization.url}`
        );
      }
      return challenge;
    });
    const records = await Promise.all(
      challenges.map((challenge) => challenge.getDnsRecordAnswer())
    );
    await updateDnsRecords(records);
    log(`TXT records created: ${records.map((r) => r.name).join(", ")}`);

    await Promise.all(
      records.map(async (record) => {
        await DnsUtils.pollDnsTxtRecord(record.name, {
          pollUntil: record.content,
          nameServerIps: await DnsUtils.findAuthoritativeNameServerIps(
            record.name
          ),
          timeout: ACME_STEP_TIMEOUT_MS,
        });
      })
    );
    log(
      `TXT records visible on the authoritative name servers; waiting ${DNS_PROPAGATION_GRACE_MS / 1000}s before submitting challenges`
    );
    await new Promise((resolve) => setTimeout(resolve, DNS_PROPAGATION_GRACE_MS));

    await Promise.all(challenges.map((challenge) => challenge.submit()));
    log("Challenges submitted");
    await order.pollStatus({ pollUntil: "ready", timeout: ACME_STEP_TIMEOUT_MS });
    log("Order is ready; finalizing");
    const certKeyPair = await order.finalize();
    await order.pollStatus({ pollUntil: "valid", timeout: ACME_STEP_TIMEOUT_MS });
    const certificate = await order.getCertificate();
    log("Certificate issued");
    return { certificate, certKeyPair };
  } catch (e) {
    await logAuthorizationErrors(order);
    throw e;
  }
}

async function logAuthorizationErrors(order: AcmeOrder): Promise<void> {
  for (const authorization of order.authorizations) {
    try {
      const snapshot = await authorization.fetch();
      console.error(
        `Authorization ${authorization.url}: ${JSON.stringify(snapshot)}`
      );
    } catch (e) {
      console.error(`Could not fetch authorization ${authorization.url}:`, e);
    }
  }
}

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

main().catch((e) => {
  console.error("Certificate renewal failed:", e);
  process.exit(1);
});
