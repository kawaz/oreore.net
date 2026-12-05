# oreore.net

Free TLS certificate for localhost development.

https://oreore.net

## What is this?

oreore.net provides wildcard DNS records that resolve to `127.0.0.1` / `::1` and a free TLS certificate, so you can use HTTPS on your local development server without any configuration.

### DNS Records

| Domain pattern | Resolves to |
|---|---|
| `*.oreore.net` | `127.0.0.1` / `::1` |
| `*.lo.oreore.net` | `127.0.0.1` / `::1` |
| `*.localhost.oreore.net` | `127.0.0.1` / `::1` |

### Certificate Endpoints

| Path | Description |
|---|---|
| `/all.pem.json` | JSON bundle `{"cert":"...","key":"..."}` (recommended) |
| `/key.pem` | Private key |
| `/crt.pem` | Certificate chain |
| `/all.pem` | Cert + key concatenated |

## Quick Start

```bash
json=$(curl -s https://oreore.net/all.pem.json)
echo "$json" | jq -r '.cert' > oreore.net.crt.pem
echo "$json" | jq -r '.key'  > oreore.net.key.pem
```

## Architecture

```
Cloudflare Workers (HTTP) + R2 (cert storage) + GitHub Actions (ACME renewal)
```

- **HTTP requests**: Worker reads certificate from R2 and serves it
- **Certificate renewal**: GitHub Actions runs daily, uses Let's Encrypt (DNS-01 via Cloudflare DNS API)
- **Storage**: R2 stores `all.pem.json` only; other endpoints are derived dynamically

## Certificate renewal

The workflow `.github/workflows/renew-cert.yml` runs every day at 00:00 UTC and runs `scripts/renew-cert.ts`. The script renews the certificate when it has 30 days or less left, and does nothing otherwise.

- **Dependencies**: `scripts/` is a separate package with its own `bun.lock`, so dependency updates of the Worker cannot break the renewal. The workflow pins the Bun version and installs with `--frozen-lockfile`.
- **Keeping the schedule enabled**: GitHub disables scheduled workflows of a public repository after 60 days without activity. When the default branch has had no commit for 45 days, the `keepalive` job pushes an empty commit.
- **Failure notice**: when the renewal fails, the workflow opens an issue titled "Certificate renewal is failing" (or comments on the open one) with the end of the output, and closes it after the next successful run.

### GitHub secrets

| Secret | Description |
|---|---|
| `CF_API_TOKEN` | Cloudflare API token with `Zone / DNS / Edit` on the `oreore.net` zone |
| `CF_ZONE_ID` | Cloudflare zone ID of `oreore.net` |
| `CF_ACCOUNT_ID` | Cloudflare account ID |
| `CF_R2_ACCESS_KEY_ID` | R2 S3-compatible access key ID (Object Read & Write on `oreore-net-certs`) |
| `CF_R2_SECRET_ACCESS_KEY` | R2 S3-compatible secret access key |

Create both Cloudflare tokens without an expiration date: an expired token stops the renewal.

### Re-enabling and running by hand

```bash
gh workflow enable renew-cert.yml -R kawaz/oreore.net
gh workflow run renew-cert.yml -R kawaz/oreore.net
```

## Development

```bash
bun install
bun run dev      # Start local dev server
bun run test     # Run tests
bun run deploy   # Deploy to Cloudflare Workers
```

## License

MIT
