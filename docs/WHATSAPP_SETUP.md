# Connecting a Meta WhatsApp account to LISCO and Chatwoot

LISCO never talks to WhatsApp directly. The chain is:

```
LISCO  ──►  Chatwoot (WhatsApp inbox)  ──►  Meta WhatsApp Cloud API  ──►  visitor's phone
  ▲                    │
  └── status updates ──┘   (sent, delivered, read, failed, replies)
```

You need one Meta account set up as below, one WhatsApp inbox in Chatwoot that uses it, and that inbox chosen in LISCO.

---

## 1. What the Meta account needs

| Need | Why | Where |
|---|---|---|
| A **Meta Business portfolio** with Legal name, Country, Address and Website filled in | Without it Meta blocks sending (error 131000) and does not review templates | business.facebook.com → Settings → Business info |
| **Business verification** | Unverified accounts are limited, and are often locked (error 131031) | Settings → Security Centre → Business verification → *Setting up a WhatsApp Business account* |
| A document for verification | Meta checks the legal name and address. A sole proprietor in India: **Udyam certificate** (free, udyamregistration.gov.in), GST certificate, or Shop & Establishment licence | Uploaded during verification |
| A **payment method** | Business-initiated messages are charged by Meta | WhatsApp Manager → Settings → Payment methods |
| A **phone number** that is not on the WhatsApp or WhatsApp Business app | The Cloud API takes over the number | Added in WhatsApp → API Setup |
| A **display name** for that number | What visitors see; Meta reviews it | Set when adding the number |

Meta's free **test number** only messages up to 5 numbers you add under API Setup → *To*. It is fine for trying things, not for an exhibition.

## 2. Set up the Meta app

1. **developers.facebook.com → My Apps → Create app** → use case **Connect with customers through WhatsApp** → choose the business portfolio from step 1.
2. **WhatsApp → API Setup**: add and verify your phone number. Note:
   - **Phone number ID**
   - **WhatsApp Business Account ID** (WABA ID)
3. **App settings → Basic**: note the **App ID** and click *Show* on the **App secret**.
4. **A token that does not expire**: business.facebook.com → Settings → Users → **System users** → Add (Admin) → **Assign assets**: the app (full control) and the WhatsApp account (full control) → **Generate new token** → choose the app → expiry **Never** → tick `whatsapp_business_messaging` and `whatsapp_business_management`. Copy it once; Meta never shows it again.

The token from the API Setup page expires in about 24 hours. Use it only for a quick test.

## 3. Create the templates

From the LISCO folder, with the values from step 2:

```bash
META_TOKEN=<system user token> META_WABA_ID=<WABA ID> META_APP_ID=<App ID> npm run meta:setup
```

It creates the four templates LISCO uses, subscribes your app to the WhatsApp account, and shows whether the account can send. Run it again any time with `-- --check` to see the status. Nothing secret is printed.

| Template | Used for | Variables |
|---|---|---|
| `exhibition_visitor_welcome` | Welcome message after a visitor is captured | {{1}} visitor, {{2}} your company, {{3}} exhibition |
| `exhibition_catalog_followup` | Follow-up (sent from Chatwoot) | same |
| `quotation_document` | Quotation PDF | {{1}} visitor, {{2}} quotation number, {{3}} your company; PDF header |
| `proforma_invoice_document` | Proforma invoice PDF | {{1}} visitor, {{2}} invoice number, {{3}} your company; PDF header |

Meta reviews each one, usually within minutes to a few hours. Templates stay *Pending* while the business profile is incomplete.

## 4. Connect the number to Chatwoot

1. Chatwoot → **Settings → Inboxes → Add inbox → WhatsApp → WhatsApp Cloud**.
2. Enter the phone number (with +country code), **Phone number ID**, **Business Account ID**, the **System User token** as API key, and the **App secret**.
3. Chatwoot then shows a **Webhook URL** and **Verify token** for the inbox.
4. Meta for Developers → your app → **WhatsApp → Configuration → Webhook** → paste both → **Verify and save** → under *Webhook fields* subscribe to **messages**.

The webhook URL must be HTTPS and reachable from the internet, so Chatwoot needs a public address (your domain, or a tunnel while testing). A quick Cloudflare tunnel changes address every restart; update the callback URL in Meta when it does.

If Chatwoot shows no delivery updates although messages send, the **App secret** in the inbox is wrong: Chatwoot rejects Meta's signed updates (HTTP 401 in Chatwoot's log). Copy it again from App settings → Basic.

## 5. Point LISCO at the inbox

1. LISCO admin → **Integrations** → choose the new WhatsApp inbox → Save. Every salesperson is added to that inbox automatically.
2. LISCO admin → **Billing**: company name, GSTIN, state, address and bank details for quotations and proforma invoices. The template names there should match step 3.
3. In LISCO's `.env`, set `PUBLIC_BASE_URL` to LISCO's public HTTPS address. WhatsApp downloads quotation and proforma PDFs from it. Restart LISCO after changing `.env`.

## 6. Test

1. Phone app → capture a visitor with **your own number** and WhatsApp consent ticked → the welcome message should arrive within seconds.
2. Reply to it from your phone → the reply appears in Chatwoot (and in LISCO admin → Inbox).
3. Open the visitor → **Quotes & invoices → + Quotation → Save & send on WhatsApp** → the PDF arrives in the same chat.

| What you see | Meaning | Fix |
|---|---|---|
| *Template … is pending at Meta* | Not approved yet | Wait, or complete the business profile |
| *Recipient phone number not in allowed list* (131030) | Test number, recipient not added | API Setup → To → add and verify the number |
| *Business Account locked* (131031) | Meta restricted the account | Business verification, or Request review in Business Support Home |
| *Business has not passed business verification* (141010) | Account is limited | Complete verification |
| Message shows *Sent* but never *Delivered* | Updates are not reaching Chatwoot | Check the webhook URL, the `messages` field, and the App secret |
| *LISCO has no public address* | `PUBLIC_BASE_URL` empty | Set it, or send the PDF after the visitor has messaged you (24-hour window) |

Inside WhatsApp's 24-hour window (the visitor messaged you in the last day) LISCO sends the PDF as a normal attachment, so no template or public address is needed.
