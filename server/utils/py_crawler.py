#!/usr/bin/env python3
"""
Exhibition LeadPro - Website & Digital Card Crawler
Uses ONLY Python built-in standard libraries:
  urllib.request, urllib.error, urllib.parse, html.parser,
  json, ipaddress, socket, re, concurrent.futures, sys
"""

import concurrent.futures
import html as html_lib
import http.client
import ipaddress
import json
import re
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser


USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

MAX_BYTES = 2 * 1024 * 1024
TIMEOUT_SEC = 8

GENERIC_HEADINGS = re.compile(
    r"^(?:contact\s*us|about\s*us|home|welcome|connect|get\s*in\s*touch|"
    r"page\s*not\s*found|404|services|products|solutions|careers|blog|"
    r"menu|open\s*menu|close\s*menu|login|sign\s*in|get\s*started)$",
    re.IGNORECASE,
)

COMPANY_SUFFIXES = [
    "pvt ltd", "pvt. ltd.", "private limited", "ltd", "ltd.", "limited",
    "llp", "llc", "inc", "inc.", "corp", "corporation", "technologies",
    "tech", "solutions", "systems", "industries", "enterprises", "engineering",
    "exports", "imports", "group", "services", "manufacturing", "works",
    "automation", "controls", "associates", "traders", "global", "india",
]

ADDRESS_KEYWORDS = [
    "road", "rd", "street", "st", "avenue", "ave", "lane", "plot", "sector",
    "phase", "industrial", "estate", "park", "floor", "building", "bldg",
    "tower", "complex", "nagar", "colony", "midc", "gidc", "pincode", "pin",
    "india", "mumbai", "pune", "delhi", "bengaluru", "bangalore", "chennai",
    "hyderabad", "ahmedabad", "surat", "kolkata", "noida", "gurugram", "gurgaon",
    "maharashtra", "gujarat", "karnataka", "tamil nadu",
]

# A domain with nothing on it yet: a parked page, a hosting company's placeholder, or a web server's
# own test page. The same list as PLACEHOLDER_PAGE in urlCrawler.js: a word boundary closes the
# phrases that end in a letter, and none follows those that end in "!" or "/" ("Welcome to nginx!",
# Apache's "It works!", "Index of /"), which are followed by a line break, a space or nothing.
# Those three count only at the start of a line (they are headings), not in "See how it works!", a
# blog quoting "Welcome to nginx!" or "Index of /products: pumps". CentOS and Rocky/Alma say
# "HTTP Server Test Page".
PLACEHOLDER_PAGE = re.compile(
    r"\b(?:Test Page for (?:the )?(?:Apache|Nginx)|Red Hat Enterprise Linux Test Page|"
    r"Apache2 (?:Ubuntu|Debian) Default Page|This domain (?:is|may be) (?:parked|for sale)|"
    r"domain (?:is )?for sale|Buy this domain|parked (?:free|domain)|Website (?:is )?coming soon|"
    r"Under construction|Account Suspended|This Account has been suspended|cgi-sys/defaultwebpage)\b|"
    r"\b(?:Apache )?HTTP Server Test Page\b|"
    r"^[ \t]*Welcome to nginx(?: on [A-Za-z][A-Za-z .]{0,40})?!|^[ \t]*It works!|^[ \t]*Index of /\S*(?=[ \t]*$|[ \t]+Index of /)",
    re.IGNORECASE | re.MULTILINE,
)


def is_placeholder_page(text: str) -> bool:
    """A short page that is only a parked domain's or a web server's own placeholder."""
    t = str(text or "")
    # Length is counted with runs of spaces and line breaks as one, as urlCrawler.js does.
    return len(re.sub(r"\s+", " ", t).strip()) < 4000 and bool(PLACEHOLDER_PAGE.search(t))


