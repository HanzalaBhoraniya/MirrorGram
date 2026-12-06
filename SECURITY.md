# MirrorGram security notes

## Network exposure

MirrorGram stores Telegram account credentials and must be treated as a local,
single-user application.

- The server binds to `127.0.0.1` by default. Setting `APP_URL` no longer opens
  the API on every network interface.
- Remote access requires an explicit opt-in **and** an API token:

  ```env
  MIRRORGRAM_ALLOW_REMOTE=1
  MIRRORGRAM_API_TOKEN=<random secret, at least 16 characters>
  HOST=0.0.0.0
  ```

- API requests can authenticate with `Authorization: Bearer <token>`,
  `X-MirrorGram-Token: <token>`, or the HttpOnly login cookie created at
  `/auth/login`. WebSocket clients use the same checks.
- Loopback mode rejects unexpected `Host` headers and cross-origin mutations,
  which helps prevent DNS-rebinding and drive-by browser requests. Responses
  also deny framing and disable MIME sniffing.
- If remote access is required, put MirrorGram behind HTTPS or a trusted VPN.
  The token is a bearer secret and must not be sent over an untrusted network.

## Credentials at rest

`api_hash` and `session_string` values are encrypted before they are written to
SQLite using AES-256-GCM. Legacy plaintext values are migrated automatically
when the database is opened.

The encryption key is **not stored in the database**. By default it is generated
at:

```text
<MirrorGram data folder>/.mirrorgram-data-key
```

Back up this file separately from database exports. A database copied to a new
machine cannot decrypt its Telegram sessions without the matching key. For
managed deployments, provide the key with `MIRRORGRAM_DATA_KEY` (base64, 32
bytes) or point `MIRRORGRAM_DATA_KEY_FILE` at a protected key file.

Database exports still contain sensitive metadata and encrypted credential
material; handle them as private backups rather than public files. On startup,
legacy safety backups created before encryption are also migrated with the
current installation key so they cannot be downloaded as a plaintext bypass.

## Runtime and dependencies

Node.js **22.13.0 or newer** is required (`node:sqlite` and the current build
toolchain). CI uses a frozen `npm ci` install and runs type-checking, regression
tests, and production builds before producing the Windows installer.

The Telegram client dependency is pinned to the archived upstream
`telegram@2.26.22` release for compatibility. Keep it under review and test any
future migration to an actively maintained fork before changing it.

## Telegram permissions

Backup/list automation should use least-privilege admin rights. MirrorGram does
not need rights to ban users, delete arbitrary messages, or appoint other admins
when it creates helper admin accounts. Reuse of destinations is limited to
explicitly linked channel IDs; Telegram titles are not treated as ownership
proof.
