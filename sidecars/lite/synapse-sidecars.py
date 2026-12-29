#!/usr/bin/env python3
"""Unified lightweight Synapse sidecars (pure Python 3 stdlib, ~7 MiB idle RSS).

Replaces the heavy FastAPI/JVM/ONNX sidecars with two loopback/internal HTTP servers:
  - <host>:8771  Tesseract CLI OCR          (GET /healthz, POST /ocr)
  - <host>:8776  DocExtract (Poppler+ZIP)   (GET /healthz, POST /extract)

The local bge-m3 embedding sidecar (:8775) has been retired; use
EMBEDDING_PROVIDER=none (lexical memory search) or EMBEDDING_PROVIDER=openai-compatible.
"""
from __future__ import annotations

import base64
import binascii
import hmac
import html
import json
import os
import re
import signal
import subprocess
import tempfile
import threading
import time
import xml.etree.ElementTree as ET
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_OCR_BYTES = int(os.environ.get("TESSERACT_MAX_IMAGE_BYTES", str(20 * 1024 * 1024)))
MAX_DOC_BYTES = int(os.environ.get("DOCEXTRACT_MAX_BYTES", str(40 * 1024 * 1024)))
MAX_UNCOMPRESSED_BYTES = int(
    os.environ.get(
        "DOCEXTRACT_MAX_UNCOMPRESSED_BYTES",
        str(max(MAX_DOC_BYTES * 4, 64 * 1024 * 1024)),
    )
)
SOCKET_TIMEOUT_S = float(os.environ.get("SIDECAR_SOCKET_TIMEOUT_S", "30"))
DOCEXTRACT_VERSION = (
    os.environ.get("TIKA_VERSION") or os.environ.get("DOCEXTRACT_VERSION") or "3.0.0"
).strip() or "3.0.0"
OCR_TIMEOUT_S = float(os.environ.get("TESSERACT_TIMEOUT_S", "60"))
DOC_TIMEOUT_S = float(os.environ.get("DOCEXTRACT_TIMEOUT_S", "55"))

_ocr_sem = threading.BoundedSemaphore(
    max(1, int(os.environ.get("TESSERACT_MAX_CONCURRENCY", "2")))
)
_doc_sem = threading.BoundedSemaphore(
    max(1, int(os.environ.get("DOCEXTRACT_MAX_CONCURRENCY", "2")))
)


def _json_resp(handler: BaseHTTPRequestHandler, code: int, payload: dict) -> None:
    raw = json.dumps(payload).encode("utf-8")
    handler.send_response(code)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(raw)))
    handler.end_headers()
    handler.wfile.write(raw)


def _check_sidecar_token(handler: BaseHTTPRequestHandler) -> bool:
    expected = os.environ.get("SYNAPSE_SIDECAR_TOKEN", "")
    if not expected:
        return True
    provided = handler.headers.get("X-Synapse-Sidecar-Token", "")
    if not provided:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))


def _read_json(handler: BaseHTTPRequestHandler, limit: int) -> tuple[dict | None, int, str]:
    try:
        length = int(handler.headers.get("Content-Length", "0"))
    except ValueError:
        return None, 400, "invalid Content-Length"
    if length < 0:
        return None, 400, "invalid Content-Length"
    if length > limit:
        return None, 413, "payload too large"
    try:
        body = handler.rfile.read(length) if length else b"{}"
    except TimeoutError:
        return None, 408, "request timeout"
    try:
        parsed = json.loads(body.decode("utf-8"))
        if not isinstance(parsed, dict):
            return None, 400, "invalid json"
        return parsed, 200, ""
    except Exception:
        return None, 400, "invalid json"


def _available_tess_langs() -> set[str]:
    try:
        out = subprocess.check_output(
            ["tesseract", "--list-langs"],
            stderr=subprocess.STDOUT,
            text=True,
            timeout=5,
        )
        langs = set()
        for line in out.splitlines():
            s = line.strip()
            if s and not s.startswith("List of"):
                langs.add(s)
        return langs or {"eng"}
    except Exception:
        return {"eng"}


_TESS_LANGS = _available_tess_langs()


