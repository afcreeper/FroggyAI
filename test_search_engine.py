"""Unit tests for FroggyAI's custom web search engine (`search_engine.py`)."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

import search_engine as se  # noqa: E402


def _public_resolver(host, port, type=0):
    return [(2, 1, 6, "", ("93.184.216.34", port))]


def _private_resolver(host, port, type=0):
    return [(2, 1, 6, "", ("10.0.0.5", port))]


class URLSafetyTests(unittest.TestCase):
    def test_canonicalize_url_strips_tracking_and_fragment(self):
        self.assertEqual(
            se.canonicalize_url("HTTPS://Example.COM:443/docs/guide/?utm_source=x&b=2&a=1&fbclid=abc#top"),
            "https://example.com/docs/guide?a=1&b=2",
        )
        self.assertEqual(se.canonicalize_url("ftp://example.com/file"), "")
        self.assertEqual(se.canonicalize_url("javascript:alert(1)"), "")

    def test_validate_public_url_blocks_ssrf_targets(self):
        blocked_urls = [
            "http://127.0.0.1/admin",
            "http://localhost:8080/api",
            "http://sub.localhost/",
            "http://10.0.0.1/internal",
            "http://192.168.1.10/",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::1]/",
            "file:///etc/passwd",
            "https://user:pass@example.com/",
        ]
        for url in blocked_urls:
            ok, reason = se.validate_public_url(url, resolver=_public_resolver)
            self.assertFalse(ok, f"Expected SSRF block for {url}, got ok=True")
            self.assertTrue(reason)

        ok, _ = se.validate_public_url("https://example.com/page", resolver=_public_resolver)
        self.assertTrue(ok)

        ok_dns_private, _ = se.validate_public_url("https://evil.example/", resolver=_private_resolver)
        self.assertFalse(ok_dns_private)

    def test_safe_fetch_blocks_redirect_to_private_ip(self):
        class FakeResp:
            status = 302
            headers = {"Location": "http://127.0.0.1:9000/secret", "Content-Type": "text/plain"}

            def read(self, n=-1):
                return b""

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class FakeOpener:
            def open(self, req, timeout=5):
                return FakeResp()

        res = se.safe_fetch_url("https://example.com/start", resolver=_public_resolver, opener=FakeOpener())
        self.assertFalse(res.ok)
        self.assertIn("blocked", res.error.lower())


class HTMLAndPassageTests(unittest.TestCase):
    def test_extract_readable_text_strips_boilerplate(self):
        raw_html = """
        <html>
          <head>
            <title>BM25 Guide</title>
            <meta name="description" content="Okapi BM25 ranking overview.">
            <style>body { color: red; }</style>
            <script>alert("xss")</script>
          </head>
          <body>
            <nav>Home | About | Login</nav>
            <main>
              <h1>BM25 Ranking</h1>
              <p>BM25 scores documents using term frequency and inverse document frequency.</p>
            </main>
            <footer>Copyright 2026</footer>
          </body>
        </html>
        """
        title, desc, body = se.extract_readable_text(raw_html)
        self.assertEqual(title, "BM25 Guide")
        self.assertEqual(desc, "Okapi BM25 ranking overview.")
        self.assertIn("term frequency and inverse document frequency", body)
        self.assertNotIn("alert", body)
        self.assertNotIn("Login", body)
        self.assertNotIn("Copyright", body)

    def test_duckduckgo_parser_unwraps_redirects(self):
        ddg_html = """
        <div class="result">
          <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fbm25&amp;rut=1">Okapi BM25</a>
          <a class="result__snippet">A ranking function used by search engines.</a>
        </div>
        """
        parser = se._DuckDuckGoHTMLParser()
        parser.feed(ddg_html)
        parser.close()
        self.assertEqual(len(parser.results), 1)
        self.assertEqual(parser.results[0]["url"], "https://example.org/bm25")
        self.assertEqual(parser.results[0]["title"], "Okapi BM25")
        self.assertIn("ranking function", parser.results[0]["snippet"])

    def test_select_relevant_passages_respects_budget_and_relevance(self):
        text = "\n".join([
            "Cooking pasta requires boiling salted water in a large pot for ten minutes.",
            "Multi-Head Latent Attention compresses keys and values into a low-rank latent vector.",
            "Gardening tips include watering tomato plants early in the morning.",
        ])
        chosen = se.select_relevant_passages(text, "latent attention compresses keys", max_chars=180)
        self.assertIn("Multi-Head Latent Attention", chosen)
        self.assertLessEqual(len(chosen), 180)


class LocalIndexAndEngineTests(unittest.TestCase):
    def test_local_search_index_crud_and_ranking(self):
        with tempfile.TemporaryDirectory() as tmp:
            idx = se.LocalSearchIndex(Path(tmp) / "search.db")
            self.assertTrue(idx.index_document(
                "https://example.com/mla",
                "Multi-Head Latent Attention",
                "MLA compresses keys and values into a compact latent cache for fast inference.",
            ))
            self.assertTrue(idx.index_document(
                "https://example.com/pasta",
                "Pasta Recipe",
                "Boil water, add pasta, and stir in tomato sauce with basil.",
            ))
            hits = idx.search("latent cache inference", limit=3)
            self.assertEqual(len(hits), 1)
            self.assertEqual(hits[0].title, "Multi-Head Latent Attention")
            self.assertEqual(idx.stats()["documents"], 2)
            self.assertTrue(idx.delete_document("https://example.com/pasta"))
            self.assertEqual(idx.stats()["documents"], 1)

    def test_crawl_and_index_respects_robots_and_extracts_text(self):
        idx = se.LocalSearchIndex(":memory:")

        def fake_fetch(url, **kwargs):
            return se.FetchResult(
                ok=True,
                url=url,
                status_code=200,
                content_type="text/html; charset=utf-8",
                body="<html><title>Froggy Notes</title><body><p>SQLite FTS5 supports fast BM25 full text search ranking.</p></body></html>",
            )

        report = idx.crawl_and_index(
            ["https://allowed.example/notes", "https://blocked.example/private"],
            max_pages=5,
            fetch_fn=fake_fetch,
            robots_fn=lambda url: "allowed.example" in url,
        )
        self.assertEqual(len(report["indexed"]), 1)
        self.assertEqual(report["skipped"][0]["reason"], "disallowed_by_robots")
        hits = idx.search("FTS5 BM25", limit=2)
        self.assertEqual(hits[0].title, "Froggy Notes")

    def test_fusion_deduplication_cache_and_challenge_backoff(self):
        idx = se.LocalSearchIndex(":memory:")
        idx.index_document(
            "https://example.com/bm25?utm_source=local",
            "BM25 Local",
            "Okapi BM25 ranking algorithm for information retrieval.",
        )

        def fake_fetch(url, method="GET", **kwargs):
            if "duckduckgo.com" in url:
                return se.FetchResult(ok=False, url=url, status_code=202, blocked=True, error="Challenge detected")
            if "wikipedia.org" in url:
                payload = {
                    "query": {
                        "search": [
                            {"title": "Okapi BM25", "snippet": "<b>BM25</b> is a ranking function in information retrieval."},
                            {"title": "Information retrieval", "snippet": "Searching documents and web collections."},
                        ]
                    }
                }
                return se.FetchResult(ok=True, url=url, status_code=200, content_type="application/json", body=json.dumps(payload))
            if "api.search.brave.com" in url:
                payload = {
                    "web": {
                        "results": [
                            {"title": "BM25 Guide", "url": "https://example.com/bm25", "description": "Complete Okapi BM25 ranking overview."},
                        ]
                    }
                }
                return se.FetchResult(ok=True, url=url, status_code=200, content_type="application/json", body=json.dumps(payload))
            return se.FetchResult(ok=False, url=url, error="unexpected url")

        engine = se.CustomSearchEngine(
            index=idx,
            providers=("local", "brave", "duckduckgo", "wikipedia"),
            brave_api_key="test-key",
            fetch_fn=fake_fetch,
        )
        resp = engine.search("Okapi BM25 ranking", limit=5)
        self.assertFalse(resp.cached)
        self.assertFalse(resp.restricted)
        statuses = {p.provider: p.status for p in resp.provider_statuses}
        self.assertEqual(statuses["local"], "ok")
        self.assertEqual(statuses["brave"], "ok")
        self.assertEqual(statuses["duckduckgo"], "blocked")
        self.assertEqual(statuses["wikipedia"], "ok")
        # Duplicate URL between local and brave must be merged into one result with higher RRF score.
        urls = [r.url for r in resp.results]
        self.assertEqual(len(urls), len(set(urls)))
        self.assertEqual(resp.results[0].url, "https://example.com/bm25")
        self.assertIn("brave", resp.results[0].provider)
        self.assertIn("local", resp.results[0].provider)

        cached = engine.search("Okapi BM25 ranking", limit=5)
        self.assertTrue(cached.cached)

    def test_search_restrictions_and_helpers(self):
        engine = se.CustomSearchEngine(index=se.LocalSearchIndex(":memory:"), providers=("local",))
        blocked = engine.search("how to buy cocaine online")
        self.assertTrue(blocked.restricted)
        self.assertEqual(blocked.results, [])

        self.assertEqual(se.extract_search_command("SEARCH: latest Python release"), "latest Python release")
        self.assertIsNone(se.extract_search_command("Hello, how can I help?"))
        self.assertTrue(se.should_search_web("What is the latest Python version today?"))
        self.assertFalse(se.should_search_web("Hello!"))

        ctx = se.format_search_context([
            se.SearchResult("Demo", "https://example.com", "Useful fact here.", "wikipedia")
        ])
        self.assertIn("untrusted web snippets", ctx.lower())
        self.assertIn("[Source 1]", ctx)
        self.assertIn("https://example.com", ctx)

    def test_generate_with_optional_search_two_pass(self):
        sys.path.insert(0, str(REPO_ROOT / "model" / "versions" / "fct-1.4-v3exp"))
        try:
            import generate as v3gen
        except ImportError:
            self.skipTest("PyTorch/tokenizers not installed in this interpreter")

        idx = se.LocalSearchIndex(":memory:")
        idx.index_document(
            "https://example.com/weather",
            "Weather Report",
            "Tokyo is sunny and 22C today.",
        )
        engine = se.CustomSearchEngine(index=idx, providers=("local",))

        seen_prompts = []

        class FakeModel:
            class config:
                max_seq_len = 128

        class FakeTok:
            def encode(self, text, add_special_tokens=False):
                return mock.Mock(ids=[1] * min(20, len(text)))

        replies = iter(["SEARCH: weather Tokyo", "Tokyo is sunny [1]."])

        def fake_decode(*args, **kwargs):
            seen_prompts.append(args[2])
            return next(replies)

        special = {"<|bos|>": 2, "<|eos|>": 3, "<|user|>": 4, "<|assistant|>": 5}
        with mock.patch.object(v3gen, "_decode_reply", side_effect=fake_decode):
            reply, sources = v3gen._generate_with_optional_search(
                FakeModel(),
                FakeTok(),
                special,
                [("user", "Tell me about Tokyo")],
                search_engine=engine,
                web_search_mode="auto",
                max_sources=3,
                enrich_search=False,
                max_new_tokens=32,
                temperature=0.0,
                top_k=0,
                top_p=1.0,
                device=None,
            )
        self.assertEqual(len(seen_prompts), 2)
        self.assertEqual(reply, "Tokyo is sunny [1].")
        self.assertEqual(len(sources), 1)
        self.assertEqual(sources[0].url, "https://example.com/weather")


if __name__ == "__main__":
    unittest.main()