EMAIL_RE = re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}")
PHONE_RE = re.compile(r"(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4,6}")
WA_RE = re.compile(r"(?:wa\.me/|whatsapp\.com/send\?phone=)(\+?\d{7,15})", re.IGNORECASE)


def normalize_url(url: str) -> str:
    cleaned = (url or "").strip().rstrip(",;)]")
    if re.match(r"^https?://", cleaned, re.IGNORECASE):
        return cleaned
    if cleaned:
        return f"https://{cleaned}"
    return ""


def clean_phone(raw: str) -> str:
    if not raw:
        return ""
    trimmed = re.sub(
        r"^(?:tel|phone|mob|mobile|cell|ph|m|whatsapp|wa|call)[:.\s-]*",
        "",
        str(raw),
        flags=re.IGNORECASE,
    ).strip()
    has_plus = trimmed.startswith("+")
    digits = re.sub(r"\D", "", trimmed)
    if len(digits) < 7 or len(digits) > 15:
        return ""
    return f"+{digits}" if has_plus else digits


def clean_title_text(raw: str) -> str:
    cleaned = re.sub(
        r"^(?:404\s*[-–|:]\s*)?(?:page\s*not\s*found\s*[-–|:]?\s*)",
        "",
        str(raw or ""),
        flags=re.IGNORECASE,
    )
    return re.sub(r"\s+", " ", cleaned).strip()


# Addresses never read, whatever a name resolves to: this machine, private and shared networks
# (carrier-grade NAT, where Alibaba Cloud's metadata service 100.100.100.200 sits), link-local
# (cloud metadata at 169.254.169.254), test and benchmark ranges, multicast, and the IPv6 forms
# that wrap an IPv4 address (IPv4-compatible ::/96, 6to4, the local NAT64 prefix 64:ff9b:1::/48).
# The same list as isPrivateIp in urlCrawler.js.
BLOCKED_NETWORKS = [ipaddress.ip_network(n) for n in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
    "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
    "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
    "::/96", "64:ff9b:1::/48", "100::/64", "2001::/23", "2001:db8::/32",
    "2002::/16", "3fff::/20", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8",
)]
# Every public IPv6 address is in 2000::/3; anything outside it is local or reserved.
PUBLIC_IPV6 = ipaddress.ip_network("2000::/3")
# The well-known NAT64 prefix. On an IPv6-only network, DNS64 gives an address under it for every
# site that has only IPv4 (64:ff9b::808:808 is 8.8.8.8), so it is judged by its last 32 bits.
NAT64_PREFIX = ipaddress.ip_network("64:ff9b::/96")


def is_private_ip(ip_str: str) -> bool:
    try:
        ip_obj = ipaddress.ip_address(str(ip_str or "").strip("[]"))
    except ValueError:
        return True
    if ip_obj.version == 6:
        # ::ffff:127.0.0.1 is judged by the IPv4 address inside it.
        if ip_obj.ipv4_mapped is not None:
            return is_private_ip(str(ip_obj.ipv4_mapped))
        if ip_obj in NAT64_PREFIX:
            return is_private_ip(str(ipaddress.IPv4Address(int(ip_obj) & 0xFFFFFFFF)))
        if ip_obj not in PUBLIC_IPV6:
            return True
    if any(ip_obj in network for network in BLOCKED_NETWORKS):
        return True
    # Anything Python itself does not count as reachable from the whole internet.
    return (
        not ip_obj.is_global
        or ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    )


def public_addresses(hostname: str) -> list:
    """The addresses to connect to for a host. Every answer must be public, not only the first."""
    host = (hostname or "").strip("[]")
    if not host or host.lower() == "localhost":
        raise ValueError("Localhost URLs cannot be crawled")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        if is_private_ip(host):
            raise ValueError("Private network IP addresses cannot be crawled")
        return [host]

    infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    addresses = list(dict.fromkeys(info[4][0] for info in infos))
    if not addresses:
        raise ValueError("Could not resolve host")
    if any(is_private_ip(addr) for addr in addresses):
        raise ValueError("URL resolves to a restricted or private address")
    return addresses


