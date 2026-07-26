# Sign-in providers & email codes

OpenForge accounts are stored **locally** in `~/.openforge/auth.json`. There is
no OpenForge server: OAuth and email codes run directly from your machine.

## Guest mode vs. account

| Mode      | Providers available                          |
| --------- | -------------------------------------------- |
| Guest     | Ollama (local models only)                   |
| Signed in | OpenAI, Anthropic, Google Gemini, Ollama     |

## Email codes (registration, 2FA, passwordless login)

Codes are 6 digits and expire after 10 minutes.

- **With SMTP configured**, codes are emailed to the user. Add to
  `~/.openforge/config.json`:

  ```json
  {
  	"smtp": {
  		"host": "smtp.example.com",
  		"port": 465,
  		"user": "mailer@example.com",
  		"pass": "app-password",
  		"from": "OpenForge <mailer@example.com>"
  	}
  }
  ```

  Only implicit-TLS SMTP (usually port 465) is supported by the built-in
  zero-dependency client.

- **Without SMTP** (dev mode), the code is displayed directly in the app/CLI
  with a clear “dev mode” label. This keeps local, offline-first installs
  usable without any mail infrastructure.

## OAuth: Google (Gmail), Microsoft (Outlook), Apple ID

OpenForge uses the standard native-app flow: **Authorization Code + PKCE with a
loopback redirect** (RFC 8252). You must register your own OAuth client and put
its id into `~/.openforge/config.json`:

```json
{
	"oauth": {
		"google": { "clientId": "…apps.googleusercontent.com" },
		"microsoft": { "clientId": "00000000-0000-0000-0000-000000000000" },
		"apple": { "clientId": "com.example.openforge", "clientSecret": "…" }
	}
}
```

### Google

1. Google Cloud Console → APIs & Services → Credentials.
2. Create an **OAuth client ID** of type **Desktop app**.
3. Copy the client id. No secret is needed (public client + PKCE).

### Microsoft

1. Entra admin center → App registrations → New registration.
2. Supported account types: personal + work accounts.
3. Add a **Mobile and desktop applications** platform with redirect
   `http://127.0.0.1` (loopback). Copy the Application (client) ID.

### Apple

Apple does **not** support public desktop clients: you need an Apple Developer
account, a **Services ID**, a registered return URL, and a signed client secret
(JWT). Configure `clientId` + `clientSecret` accordingly. Without these, the
Apple button reports that configuration is missing — this is an Apple platform
requirement, not an OpenForge limitation.

## CLI

```bash
openforge login            # email + one-time code
openforge login password   # email + password + confirmation code (2FA)
openforge login register   # create an account
openforge login google     # or: microsoft, apple
openforge whoami
openforge logout
```

## Security notes

- Passwords are hashed with **scrypt** (`node:crypto`), never stored in plain text.
- Codes are stored hashed, are single-use, expire in 10 minutes, and allow at
  most 5 attempts.
- OAuth uses PKCE + a `state` check; tokens are used once to read your email
  and are not persisted.
- Everything stays in `~/.openforge/`; there is no telemetry.
