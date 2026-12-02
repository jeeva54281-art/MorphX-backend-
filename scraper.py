"""Fetch public HTML and extract structured data without a browser engine."""

import codecs
import ipaddress
import re
import socket
import ssl
from html.parser import HTMLParser
from http.client import HTTPConnection, HTTPException
from time import monotonic
from urllib.parse import quote, urljoin, urlsplit, urlunsplit


MAX_BYTES = 2 * 1024 * 1024
MAX_ITEMS = 1000
MAX_TEXT = 150_000
MAX_URL = 4096
REQUEST_TIMEOUT = 18
REDIRECTS = {301, 302, 303, 307, 308}
TLS_CONTEXT = ssl.create_default_context()


class ScrapeError(Exception):
    pass


def normalize_url(value):
    value = value.strip()
    if not value or len(value) > MAX_URL or re.search(r"[\x00-\x20\x7f\ud800-\udfff\\]", value):
        raise ScrapeError("Enter a valid HTTP or HTTPS URL.")
    try:
        parts = urlsplit(value)
        port = parts.port
        host = parts.hostname
        if (parts.scheme not in {"http", "https"} or not host
                or parts.username is not None or parts.password is not None
                or "%" in host):
            raise ValueError
        if port not in (None, 443 if parts.scheme == "https" else 80):
            raise ScrapeError("Use a URL on the standard HTTP or HTTPS port.")
        host = host.encode("idna").decode("ascii")
        if ":" not in host and not re.fullmatch(r"[a-zA-Z0-9.-]+", host):
            raise ValueError
    except (ValueError, UnicodeError) as error:
        raise ScrapeError("Enter a valid HTTP or HTTPS URL.") from error

    authority = f"[{host}]" if ":" in host else host
    path = quote(parts.path or "/", safe="/$&+,:;=@%~!*'()")
    query = quote(parts.query, safe="/?$&+,:;=@%~!*'()[]")
    return urlunsplit((parts.scheme, authority, path, query, ""))


def public_endpoints(host, port):
    try:
        records = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as error:
        raise ScrapeError("Could not resolve the website’s address.") from error

    endpoints = []
    for family, _, _, _, address in records:
        ip = ipaddress.ip_address(address[0])
        if ip.version == 6 and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        if (not ip.is_global or ip.is_multicast or ip.is_reserved
                or (ip.version == 6 and (ip.is_site_local or ip.sixtofour or ip.teredo))):
            raise ScrapeError("Enter a publicly reachable website URL.")
        endpoint = (family, address)
        if endpoint not in endpoints:
            endpoints.append(endpoint)
    if not endpoints:
        raise ScrapeError("Could not resolve the website’s address.")
    return endpoints


def remaining_time(deadline):
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise TimeoutError
    return remaining


def open_connection(parts, deadline):
    secure = parts.scheme == "https"
    port = 443 if secure else 80
    endpoints = public_endpoints(parts.hostname, port)
    for family, address in endpoints:
        connection = socket.socket(family, socket.SOCK_STREAM)
        try:
            connection.settimeout(min(4, remaining_time(deadline)))
            connection.connect(address)
            if secure:
                connection = TLS_CONTEXT.wrap_socket(connection, server_hostname=parts.hostname)
            connection.settimeout(min(7, remaining_time(deadline)))
            http = HTTPConnection(parts.hostname, port)
            http.sock = connection
            return http
        except ssl.SSLCertVerificationError:
            connection.close()
            raise
        except OSError as error:
            connection.close()
            last_error = error
    raise last_error


