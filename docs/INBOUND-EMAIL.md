# Inbound workflow email

Choose an `email` trigger, publish the workflow and open **Account → Provider settings → Manage inbound email**. Only the current native workflow owner can create, rotate or revoke an address. Enter the installation's inbound domain and save the address shown once. Crank stores its hash. Creating an alias does not change DNS or configure Cloudflare.

## Route the inbound domain

For an owner-operated SMTP relay, point the inbound subdomain's MX record to a host you operate and direct SMTP to the relay on that host. Run `pnpm email:relay` from the installed checkout with these settings:

| Setting | Value |
| --- | --- |
| `CRANK_SMTP_DOMAIN` | The exact lowercase inbound domain used when creating aliases. |
| `CRANK_SMTP_ORIGIN` | Your Crank installation origin over HTTPS. Loopback HTTP is also supported for local testing. |
| `CRANK_INBOUND_RELAY_TOKEN` | A randomly generated 32-byte lowercase hex value. Set the same value in the relay's private environment and as a secret on this Crank installation. Give each installation its own token. |
| `CRANK_SMTP_HOST`, `CRANK_SMTP_PORT` | Default listener is `127.0.0.1:2525`. For an MX host, bind a reachable interface and arrange for TCP port 25 to reach the listener with the original peer IP. SPF uses the connecting SMTP peer's IP. |
| `CRANK_SMTP_TLS_CERT`, `CRANK_SMTP_TLS_KEY` | Paths to the certificate chain and private key in PEM format for STARTTLS. Configure both for a public listener. |

Forward an email or CC the workflow address from your mail client. The relay accepts one recipient per SMTP transaction within the configured inbound domain. It forwards the SMTP envelope, verified results and original RFC 822 bytes to `POST /hooks/email/relay` at the configured installation. The credential grants email delivery to that installation's workflow aliases. It remains in private configuration, separate from sign-in mail settings and installation archives. To revoke relay access, remove or rotate the Worker secret and update the authorized relay's environment.

Crank acknowledges admitted, held and duplicate deliveries. The relay returns SMTP 550 for a revoked address or another permanent admission refusal, 552 for messages above 25 MiB and 451 when Crank is unavailable or an authentication check needed for admission encounters a temporary DNS error. The sending mail server can retry a temporary refusal. The relay keeps no disk queue and logs no messages. The raw message travels to the configured Crank origin over HTTPS. Authentication DNS queries use the relay host's resolver and can include sender and author domains, DKIM selectors and SPF-expanded values such as the envelope sender, HELO and peer IP. The owner sets the host, resolver and their region. The owner’s Data inventory shows the configured relay receiver and its data flows. Admitted content follows the installation's retention rules.

For Cloudflare Email Routing, configure the inbound domain and routing destination separately. The Worker exports an `email` handler for this transport. Live domain routing and provider bounces have yet to be verified.

The optional `sender_allowlist` contains exact envelope sender addresses or exact domains. A domain does not include its subdomains. The visible From header and forwarded-original fields are mappable data and supply no sender authority. Without an allowlist, any syntactically valid envelope sender is eligible.

Optional `authentication` requirements name `spf`, `dkim` or `dmarc`. The owner-operated relay checks SPF using the SMTP peer and envelope, DKIM using the raw message with a From-aligned signature, and DMARC using author alignment and the domain's published policy. Incoming Authentication-Results, Received-SPF and Received headers supply no authentication evidence. Cloudflare's Worker message API supplies no independently trusted results, so it refuses deliveries to workflows with a configured authentication requirement. Forwarding can affect SPF and DKIM. Set rules for the forwarding service you actually use.

When a workflow combines an allowlist with authentication requirements, Crank also requires proof for the allowlisted envelope domain. A passing SPF check for the SMTP envelope or a passing DKIM signature whose signing domain and single From domain both match the envelope domain supplies that proof. These checks authenticate domains. The sending service controls who can use each mailbox address.

The raw stream is limited to 25 MiB including headers, framing and attachments. MIME parsing permits at most 80 parts and eight nesting levels, with at most 200 headers and 64 KiB of headers per part. Decoded text is limited to 1 MiB in total, an encoded leaf to 2 MiB, and the serialized parsed payload to 1 MiB before sealing. Each attachment uses the existing file custody limit of 1 MiB, with at most 20 files. Unsupported or malformed encodings, ambiguous Message-ID headers, missing Message-ID and unclosed multipart messages are refused before admission. Supported text charsets are UTF-8, ASCII, ISO-8859-1 and Windows-1252; transfer encodings are base64, quoted printable and ordinary byte text. HTML is retained as literal data.

Mappings can read `trigger.sender`, `trigger.recipients`, `trigger.cc`, `trigger.subject`, `trigger.text`, `trigger.html`, `trigger.headers`, `trigger.forwarded`, `trigger.envelope` and `trigger.files.attachment_0` onward. Relay deliveries expose measured results under `trigger.authentication`. File references contain name, media type, byte count and SHA-256. Bytes remain in installation custody. Forwarded messages may be attached original messages or conventional inline forwarding. Original fields never supply authentication evidence.

Message-ID is hashed and scoped to the workflow across both transports. `dedup_window_minutes` defaults to 1440 and accepts one minute to 30 days. Alias rotation preserves that workflow identity. Admission and file retention commit with one queued run or held item. Duplicate, refusal and admission decisions for known workflow addresses appear in Runs, including when filtered to one workflow, and in Settings. Paused, burst and unfunded deliveries are held under the existing review process. Revocation also prevents subsequent dispatch from an admitted wait or held item.

Customer, financial and health payloads and attachments use the workflow's sealed custody. Ordinary retention, legal holds and run erasure apply. Erasure retains an opaque event fence so replay cannot recreate erased files. Export includes inactive aliases and value-free decisions, plus existing run and file custody records. Restore cannot reactivate receiving; create a new address after adoption. Provider routing and provider copies remain outside the archive.

The loopback relay journey exercises SMTP delivery, SPF, DKIM, DMARC, allowlisted domain authentication, a mapped forwarded PDF, duplicate delivery, and SMTP refusal after revocation. It restores the mapped data into a second installation and checks that the old relay credential and restored alias cannot admit mail. Public MX delivery, public DNS and provider bounces, HubSpot readback and downstream AI acceptance remain unverified.
