# Connecting WhatsApp and email to LISCO

LISCO talks to WhatsApp and to your company mailbox directly. Every chat and email with a visitor appears in **Conversations** in the admin page and in **Chats** in the phone app.

```
LISCO  ──►  Meta WhatsApp Cloud API  ──►  visitor's phone
  ▲                    │
  └──── webhook ───────┘   (replies, sent, delivered, read, failed)

LISCO  ──SMTP──►  company mailbox  ──►  visitor's inbox
  ▲                                        │
  └──IMAP (checks every minute)◄── reply ──┘
```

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
| `exhibition_catalog_followup` | Follow-up, sent from a conversation | same |
| `quotation_document` | Quotation PDF | {{1}} visitor, {{2}} quotation number, {{3}} your company; PDF header |
| `proforma_invoice_document` | Proforma invoice PDF | {{1}} visitor, {{2}} invoice number, {{3}} your company; PDF header |

Meta reviews each one, usually within minutes to a few hours. Templates stay *Pending* while the business profile is incomplete.

## 4. Connect the number to LISCO

1. In LISCO's `.env`:

   ```
   WHATSAPP_PHONE_NUMBER_ID=<Phone number ID>
   WHATSAPP_ACCESS_TOKEN=<System User token>
   WHATSAPP_WABA_ID=<WhatsApp Business Account ID>
   WHATSAPP_APP_SECRET=<App secret>
   WHATSAPP_VERIFY_TOKEN=<any secret you choose>
   PUBLIC_BASE_URL=<LISCO's public HTTPS address, no trailing slash>
   ```

   Restart LISCO after changing `.env`.
2. Meta for Developers → your app → **WhatsApp → Configuration → Webhook → Edit**:
   - **Callback URL:** `<PUBLIC_BASE_URL>/api/whatsapp/webhook`
   - **Verify token:** the same value as `WHATSAPP_VERIFY_TOKEN`
   - **Verify and save**, then under *Webhook fields* subscribe to **messages**, **account_update** and **message_template_status_update**.
3. LISCO admin → **Conversations → Channel settings** shows the number, its quality, whether Meta lets it send, and the exact webhook URL. Click **Refresh templates from Meta**.

The webhook URL must be HTTPS and reachable from the internet (your domain, or a tunnel while testing). A quick Cloudflare tunnel changes address every restart; update the callback URL in Meta when it does.

If messages send but never show *Delivered*, the **App secret** is wrong: LISCO rejects Meta's signed updates (HTTP 401). Copy it again from App settings → Basic.

## 5. Connect the company mailbox

One shared mailbox (for example sales@yourcompany.com) sends welcome emails, replies and quotations, and LISCO reads the replies from it.

```
EMAIL_SMTP_HOST=smtp.gmail.com
EMAIL_SMTP_PORT=465
EMAIL_IMAP_HOST=imap.gmail.com
EMAIL_IMAP_PORT=993
EMAIL_USER=sales@yourcompany.com
EMAIL_PASSWORD=<app password>
EMAIL_FROM_NAME=Your Company
```

For Gmail or Google Workspace, turn on 2-step verification and create an **app password** (myaccount.google.com → Security → App passwords). Zoho and Outlook work the same way with their own host names.

LISCO admin → **Conversations → Channel settings → Send test email**. Replies to it should appear under **Conversations → Email** within a minute. LISCO only imports mail that arrives after it first connects, never the mailbox's older mail.

Also fill in LISCO admin → **Billing** (company, GSTIN, state, address, bank) for quotations and proforma invoices.

## 6. Test

1. Phone app → capture a visitor with **your own number and email** and consent ticked → the WhatsApp welcome and the welcome email should arrive within seconds.
2. Reply to both → the replies appear in the phone app's **Chats** and in LISCO admin → **Conversations**, assigned to the salesperson who captured the visitor.
3. Open the visitor → **Quotes & invoices → + Quotation → Save & send on WhatsApp** (or **Save & email**) → the PDF arrives in the same conversation.

| What you see | Meaning | Fix |
|---|---|---|
| *Template … is pending at Meta* | Not approved yet | Wait, or complete the business profile |
| *Recipient phone number not in allowed list* (131030) | Test number, recipient not added | API Setup → To → add and verify the number |
| *Business Account locked* (131031) | Meta restricted the account | Business verification, or Request review in Business Support Home |
| *Business has not passed business verification* (141010) | Account is limited | Complete verification |
| Message shows *Sent* but never *Delivered* | Updates are not reaching LISCO | Check the webhook URL, the `messages` field, and the App secret |
| *LISCO has no public address* | `PUBLIC_BASE_URL` empty | Set it, or send the PDF after the visitor has messaged you (24-hour window) |

Inside WhatsApp's 24-hour window (the visitor messaged you in the last day) LISCO sends the PDF as a normal attachment, so no template or public address is needed.