def assert_safe_public_url(url_str: str) -> urllib.parse.ParseResult:
    parsed = urllib.parse.urlparse(url_str)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("Only HTTP/HTTPS URLs can be crawled")
    public_addresses(parsed.hostname or "")
    return parsed


def connect_public(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None):
    """Opens the connection at the addresses checked just now, not by name: a name that answered
    with a public address for the check cannot answer with a private one for the connection.
    Like socket.create_connection, the next address is tried if one cannot be reached."""
    host, port = address[0], address[1]
    addresses = public_addresses(host)
    for ip in addresses[:-1]:
        try:
            return socket.create_connection((ip, port), timeout, source_address)
        except OSError:
            pass
    return socket.create_connection((addresses[-1], port), timeout, source_address)


class PublicHTTPConnection(http.client.HTTPConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = connect_public


class PublicHTTPSConnection(http.client.HTTPSConnection):
    # TLS still checks the certificate against the host name, not the address.
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = connect_public


class PublicHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(PublicHTTPConnection, req)


class PublicHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(PublicHTTPSConnection, req, context=self._context)


class SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    max_redirections = 5

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        abs_url = urllib.parse.urljoin(req.full_url, newurl)
        assert_safe_public_url(abs_url)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_url(url_str: str, allow_not_found_html: bool = True) -> dict:
    assert_safe_public_url(url_str)
    # No proxy from the environment: the connection must go to the checked address itself.
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        PublicHTTPHandler(),
        PublicHTTPSHandler(),
        SafeRedirectHandler(),
    )
    req = urllib.request.Request(
        url_str,
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Language": "en-US,en;q=0.9",
            "Accept": "text/vcard, text/x-vcard, text/html, application/xhtml+xml, application/json, text/plain;q=0.9",
        },
    )
    try:
        with opener.open(req, timeout=TIMEOUT_SEC) as resp:
            status = getattr(resp, "status", 200)
            content_type = (resp.headers.get("Content-Type") or "").lower()
            final_url = resp.geturl() or url_str
            raw = resp.read(MAX_BYTES)
            charset = resp.headers.get_content_charset() or "utf-8"
            body = raw.decode(charset, errors="replace")
            return {"status": status, "content_type": content_type, "final_url": final_url, "body": body}
    except urllib.error.HTTPError as err:
        content_type = (err.headers.get("Content-Type") or "").lower() if err.headers else ""
        if allow_not_found_html and "text/html" in content_type:
            raw = err.read(MAX_BYTES)
            body = raw.decode("utf-8", errors="replace")
            return {"status": err.code, "content_type": content_type, "final_url": err.geturl() or url_str, "body": body}
        raise RuntimeError(f"Target URL returned HTTP {err.code}") from err


