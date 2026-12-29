"""Unit tests for the consolidated pure-stdlib Synapse sidecars (OCR + DocExtract)."""
from __future__ import annotations

import base64
import importlib.util
import io
import json
import os
import pathlib
import threading
import unittest
from unittest import mock
import urllib.error
import urllib.request
import zipfile

MODULE_PATH = pathlib.Path(__file__).resolve().parent.parent / "synapse-sidecars.py"
spec = importlib.util.spec_from_file_location("synapse_sidecars", MODULE_PATH)
assert spec and spec.loader
sidecars = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sidecars)


def _make_docx_bytes(text: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(
            "word/document.xml",
            (
                '<?xml version="1.0" encoding="UTF-8"?>'
                '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                f"<w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>"
            ),
        )
    return buf.getvalue()


def _make_epub_bytes(title: str, body: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(
            "OEBPS/ch1.xhtml",
            f"<html><head><title>{title}</title><style>p{{color:red}}</style></head>"
            f"<body><p>{body}</p><script>bad()</script></body></html>",
        )
    return buf.getvalue()


class LiteSidecarsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.servers = sidecars.create_servers(
            ocr_host="127.0.0.1", ocr_port=0, doc_host="127.0.0.1", doc_port=0
        )
        cls.threads = []
        cls.ports: dict[str, int] = {}
        for name, srv in cls.servers:
            cls.ports[name] = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            cls.threads.append(t)

    @classmethod
    def tearDownClass(cls) -> None:
        for _name, srv in cls.servers:
            srv.shutdown()
            srv.server_close()

    def _get(self, port: int, path: str) -> tuple[int, dict]:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def _post(
        self, port: int, path: str, body: dict, headers: dict[str, str] | None = None
    ) -> tuple[int, dict]:
        data = json.dumps(body).encode("utf-8")
        req_headers = {"Content-Type": "application/json"}
        if headers:
            req_headers.update(headers)
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            data=data,
            headers=req_headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_only_ocr_and_docextract_listeners_started(self) -> None:
        names = {name for name, _ in self.servers}
        self.assertEqual(names, {"ocr", "docextract"})

    def test_ocr_healthz(self) -> None:
        code, body = self._get(self.ports["ocr"], "/healthz")
        self.assertEqual(code, 200)
        self.assertTrue(body["ok"])
        self.assertTrue(body["ready"])
        self.assertEqual(body["engine"], "tesseract")

    def test_ocr_validation_errors(self) -> None:
        code, _ = self._post(self.ports["ocr"], "/ocr", {})
        self.assertEqual(code, 400)
        code, _ = self._post(self.ports["ocr"], "/ocr", {"image_base64": "!!!not-base64!!!"})
        self.assertEqual(code, 400)
        code, _ = self._post(self.ports["ocr"], "/ocr", {"image_base64": ""})
        self.assertEqual(code, 400)

    def test_ocr_rejects_oversized_payload_413(self) -> None:
        old_limit = sidecars.MAX_OCR_BYTES
        sidecars.MAX_OCR_BYTES = 10
        try:
            payload = base64.b64encode(b"x" * 20).decode("ascii")
            code, _ = self._post(self.ports["ocr"], "/ocr", {"image_base64": payload})
            self.assertEqual(code, 413)
        finally:
            sidecars.MAX_OCR_BYTES = old_limit

    def test_docextract_healthz(self) -> None:
        code, body = self._get(self.ports["docextract"], "/healthz")
        self.assertEqual(code, 200)
        self.assertTrue(body["ok"])
        self.assertTrue(body["ready"])
        self.assertEqual(body["engine"], "tika")
        self.assertEqual(body["version"], sidecars.DOCEXTRACT_VERSION)

    def test_docextract_text_and_html(self) -> None:
        raw = base64.b64encode(b"hello lite sidecar").decode("ascii")
        code, body = self._post(
            self.ports["docextract"],
            "/extract",
            {"content_base64": raw, "mime_type": "text/plain", "filename": "note.txt"},
        )
        self.assertEqual(code, 200)
        self.assertEqual(body["text"], "hello lite sidecar")
        self.assertEqual(body["engine"], "tika")

        html_raw = base64.b64encode(b"<h1>Title</h1><script>x()</script><p>Body</p>").decode("ascii")
        code, body = self._post(
            self.ports["docextract"],
            "/extract",
            {"content_base64": html_raw, "mime_type": "text/html", "filename": "doc.html"},
        )
        self.assertEqual(code, 200)
        self.assertIn("Title", body["text"])
        self.assertIn("Body", body["text"])
        self.assertNotIn("x()", body["text"])

    def test_docextract_docx(self) -> None:
        raw = base64.b64encode(_make_docx_bytes("Synappse lite docx ok")).decode("ascii")
        code, body = self._post(
            self.ports["docextract"],
            "/extract",
            {
                "content_base64": raw,
                "mime_type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "filename": "test.docx",
            },
        )
        self.assertEqual(code, 200)
        self.assertEqual(body["text"], "Synappse lite docx ok")
        self.assertEqual(body["structured"]["pageCount"], 1)

    def test_docextract_epub(self) -> None:
        raw = base64.b64encode(_make_epub_bytes("T", "Chapter one text")).decode("ascii")
        code, body = self._post(
            self.ports["docextract"],
            "/extract",
            {
                "content_base64": raw,
                "mime_type": "application/epub+zip",
                "filename": "book.epub",
            },
        )
        self.assertEqual(code, 200)
        self.assertIn("Chapter one text", body["text"])
        self.assertNotIn("bad()", body["text"])
        self.assertEqual(body["structured"]["pageCount"], 1)

    def test_docextract_corrupt_and_unsupported_return_422(self) -> None:
        corrupt = base64.b64encode(b"not a zip").decode("ascii")
        code, _ = self._post(
            self.ports["docextract"],
            "/extract",
            {
                "content_base64": corrupt,
                "mime_type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "filename": "bad.docx",
            },
        )
        self.assertEqual(code, 422)

        corrupt_pdf = base64.b64encode(b"%PDF-broken").decode("ascii")
        # If pdfinfo is not installed on dev host, skip only the PDF binary assertion
        import shutil

        if shutil.which("pdfinfo"):
            code, _ = self._post(
                self.ports["docextract"],
                "/extract",
                {"content_base64": corrupt_pdf, "mime_type": "application/pdf", "filename": "bad.pdf"},
            )
            self.assertEqual(code, 422)

        unknown = base64.b64encode(b"\x00\x01\x02").decode("ascii")
        code, _ = self._post(
            self.ports["docextract"],
            "/extract",
            {"content_base64": unknown, "mime_type": "application/x-unknown", "filename": "blob.bin"},
        )
        self.assertEqual(code, 422)

    def test_docextract_rejects_oversized_payload_413(self) -> None:
        old_limit = sidecars.MAX_DOC_BYTES
        sidecars.MAX_DOC_BYTES = 10
        try:
            payload = base64.b64encode(b"y" * 20).decode("ascii")
            code, _ = self._post(
                self.ports["docextract"],
                "/extract",
                {"content_base64": payload, "mime_type": "text/plain", "filename": "big.txt"},
            )
            self.assertEqual(code, 413)
        finally:
            sidecars.MAX_DOC_BYTES = old_limit

    def test_default_bind_host_is_loopback(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=False):
            for key in ("SIDECAR_HOST", "TESSERACT_HOST", "DOCEXTRACT_HOST"):
                os.environ.pop(key, None)
            servers = sidecars.create_servers(ocr_port=0, doc_port=0)
            try:
                for _name, srv in servers:
                    self.assertEqual(srv.server_address[0], "127.0.0.1")
            finally:
                for _name, srv in servers:
                    srv.server_close()

    def test_sidecar_token_enforcement(self) -> None:
        raw = base64.b64encode(b"token-protected").decode("ascii")
        extract_body = {"content_base64": raw, "mime_type": "text/plain", "filename": "a.txt"}

        with mock.patch.dict(os.environ, {"SYNAPSE_SIDECAR_TOKEN": "s3cr3t-tok"}):
            # Health endpoints stay accessible without token.
            for name in ("ocr", "docextract"):
                code, _ = self._get(self.ports[name], "/healthz")
                self.assertEqual(code, 200)
                code, _ = self._get(self.ports[name], "/health")
                self.assertEqual(code, 200)

            # Missing token -> 401 on both OCR and DocExtract.
            code, _ = self._post(self.ports["ocr"], "/ocr", {})
            self.assertEqual(code, 401)
            code, _ = self._post(self.ports["docextract"], "/extract", extract_body)
            self.assertEqual(code, 401)

            # Wrong token -> 401 on both OCR and DocExtract.
            bad_hdr = {"X-Synapse-Sidecar-Token": "wrong-tok"}
            code, _ = self._post(self.ports["ocr"], "/ocr", {}, headers=bad_hdr)
            self.assertEqual(code, 401)
            code, _ = self._post(self.ports["docextract"], "/extract", extract_body, headers=bad_hdr)
            self.assertEqual(code, 401)

            # Valid token -> passes auth (200 on DocExtract, 400 validation on empty OCR body).
            ok_hdr = {"X-Synapse-Sidecar-Token": "s3cr3t-tok"}
            code, body = self._post(self.ports["docextract"], "/extract", extract_body, headers=ok_hdr)
            self.assertEqual(code, 200)
            self.assertEqual(body["text"], "token-protected")
            code, _ = self._post(self.ports["ocr"], "/ocr", {}, headers=ok_hdr)
            self.assertEqual(code, 400)


if __name__ == "__main__":
    unittest.main()