def _safe_langs(requested: str | None) -> str:
    if not requested:
        return os.environ.get("TESSERACT_DEFAULT_LANGS", "eng").strip() or "eng"
    parts = [
        p.strip()
        for p in requested.split("+")
        if re.fullmatch(r"[A-Za-z0-9_]+", p.strip())
    ]
    valid = [p for p in parts if p in _TESS_LANGS]
    if valid:
        return "+".join(valid)
    return "eng" if "eng" in _TESS_LANGS else next(iter(_TESS_LANGS))


def _decode_payload(data: dict | None, field: str, max_bytes: int) -> tuple[bytes | None, int, str]:
    if not data or not isinstance(data.get(field), str) or not data.get(field):
        return None, 400, f"invalid or missing {field}"
    try:
        raw = base64.b64decode(data[field], validate=True)
    except (binascii.Error, ValueError):
        return None, 400, "bad base64"
    if len(raw) == 0:
        return None, 400, "empty payload"
    if len(raw) > max_bytes:
        return None, 413, "payload too large"
    return raw, 200, ""


class OcrHandler(BaseHTTPRequestHandler):
    timeout = SOCKET_TIMEOUT_S

    def log_message(self, fmt: str, *args) -> None:
        pass

    def do_GET(self) -> None:
        if self.path.split("?")[0] in ("/healthz", "/health", "/"):
            _json_resp(
                self,
                200,
                {
                    "ok": True,
                    "ready": True,
                    "engine": "tesseract",
                    "langs": "+".join(sorted(_TESS_LANGS)),
                },
            )
            return
        _json_resp(self, 404, {"error": "not found"})

    def do_POST(self) -> None:
        if not _check_sidecar_token(self):
            _json_resp(self, 401, {"error": "unauthorized"})
            return
        if self.path.split("?")[0] != "/ocr":
            _json_resp(self, 404, {"error": "not found"})
            return
        # Allow slightly above base64 expansion so decoded bytes > MAX_OCR_BYTES
        # return 413 instead of a generic 400 from _read_json.
        data, err_code, err_msg = _read_json(
            self, limit=int(MAX_OCR_BYTES * 1.45) + 65536
        )
        if data is None:
            _json_resp(self, err_code, {"error": err_msg})
            return
        raw, err_code, err_msg = _decode_payload(data, "image_base64", MAX_OCR_BYTES)
        if raw is None:
            _json_resp(self, err_code, {"error": err_msg})
            return
        if not _ocr_sem.acquire(blocking=False):
            _json_resp(self, 503, {"error": "ocr busy"})
            return
        langs = _safe_langs(data.get("langs") if data else None)
        try:
            with tempfile.NamedTemporaryFile(suffix=".img", delete=False) as tf:
                tf.write(raw)
                img_path = tf.name
            try:
                proc = subprocess.run(
                    ["tesseract", img_path, "stdout", "-l", langs],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    timeout=OCR_TIMEOUT_S,
                )
                if proc.returncode != 0:
                    _json_resp(
                        self,
                        422,
                        {"error": "tesseract failed", "detail": proc.stderr[-300:]},
                    )
                    return
                _json_resp(
                    self,
                    200,
                    {"text": proc.stdout, "engine": "tesseract", "langs": langs},
                )
            finally:
                try:
                    os.unlink(img_path)
                except OSError:
                    pass
        except subprocess.TimeoutExpired:
            _json_resp(self, 503, {"error": "ocr timeout"})
        finally:
            _ocr_sem.release()


class _ZipSizeExceeded(ValueError):
    pass


def _read_zip_member_bounded(
    zf: zipfile.ZipFile, name: str, remaining: int
) -> bytes:
    info = zf.getinfo(name)
    if info.file_size > remaining:
        raise _ZipSizeExceeded("uncompressed document exceeds size limit")
    chunks: list[bytes] = []
    read_bytes = 0
    with zf.open(info, "r") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            read_bytes += len(chunk)
            if read_bytes > remaining:
                raise _ZipSizeExceeded("uncompressed document exceeds size limit")
            chunks.append(chunk)
    return b"".join(chunks)