class CardHTMLParser(HTMLParser):
    def __init__(self, base_url: str):
        super().__init__(convert_charrefs=True)
        self.base_url = base_url
        self.skip_depth = 0
        self.in_title = False
        self.in_jsonld = False
        self.in_address = False
        self.in_footer = False

        self.title_parts = []
        self.meta = {}
        self.jsonld_blocks = []
        self._current_jsonld = []
        self.address_chunks = []
        self._current_address = []
        self.footer_chunks = []
        self.visible_chunks = []
        self.mailto_emails = []
        self.tel_phones = []
        self.wa_phones = []
        self.vcf_urls = []
        self.contact_links = []
        self.micro_name = ""
        self.micro_phone = ""
        self.micro_email = ""
        self._capture_micro = None

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}

        if t in ("script", "style", "noscript", "svg", "nav", "button"):
            if t == "script" and "ld+json" in attr_map.get("type", "").lower():
                self.in_jsonld = True
                self._current_jsonld = []
            self.skip_depth += 1
            return

        if t == "title":
            self.in_title = True
        elif t == "meta":
            key = (attr_map.get("property") or attr_map.get("name") or "").lower().strip()
            content = attr_map.get("content", "").strip()
            if key and content:
                self.meta[key] = content
        elif t == "address":
            self.in_address = True
            self._current_address = []
        elif t == "footer":
            self.in_footer = True
        elif t == "a":
            href = attr_map.get("href", "").strip()
            if href.lower().startswith("mailto:"):
                email = href[7:].split("?")[0].strip().lower()
                if EMAIL_RE.fullmatch(email):
                    self.mailto_emails.append(email)
            elif href.lower().startswith("tel:"):
                phone = clean_phone(href[4:])
                if phone:
                    self.tel_phones.append(phone)
            else:
                wa_m = WA_RE.search(href)
                if wa_m:
                    p = clean_phone(wa_m.group(1))
                    if p:
                        self.wa_phones.append(p)
                if ".vcf" in href.lower():
                    self.vcf_urls.append(urllib.parse.urljoin(self.base_url, href))
                elif re.search(r"contact|reach|get-in-touch|about|connect", href, re.IGNORECASE) and not href.startswith("#"):
                    resolved = urllib.parse.urljoin(self.base_url, href)
                    if urllib.parse.urlparse(resolved).netloc == urllib.parse.urlparse(self.base_url).netloc:
                        self.contact_links.append(resolved)

        itemprop = attr_map.get("itemprop", "").lower()
        if itemprop in ("name", "telephone", "email"):
            self._capture_micro = itemprop

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in ("script", "style", "noscript", "svg", "nav", "button"):
            if self.in_jsonld and t == "script":
                self.jsonld_blocks.append("".join(self._current_jsonld))
                self.in_jsonld = False
            self.skip_depth = max(0, self.skip_depth - 1)
            return

        if t == "title":
            self.in_title = False
        elif t == "address":
            self.in_address = False
            txt = re.sub(r"\s+", " ", " ".join(self._current_address)).strip()
            if len(txt) >= 8:
                self.address_chunks.append(txt)
        elif t == "footer":
            self.in_footer = False
        elif t in ("p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "br", "section", "article", "span"):
            if self.in_footer:
                self.footer_chunks.append("\n")
            if self.skip_depth == 0:
                self.visible_chunks.append("\n")

        self._capture_micro = None

    def handle_data(self, data):
        if self.in_jsonld:
            self._current_jsonld.append(data)
            return
        if self.in_title:
            self.title_parts.append(data)
            return
        if self.skip_depth > 0:
            return

        text = data.strip()
        if not text:
            return

        if self._capture_micro == "name" and not self.micro_name:
            self.micro_name = text
        elif self._capture_micro == "telephone" and not self.micro_phone:
            self.micro_phone = clean_phone(text)
        elif self._capture_micro == "email" and not self.micro_email and "@" in text:
            self.micro_email = text.lower()

        if self.in_address:
            self._current_address.append(text)
        if self.in_footer:
            self.footer_chunks.append(text + " ")
        self.visible_chunks.append(text + " ")


def parse_vcard(text: str) -> dict:
    fields = {
        "companyName": "", "contactName": "", "mobile": "",
        "email": "", "designation": "", "website": "", "address": "",
    }
    unfolded = re.sub(r"\r?\n[ \t]", "", text.replace("\r\n", "\n"))
    for line in unfolded.split("\n"):
        if ":" not in line:
            continue
        key_part, raw_val = line.split(":", 1)
        key_part = re.sub(r"^ITEM\d+\.", "", key_part.upper())
        key = key_part.split(";")[0]
        val = raw_val.replace("\\n", ", ").replace("\\,", ",").replace("\\;", ";").strip()
        if not val:
            continue
        if key == "FN":
            fields["contactName"] = val
        elif key == "N" and not fields["contactName"]:
            parts = [p.strip() for p in raw_val.split(";") if p.strip()]
            fields["contactName"] = f"{parts[1]} {parts[0]}".strip() if len(parts) >= 2 else (parts[0] if parts else "")
        elif key == "ORG":
            fields["companyName"] = " ".join(p.strip() for p in raw_val.split(";") if p.strip())
        elif key in ("TITLE", "ROLE") and not fields["designation"]:
            fields["designation"] = val
        elif key == "TEL":
            phone = clean_phone(val)
            if phone and (not fields["mobile"] or any(x in key_part for x in ("CELL", "MOBILE", "PREF"))):
                fields["mobile"] = phone
        elif key == "EMAIL" and not fields["email"]:
            fields["email"] = re.sub(r"^mailto:", "", val, flags=re.IGNORECASE).lower()
        elif key == "URL" and not fields["website"]:
            fields["website"] = normalize_url(val)
        elif key == "ADR" and not fields["address"]:
            parts = [p.strip() for p in val.split(";") if p.strip()]
            if parts:
                fields["address"] = ", ".join(parts)
    return fields


def extract_jsonld_fields(blocks: list) -> dict:
    fields = {}
    for block in blocks:
        try:
            data = json.loads(block.strip())
        except Exception:
            continue
        items = data if isinstance(data, list) else (data.get("@graph", [data]) if isinstance(data, dict) else [])
        for item in items:
            if not isinstance(item, dict):
                continue
            typ = str(item.get("@type", ""))
            cps = item.get("contactPoint")
            cp_list = cps if isinstance(cps, list) else ([cps] if isinstance(cps, dict) else [])
            for cp in cp_list:
                if isinstance(cp, dict):
                    if cp.get("telephone") and not fields.get("mobile"):
                        fields["mobile"] = clean_phone(str(cp["telephone"]))
                    if cp.get("email") and not fields.get("email"):
                        fields["email"] = str(cp["email"]).lower()

            if re.search(r"Person", typ, re.IGNORECASE):
                if item.get("name") and not fields.get("contactName"):
                    fields["contactName"] = str(item["name"])
                if item.get("jobTitle") and not fields.get("designation"):
                    fields["designation"] = str(item["jobTitle"])
                if isinstance(item.get("worksFor"), dict) and item["worksFor"].get("name") and not fields.get("companyName"):
                    fields["companyName"] = str(item["worksFor"]["name"])
                if item.get("telephone") and not fields.get("mobile"):
                    fields["mobile"] = clean_phone(str(item["telephone"]))
                if item.get("email") and not fields.get("email"):
                    fields["email"] = str(item["email"]).lower()
                if item.get("url") and not fields.get("website"):
                    fields["website"] = normalize_url(str(item["url"]))
            elif re.search(r"Organization|LocalBusiness|Corporation|ProfessionalService|Store", typ, re.IGNORECASE):
                if item.get("name") and not fields.get("companyName"):
                    fields["companyName"] = str(item["name"])
                if item.get("telephone") and not fields.get("mobile"):
                    fields["mobile"] = clean_phone(str(item["telephone"]))
                if item.get("email") and not fields.get("email"):
                    fields["email"] = str(item["email"]).lower()
                if item.get("url") and not fields.get("website"):
                    fields["website"] = normalize_url(str(item["url"]))
                addr = item.get("address")
                if addr and not fields.get("address"):
                    if isinstance(addr, str):
                        fields["address"] = addr.strip()
                    elif isinstance(addr, dict):
                        parts = [
                            addr.get("streetAddress"), addr.get("addressLocality"),
                            addr.get("addressRegion"), addr.get("postalCode"), addr.get("addressCountry"),
                        ]
                        clean_parts = [str(p).strip() for p in parts if p]
                        if clean_parts:
                            fields["address"] = ", ".join(clean_parts)
    return fields


def pick_best_email(emails: list) -> str:
    filtered = [e for e in emails if not re.match(r"^(?:noreply|no-reply|donotreply)@", e, re.IGNORECASE)]
    if not filtered:
        return ""
    for prefix in ("contact@", "info@", "hello@", "sales@", "enquiry@", "inquiry@", "support@", "office@"):
        for e in filtered:
            if e.startswith(prefix):
                return e
    for e in filtered:
        if not re.match(r"^(?:hr|careers?|jobs?)@", e, re.IGNORECASE):
            return e
    return filtered[0]


def parse_lines_for_fields(text: str) -> dict:
    fields = {"companyName": "", "contactName": "", "mobile": "", "email": "", "designation": "", "address": ""}
    lines = [re.sub(r"\s+", " ", l).strip() for l in text.split("\n") if len(l.strip()) >= 2]

    for l in lines:
        m = re.match(r"^(?:name|contact(?:\s*person)?|full\s*name)\s*[:=-]\s*(.+)$", l, re.IGNORECASE)
        if m and not fields["contactName"] and not GENERIC_HEADINGS.match(m.group(1).strip()):
            fields["contactName"] = m.group(1).strip()
        m_des = re.match(r"^(?:designation|title|role|position|job\s*title)\s*[:=-]\s*(.+)$", l, re.IGNORECASE)
        if m_des and not fields["designation"]:
            fields["designation"] = m_des.group(1).strip()

    all_emails = EMAIL_RE.findall(text)
    if all_emails:
        fields["email"] = pick_best_email([e.lower() for e in all_emails])

    for m in PHONE_RE.finditer(text):
        p = clean_phone(m.group(0))
        digits = re.sub(r"\D", "", p)
        if 10 <= len(digits) <= 14:
            fields["mobile"] = p
            break

    addr_parts = []
    for l in lines:
        low = l.lower()
        has_pin = bool(re.search(r"\b\d{5,6}\b", l))
        has_kw = any(re.search(rf"\b{re.escape(kw)}\b", low) for kw in ADDRESS_KEYWORDS)
        if (has_pin or (has_kw and "," in l)) and len(l) <= 160 and not re.search(r"copyright|all rights", low):
            cleaned = re.sub(r"^(?:address|addr|office|works)[:.\s-]*", "", l, flags=re.IGNORECASE).strip()
            if cleaned not in addr_parts:
                addr_parts.append(cleaned)
    if addr_parts:
        fields["address"] = addr_parts[0]

    for l in lines:
        low = l.lower()
        if any(s in low for s in COMPANY_SUFFIXES) and len(l) <= 75 and not GENERIC_HEADINGS.match(l):
            fields["companyName"] = l
            break

    return fields


def extract_html_fields(html_text: str, page_url: str) -> dict:
    parser = CardHTMLParser(page_url)
    parser.feed(html_text)
    parser.close()

    jsonld = extract_jsonld_fields(parser.jsonld_blocks)

    # Also capture Next.js / serialized mailto: and tel: inside scripts
    raw_mailtos = [m.lower() for m in re.findall(r"mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})", html_text, re.IGNORECASE)]
    raw_tels = [clean_phone(m) for m in re.findall(r"tel:(\+?[\d\s\-()]{7,18})", html_text, re.IGNORECASE)]
    raw_tels = [t for t in raw_tels if t]
    wa_matches = [clean_phone(m) for m in WA_RE.findall(html_text)]
    wa_matches = [w for w in wa_matches if w]

    page_title = clean_title_text("".join(parser.title_parts))
    og_title = clean_title_text(parser.meta.get("og:title", ""))
    og_site = clean_title_text(parser.meta.get("og:site_name", ""))
    meta_desc = parser.meta.get("og:description") or parser.meta.get("description") or ""

    footer_text = re.sub(r"\n\s*\n+", "\n", "".join(parser.footer_chunks)).strip()
    visible_text = re.sub(r"\n\s*\n+", "\n", "".join(parser.visible_chunks)).strip()
    combined = "\n".join(x for x in [og_title or page_title, meta_desc, "\n".join(parser.address_chunks), footer_text, visible_text[:10000]] if x)

    parsed_body = parse_lines_for_fields(combined)

    all_emails = parser.mailto_emails + raw_mailtos
    all_phones = parser.tel_phones + raw_tels + wa_matches

    merged = {
        "companyName": jsonld.get("companyName") or og_site or parsed_body["companyName"] or (parser.micro_name if parser.micro_name and not GENERIC_HEADINGS.match(parser.micro_name) else ""),
        "contactName": jsonld.get("contactName") or parsed_body["contactName"] or "",
        "mobile": jsonld.get("mobile") or (all_phones[0] if all_phones else "") or parser.micro_phone or parsed_body["mobile"] or "",
        "email": jsonld.get("email") or pick_best_email(all_emails) or parser.micro_email or parsed_body["email"] or "",
        "designation": jsonld.get("designation") or parsed_body["designation"] or "",
        "website": jsonld.get("website") or page_url,
        "address": jsonld.get("address") or (parser.address_chunks[0] if parser.address_chunks else "") or parsed_body["address"] or "",
    }

    title_cand = og_title or page_title
    if title_cand:
        parts = [p.strip() for p in re.split(r"\s*[|\-–•]\s*", title_cand) if p.strip()]
        if len(parts) >= 2:
            if not merged["contactName"] and not GENERIC_HEADINGS.match(parts[0]) and len(parts[0].split()) <= 4:
                merged["contactName"] = parts[0]
            if not merged["companyName"] or GENERIC_HEADINGS.match(merged["companyName"]):
                merged["companyName"] = parts[-1]
        elif (not merged["companyName"] or GENERIC_HEADINGS.match(merged["companyName"])) and not GENERIC_HEADINGS.match(title_cand):
            merged["companyName"] = title_cand

    if merged["contactName"] and (
        GENERIC_HEADINGS.match(merged["contactName"])
        or (merged["companyName"] and merged["contactName"].lower() == merged["companyName"].lower())
    ):
        merged["contactName"] = ""

    return {
        "fields": merged,
        "visible_len": len(visible_text),
        # As urlCrawler.js reads a page's text: the title, then what the page shows.
        "placeholder": is_placeholder_page("\n".join(x for x in [page_title, visible_text] if x)),
        "snippet": combined[:1200],
        "vcf_urls": list(dict.fromkeys(parser.vcf_urls)),
        "contact_links": list(dict.fromkeys(parser.contact_links)),
    }


def crawl_url(raw_url: str) -> dict:
    normalized = normalize_url(raw_url)
    primary = fetch_url(normalized)
    status = primary["status"]
    ctype = primary["content_type"]
    final_url = primary["final_url"]
    body = primary["body"]

    lower_body = body[:4000].lower()
    if any(tok in lower_body for tok in ("cf-turnstile", "just a moment...", "g-recaptcha", "hcaptcha.com")):
        raise RuntimeError("Target site is protected by a CAPTCHA / anti-bot challenge")

    if "vcard" in ctype or "BEGIN:VCARD" in body.upper():
        fields = parse_vcard(body)
        if not fields["website"]:
            fields["website"] = final_url
        return {
            "crawled": True,
            "sourceType": "python_vcard_url",
            "finalUrl": final_url,
            "extractedText": body[:1500],
            "fields": fields,
        }

    if "application/json" in ctype or body.lstrip().startswith("{"):
        try:
            obj = json.loads(body)
            fields = {
                "companyName": obj.get("companyName") or obj.get("company") or obj.get("org") or "",
                "contactName": obj.get("contactName") or obj.get("name") or obj.get("fullName") or "",
                "mobile": clean_phone(obj.get("mobile") or obj.get("phone") or obj.get("tel") or ""),
                "email": str(obj.get("email") or "").lower(),
                "designation": obj.get("designation") or obj.get("title") or obj.get("role") or "",
                "website": normalize_url(obj.get("website") or obj.get("url") or final_url),
                "address": obj.get("address") or obj.get("location") or "",
            }
            return {
                "crawled": True,
                "sourceType": "python_json_url",
                "finalUrl": final_url,
                "extractedText": body[:1500],
                "fields": fields,
            }
        except Exception:
            pass

    parsed_main = extract_html_fields(body, final_url)
    fields = parsed_main["fields"]

    # Concurrent fallback to /contact, /contact-us, / and discovered contact links when needed
    origin = f"{urllib.parse.urlparse(final_url).scheme}://{urllib.parse.urlparse(final_url).netloc}"
    needs_fallback = (
        status >= 400
        or not fields["companyName"]
        or not fields["mobile"]
        or not fields["email"]
        or not fields["address"]
    )
    if needs_fallback:
        candidates = []
        for p in ("/contact", "/contact-us", "/"):
            u = urllib.parse.urljoin(origin, p)
            if u != final_url and u not in candidates:
                candidates.append(u)
        for u in parsed_main["contact_links"][:2]:
            if u != final_url and u not in candidates:
                candidates.append(u)

        if candidates:
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                futs = {pool.submit(fetch_url, u, False): u for u in candidates[:4]}
                for fut in concurrent.futures.as_completed(futs):
                    try:
                        fb = fut.result()
                        if fb and fb["status"] < 400:
                            fb_res = extract_html_fields(fb["body"], fb["final_url"])
                            for k in ("companyName", "contactName", "mobile", "email", "designation", "address"):
                                if fb_res["fields"].get(k) and not fields.get(k):
                                    fields[k] = fb_res["fields"][k]
                            for vcf in fb_res["vcf_urls"]:
                                if vcf not in parsed_main["vcf_urls"]:
                                    parsed_main["vcf_urls"].append(vcf)
                    except Exception:
                        pass

    # Follow linked .vcf if available
    if parsed_main["vcf_urls"] and (not fields["mobile"] or not fields["email"] or not fields["contactName"]):
        try:
            vcf_resp = fetch_url(parsed_main["vcf_urls"][0], False)
            if "BEGIN:VCARD" in vcf_resp["body"].upper():
                vcf_fields = parse_vcard(vcf_resp["body"])
                for k in ("companyName", "contactName", "mobile", "email", "designation", "address"):
                    if vcf_fields.get(k) and not fields.get(k):
                        fields[k] = vcf_fields[k]
        except Exception:
            pass

    # The site said the page is missing or broken (404, 500, ...), and neither it nor the site's other
    # pages gave any contact details: that is not a successful read (the same rule as urlCrawler.js,
    # which then tries its own reader and gives the visitor the reason).
    try:
        code = int(status or 0)
    except (TypeError, ValueError):
        code = 0
    if not (fields["mobile"] or fields["email"] or fields["address"]) and not (200 <= code < 400):
        if code in (404, 410):
            raise RuntimeError(f"Target URL returned HTTP {code} (page not found)")
        raise RuntimeError(f"Target URL returned HTTP {code}" if 100 <= code <= 599 else "Target URL returned no valid HTTP status")

    return {
        "crawled": True,
        "sourceType": "python_urllib_html",
        "finalUrl": final_url,
        "extractedText": parsed_main["snippet"],
        "visibleLength": parsed_main["visible_len"],
        # A server's test page or a parked domain: urlCrawler.js reports "no content yet" when the
        # headless browser finds no contact details there either.
        "placeholder": parsed_main["placeholder"],
        "fields": fields,
    }


def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        print(json.dumps({"error": "URL argument is required"}))
        sys.exit(1)
    try:
        res = crawl_url(sys.argv[1])
        print(json.dumps(res, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"error": str(exc)}))
        sys.exit(2)


if __name__ == "__main__":
    main()