def fetch_html(url):
    url = normalize_url(url)
    deadline = monotonic() + REQUEST_TIMEOUT
    visited = set()
    for _ in range(6):
        if url in visited:
            raise ScrapeError("The website redirected back to a page already visited.")
        visited.add(url)
        parts = urlsplit(url)
        target = parts.path + (f"?{parts.query}" if parts.query else "")
        try:
            http = open_connection(parts, deadline)
            try:
                http.request("GET", target, headers={
                    "Host": parts.netloc,
                    "User-Agent": "PageSift/1.0",
                    "Accept": "text/html, application/xhtml+xml",
                    "Accept-Encoding": "identity",
                })
                with http.getresponse() as response:
                    location = response.getheader("Location")
                    if response.status in REDIRECTS and location:
                        try:
                            url = normalize_url(urljoin(url, location))
                        except ValueError as error:
                            raise ScrapeError("The website returned an invalid redirect URL.") from error
                        continue
                    if not 200 <= response.status < 300:
                        raise ScrapeError(f"The website returned HTTP {response.status}.")
                    media_type = response.headers.get_content_type()
                    if response.getheader("Content-Type") and media_type not in {
                        "text/html", "application/xhtml+xml",
                    }:
                        raise ScrapeError("This URL did not return an HTML page.")
                    if response.getheader("Content-Encoding", "identity").lower() != "identity":
                        raise ScrapeError("The website sent an unsupported content encoding.")
                    if response.length is not None and response.length > MAX_BYTES:
                        raise ScrapeError("This page exceeds the 2 MB download limit.")
                    data = bytearray()
                    while len(data) <= MAX_BYTES:
                        remaining_time(deadline)
                        chunk = response.read1(min(65536, MAX_BYTES + 1 - len(data)))
                        if not chunk:
                            break
                        data.extend(chunk)
                    if len(data) > MAX_BYTES:
                        raise ScrapeError("This page exceeds the 2 MB download limit.")
                    return url, response.status, decode_html(data, response.headers.get_content_charset())
            finally:
                http.close()
        except TimeoutError as error:
            raise ScrapeError("The website took too long to respond.") from error
        except ssl.SSLCertVerificationError as error:
            raise ScrapeError("The website’s HTTPS certificate could not be verified.") from error
        except (OSError, HTTPException) as error:
            raise ScrapeError("Could not download the page. Check the URL and your connection.") from error
    raise ScrapeError("The website redirected too many times.")


def decode_html(data, header_charset):
    for bom, codec in ((codecs.BOM_UTF8, "utf-8-sig"), (codecs.BOM_UTF16_LE, "utf-16"),
                       (codecs.BOM_UTF16_BE, "utf-16")):
        if data.startswith(bom):
            return data.decode(codec, errors="replace")
    declared = re.search(rb"<meta\b[^>]*?\bcharset\s*=\s*['\"]?([\w-]+)", data[:1024], re.I)
    for charset in (header_charset, declared[1].decode("ascii") if declared else None):
        if charset:
            try:
                browser_aliases = {"iso8859-1", "ascii"}
                codec = codecs.lookup(charset).name
                return data.decode("cp1252" if codec in browser_aliases else codec, errors="replace")
            except (LookupError, UnicodeError):
                continue
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace")


def tidy(value):
    return " ".join(value.split())


HEADINGS = {"h1", "h2", "h3", "h4", "h5", "h6"}
BLOCK_TAGS = HEADINGS | {
    "address", "article", "aside", "blockquote", "br", "dd", "div", "dl", "dt",
    "fieldset", "figcaption", "figure", "footer", "form", "header", "hr", "li", "main",
    "nav", "ol", "p", "pre", "section", "table", "td", "th", "tr", "ul",
}
IGNORED_TAGS = {"script", "style", "template", "noscript", "svg", "iframe"}
HEAD_TAGS = {"head", "base", "link", "meta", "title"}


class PageParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_head = False
        self.ignored = []
        self.base = None
        self.title = ""
        self.description = ""
        self.canonical = ""
        self.language = ""
        self.headings = []
        self.links = []
        self.images = []
        self.text = []
        self.heading = None
        self.link = None
        self.title_parts = None

    def handle_starttag(self, tag, attributes):
        if tag in IGNORED_TAGS:
            self.ignored.append(tag)
        if self.ignored:
            return
        if self.in_head and tag not in HEAD_TAGS:
            self.in_head = False
        attrs = {name: value or "" for name, value in attributes}
        if tag == "html":
            self.language = attrs.get("lang", "").strip()[:100]
        elif tag == "head":
            self.in_head = True
        elif tag == "body":
            self.in_head = False
        elif tag == "title" and not self.title:
            self.title_parts = []
        elif tag == "base" and self.base is None and "href" in attrs:
            self.base = attrs["href"]
        elif tag == "meta" and attrs.get("name", "").lower() == "description":
            self.description = self.description or tidy(attrs.get("content", ""))[:2000]
        elif tag == "link" and "canonical" in attrs.get("rel", "").lower().split():
            self.canonical = self.canonical or attrs.get("href", "")

        if self.in_head:
            return
        if tag in BLOCK_TAGS:
            self.text.append("\n")
        if tag in HEADINGS:
            self.close_heading()
            self.heading = (tag, [])
        elif tag == "a":
            self.close_link()
            if attrs.get("href"):
                self.link = (attrs["href"], [])
        elif tag == "img" and (attrs.get("src") or attrs.get("data-src")):
            alt = tidy(attrs.get("alt", ""))[:2000]
            self.images.append((attrs.get("src") or attrs["data-src"], alt))
            if self.link is not None and alt:
                self.link[1].append(alt)
        elif tag == "br":
            for capture in (self.heading, self.link):
                if capture is not None:
                    capture[1].append(" ")

    def handle_endtag(self, tag):
        if self.ignored:
            if self.ignored[-1] == tag:
                self.ignored.pop()
            return
        if tag == "head":
            self.in_head = False
        elif tag == "title" and self.title_parts is not None:
            self.title = tidy("".join(self.title_parts))[:2000]
            self.title_parts = None
        elif self.heading is not None and tag == self.heading[0]:
            self.close_heading()
        elif tag == "a":
            self.close_link()
        if not self.in_head and tag in BLOCK_TAGS:
            self.text.append("\n")

    def handle_data(self, data):
        if self.ignored:
            return
        if self.title_parts is not None:
            self.title_parts.append(data)
        elif not self.in_head:
            self.text.append(re.sub(r"\s+", " ", data))
            for capture in (self.heading, self.link):
                if capture is not None:
                    capture[1].append(data)

    def close_heading(self):
        if self.heading is not None:
            tag, parts = self.heading
            label = tidy("".join(parts))[:2000]
            if label:
                self.headings.append({"level": int(tag[1]), "text": label})
            self.heading = None

    def close_link(self):
        if self.link is not None:
            url, parts = self.link
            self.links.append((url, tidy("".join(parts))[:2000]))
            self.link = None


def resolve_reference(base, reference):
    try:
        raw = reference.strip()
        if not raw or len(raw) > MAX_URL:
            return None
        absolute = urljoin(base, raw)
        parts = urlsplit(absolute)
        if (parts.scheme in {"https", "http"} and parts.hostname
                and parts.username is None and parts.password is None):
            return absolute
    except ValueError:
        pass
    return None


def unique_references(base, references, label_key):
    items = {}
    for reference, label in references:
        if reference.strip().startswith("#"):
            continue
        url = resolve_reference(base, reference)
        if url and (url not in items or not items[url]):
            items[url] = label
        if len(items) > MAX_ITEMS:
            break
    return [{"url": url, label_key: label} for url, label in items.items()]


def extract_page(html, url, status=200):
    parser = PageParser()
    parser.feed(html)
    parser.close()
    parser.close_heading()
    parser.close_link()
    base = resolve_reference(url, parser.base or "") or url
    links = unique_references(base, parser.links, "text")
    images = unique_references(base, parser.images, "alt")
    lines = (line.strip() for line in "".join(parser.text).split("\n"))
    page_text = "\n".join(line for line in lines if line)
    return {
        "url": url,
        "status": status,
        "title": parser.title,
        "description": parser.description,
        "canonical": resolve_reference(base, parser.canonical),
        "language": parser.language,
        "headings": parser.headings[:MAX_ITEMS],
        "links": links[:MAX_ITEMS],
        "images": images[:MAX_ITEMS],
        "text": page_text[:MAX_TEXT],
        "truncated": [name for name, values, limit in (
            ("headings", parser.headings, MAX_ITEMS), ("links", links, MAX_ITEMS),
            ("images", images, MAX_ITEMS), ("text", page_text, MAX_TEXT),
        ) if len(values) > limit],
    }


def scrape(url):
    started = monotonic()
    final_url, status, html = fetch_html(url)
    result = extract_page(html, final_url, status)
    result["elapsed_ms"] = round((monotonic() - started) * 1000)
    return result


if __name__ == "__main__":
    import json
    import sys

    try:
        result = scrape(json.load(sys.stdin.buffer))
    except ScrapeError as error:
        result = {"error": str(error)}
    print(json.dumps(result))