def _extract_docx(path: str) -> tuple[str, int]:
    with zipfile.ZipFile(path, "r") as zf:
        if "word/document.xml" not in zf.namelist():
            return "", 0
        raw = _read_zip_member_bounded(zf, "word/document.xml", MAX_UNCOMPRESSED_BYTES)
        root = ET.fromstring(raw)
    paras = []
    for elem in root.iter():
        tag = elem.tag.split("}")[-1]
        if tag == "p":
            texts = [
                t.text for t in elem.iter() if t.tag.split("}")[-1] == "t" and t.text
            ]
            if texts:
                paras.append("".join(texts))
    return "\n".join(paras), max(1, len(paras) // 35 + 1) if paras else 0


def _extract_epub(path: str) -> tuple[str, int]:
    chunks = []
    pages = 0
    remaining = MAX_UNCOMPRESSED_BYTES
    with zipfile.ZipFile(path, "r") as zf:
        names = sorted(
            n for n in zf.namelist() if n.lower().endswith((".xhtml", ".html", ".htm"))
        )
        for n in names:
            member_bytes = _read_zip_member_bounded(zf, n, remaining)
            remaining -= len(member_bytes)
            raw = member_bytes.decode("utf-8", errors="ignore")
            cleaned = re.sub(
                r"<(script|style)[^>]*>.*?</\1>", " ", raw, flags=re.S | re.I
            )
            cleaned = html.unescape(re.sub(r"<[^>]+>", " ", cleaned))
            cleaned = re.sub(r"\s+", " ", cleaned).strip()
            if cleaned:
                chunks.append(cleaned)
                pages += 1
    return "\n\n".join(chunks), pages


def _extract_document(raw: bytes, mime: str, filename: str) -> tuple[int, dict]:
    """Pure extraction helper returning (http_status, json_payload)."""
    if mime == "application/pdf" or filename.endswith(".pdf") or raw[:5] == b"%PDF-":
        with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tf:
            tf.write(raw)
            pdf_path = tf.name
        try:
            info = subprocess.run(
                ["pdfinfo", pdf_path],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=min(20.0, DOC_TIMEOUT_S),
            )
            if info.returncode != 0:
                return 422, {
                    "error": "corrupt or encrypted pdf",
                    "detail": info.stderr[-300:],
                }
            m = re.search(r"^Pages:\s*(\d+)", info.stdout, flags=re.M)
            page_count = int(m.group(1)) if m else 0
            txt = subprocess.run(
                ["pdftotext", "-enc", "UTF-8", pdf_path, "-"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=DOC_TIMEOUT_S,
            )
            if txt.returncode != 0:
                return 422, {
                    "error": "pdftotext failed",
                    "detail": txt.stderr[-300:],
                }
            return 200, {
                "text": txt.stdout,
                "text_format": "plaintext",
                "structured": {
                    "schemaVersion": 1,
                    "pageCount": page_count,
                    "contentType": "application/pdf",
                },
                "engine": "tika",
                "version": DOCEXTRACT_VERSION,
            }
        finally:
            try:
                os.unlink(pdf_path)
            except OSError:
                pass

    if "wordprocessingml" in mime or filename.endswith(".docx"):
        with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as tf:
            tf.write(raw)
            p = tf.name
        try:
            text, pages = _extract_docx(p)
            return 200, {
                "text": text,
                "text_format": "plaintext",
                "structured": {
                    "schemaVersion": 1,
                    "pageCount": pages,
                    "contentType": mime,
                },
                "engine": "tika",
                "version": DOCEXTRACT_VERSION,
            }
        except _ZipSizeExceeded:
            return 413, {"error": "uncompressed docx too large"}
        except (zipfile.BadZipFile, ET.ParseError):
            return 422, {"error": "corrupt docx"}
        finally:
            try:
                os.unlink(p)
            except OSError:
                pass

    if "epub" in mime or filename.endswith(".epub"):
        with tempfile.NamedTemporaryFile(suffix=".epub", delete=False) as tf:
            tf.write(raw)
            p = tf.name
        try:
            text, pages = _extract_epub(p)
            return 200, {
                "text": text,
                "text_format": "plaintext",
                "structured": {
                    "schemaVersion": 1,
                    "pageCount": pages,
                    "contentType": mime,
                },
                "engine": "tika",
                "version": DOCEXTRACT_VERSION,
            }
        except _ZipSizeExceeded:
            return 413, {"error": "uncompressed epub too large"}
        except zipfile.BadZipFile:
            return 422, {"error": "corrupt epub"}
        finally:
            try:
                os.unlink(p)
            except OSError:
                pass

    if (
        mime.startswith("text/")
        or mime in ("application/json", "application/xml")
        or filename.endswith((".txt", ".md", ".csv", ".json", ".html", ".htm", ".xml"))
    ):
        text = raw.decode("utf-8", errors="replace")
        if "html" in mime or filename.endswith((".html", ".htm")):
            text = re.sub(
                r"<(script|style)[^>]*>.*?</\1>", " ", text, flags=re.S | re.I
            )
            text = html.unescape(re.sub(r"<[^>]+>", " ", text))
        return 200, {
            "text": text,
            "text_format": "plaintext",
            "structured": {
                "schemaVersion": 1,
                "pageCount": 1,
                "contentType": mime,
            },
            "engine": "tika",
            "version": DOCEXTRACT_VERSION,
        }

    return 422, {"error": f"unsupported mime_type: {mime}"}


class DocExtractHandler(BaseHTTPRequestHandler):
    timeout = SOCKET_TIMEOUT_S

    def log_message(self, fmt: str, *args) -> None:
        pass

    def do_GET(self) -> None:
        if self.path.split("?")[0] in ("/healthz", "/health", "/"):
            _json_resp(
                self,
                200,
                {
                    "ok": True,
                    "ready": True,
                    "engine": "tika",
                    "version": DOCEXTRACT_VERSION,
                },
            )
            return
        _json_resp(self, 404, {"error": "not found"})

    def do_POST(self) -> None:
        if not _check_sidecar_token(self):
            _json_resp(self, 401, {"error": "unauthorized"})
            return
        if self.path.split("?")[0] != "/extract":
            _json_resp(self, 404, {"error": "not found"})
            return
        data, err_code, err_msg = _read_json(
            self, limit=int(MAX_DOC_BYTES * 1.45) + 65536
        )
        if data is None:
            _json_resp(self, err_code, {"error": err_msg})
            return
        raw, err_code, err_msg = _decode_payload(data, "content_base64", MAX_DOC_BYTES)
        if raw is None:
            _json_resp(self, err_code, {"error": err_msg})
            return
        if not _doc_sem.acquire(blocking=False):
            _json_resp(self, 503, {"error": "docextract busy"})
            return
        mime = (
            (data.get("mime_type") if data else None) or "application/octet-stream"
        ).lower().strip()
        filename = ((data.get("filename") if data else None) or "").lower().strip()
        try:
            code, payload = _extract_document(raw, mime, filename)
            _json_resp(self, code, payload)
        except subprocess.TimeoutExpired:
            # Terminal 422 prevents a 3x55s retry storm on a pathological PDF.
            _json_resp(self, 422, {"error": "docextract parse exceeded time budget"})
        finally:
            _doc_sem.release()


def create_servers(
    ocr_host: str | None = None,
    ocr_port: int | None = None,
    doc_host: str | None = None,
    doc_port: int | None = None,
) -> list[tuple[str, ThreadingHTTPServer]]:
    default_host = os.environ.get("SIDECAR_HOST", "127.0.0.1")
    oh = ocr_host or os.environ.get("TESSERACT_HOST") or default_host
    op = int(ocr_port if ocr_port is not None else os.environ.get("TESSERACT_PORT", "8771"))
    dh = doc_host or os.environ.get("DOCEXTRACT_HOST") or default_host
    dp = int(doc_port if doc_port is not None else os.environ.get("DOCEXTRACT_PORT", "8776"))
    return [
        ("ocr", ThreadingHTTPServer((oh, op), OcrHandler)),
        ("docextract", ThreadingHTTPServer((dh, dp), DocExtractHandler)),
    ]


def _shutdown(*_args) -> None:
    os._exit(0)


def main() -> None:
    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)
    servers = create_servers()
    for name, srv in servers:
        threading.Thread(target=srv.serve_forever, name=name, daemon=True).start()
    ports = ", ".join(f"{name}={srv.server_address[0]}:{srv.server_address[1]}" for name, srv in servers)
    print(f"[synapse-sidecars] listening ({ports})", flush=True)
    while True:
        time.sleep(3600)


if __name__ == "__main__":
    main()
