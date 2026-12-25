"""Smart online repository & Rust crate discovery (0 cloud tokens; optional local AI ranking)."""

from __future__ import annotations

import json
import pathlib
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

_LAB_TOKENS = ("cache_ext", "gpu_ext")
_SLUG_RE = re.compile(r"[^a-z0-9_-]+")

DEFAULT_PROJECT_SLUG = "default"
PROJECTS_DIR = "projects"
PROJECT_MANIFEST = "project.json"


def _slugify(raw: str) -> str:
    slug = _SLUG_RE.sub("-", raw.lower().strip()).strip("-_")
    return (slug[:40] or "custom-layer").lstrip("-_")


def _is_loopback(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1")


def _detect_risk(text: str) -> str:
    low = text.lower()
    if any(tok in low for tok in _LAB_TOKENS):
        return "lab_warning"
    return "production"


class RepoDiscovery:
    def __init__(
        self,
        github_api_base: str = "https://api.github.com",
        crates_api_base: str = "https://crates.io/api/v1",
    ) -> None:
        self.github_api_base = github_api_base.rstrip("/")
        self.crates_api_base = crates_api_base.rstrip("/")

    def _get_json(self, url: str, timeout_s: int = 8) -> dict[str, Any]:
        opener = (
            urllib.request.build_opener(urllib.request.ProxyHandler({}))
            if _is_loopback(url)
            else urllib.request.build_opener()
        )
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/json",
                "User-Agent": "AI-OS-Studio/2.4",
            },
            method="GET",
        )
        with opener.open(req, timeout=timeout_s) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def search_github(self, query: str, limit: int = 6, timeout_s: int = 8) -> list[dict[str, Any]]:
        clean = query.strip()
        if not clean:
            return []
        per_page = max(1, min(12, int(limit)))
        qs = urllib.parse.urlencode(
            {"q": clean, "sort": "stars", "order": "desc", "per_page": per_page}
        )
        url = f"{self.github_api_base}/search/repositories?{qs}"
        try:
            data = self._get_json(url, timeout_s=timeout_s)
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
            raise RuntimeError(f"GitHub discovery failed: {exc}") from exc

        results: list[dict[str, Any]] = []
        for item in data.get("items", []):
            full_name = str(item.get("full_name") or item.get("name") or "")
            desc = str(item.get("description") or "")
            repo_url = str(item.get("clone_url") or item.get("html_url") or "")
            lic = item.get("license")
            lic_name = str(lic.get("spdx_id") or "") if isinstance(lic, dict) else ""
            results.append(
                {
                    "id": _slugify(full_name.replace("/", "-")),
                    "name": full_name,
                    "upstream_repo": full_name,
                    "repo_url": repo_url,
                    "description": desc,
                    "stars": int(item.get("stargazers_count") or 0),
                    "language": str(item.get("language") or "unknown"),
                    "default_branch": str(item.get("default_branch") or "main"),
                    "updated_at": str(item.get("updated_at") or "")[:10],
                    "license": lic_name,
                    "category": "custom_repo",
                    "risk_level": _detect_risk(f"{full_name} {desc}"),
                    "source": "github",
                }
            )
        return results

    def search_crates(self, query: str, limit: int = 5, timeout_s: int = 8) -> list[dict[str, Any]]:
        clean = query.strip()
        if not clean:
            return []
        per_page = max(1, min(12, int(limit)))
        qs = urllib.parse.urlencode({"q": clean, "per_page": per_page})
        url = f"{self.crates_api_base}/crates?{qs}"
        try:
            data = self._get_json(url, timeout_s=timeout_s)
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
            raise RuntimeError(f"Crates.io discovery failed: {exc}") from exc

        results: list[dict[str, Any]] = []
        for item in data.get("crates", []):
            name = str(item.get("name") or "")
            desc = str(item.get("description") or "")
            repo = str(item.get("repository") or "")
            version = str(item.get("max_stable_version") or item.get("newest_version") or "main")
            results.append(
                {
                    "id": _slugify(f"crate-{name}"),
                    "name": f"{name} (v{version})",
                    "upstream_repo": "",
                    "repo_url": repo,
                    "description": desc,
                    "stars": int(item.get("downloads") or 0),
                    "language": "Rust",
                    "default_branch": f"v{version}" if version and version != "main" else "main",
                    "updated_at": str(item.get("updated_at") or "")[:10],
                    "license": "",
                    "category": "custom_repo",
                    "risk_level": _detect_risk(f"{name} {desc}"),
                    "source": "crates",
                }
            )
        return results

    def recommend_with_local_ai(
        self, query: str, candidates: list[dict[str, Any]], backend: Any
    ) -> dict[str, Any]:
        """On-demand local model recommendation over discovered candidates (<= 2,500 tokens)."""
        healthy, detail = backend.health_check()
        if not healthy:
            return {"ok": False, "status": "backend_offline", "error": detail}
        if not candidates:
            return {"ok": False, "status": "empty", "error": "no candidates to rank"}

        compact = "\n".join(
            f"- {c['name']} ({c['stars']} | {c['language']} | risk={c['risk_level']}): "
            f"{c['description'][:160]}"
            for c in candidates[:6]
        )
        prompt = (
            f"User wants to add a layer to their AI-OS for: '{query}'.\n"
            "From the options below, pick the best 1–2 choices and explain why in plain English "
            "(under 140 words; warn against any risk=lab_warning for daily drivers).\n\n"
            f"{compact}"
        )[:9000]
        res = backend.generate(prompt)
        if not res.ok:
            return {"ok": False, "status": "failed", "error": res.error}
        return {"ok": True, "status": "recommended", "model": res.model, "text": res.content.strip()}


def list_workspaces(repo_root: pathlib.Path) -> list[dict[str, Any]]:
    """List all workspaces discovered under projects/<slug>/project.json.

    Always includes the default workspace (projects/default/) even if its
    project.json is missing, so existing callers always have a fallback.
    Returns list of {slug, name, path, project_json}.
    """
    root = repo_root.resolve()
    projects_dir = root / PROJECTS_DIR
    workspaces: dict[str, dict[str, Any]] = {}

    # Always register default first
    default_path = projects_dir / DEFAULT_PROJECT_SLUG
    default_manifest = default_path / PROJECT_MANIFEST
    workspaces[DEFAULT_PROJECT_SLUG] = {
        "slug": DEFAULT_PROJECT_SLUG,
        "name": "Default Project",
        "path": str(default_path.relative_to(root)),
        "project_json": _load_project_manifest(default_manifest) if default_manifest.exists() else None,
        "is_default": True,
    }

    if projects_dir.exists():
        for child in sorted(projects_dir.iterdir()):
            if not child.is_dir():
                continue
            slug = child.name
            manifest = child / PROJECT_MANIFEST
            if slug == DEFAULT_PROJECT_SLUG:
                continue  # already added above
            workspaces[slug] = {
                "slug": slug,
                "name": slug.replace("-", " ").replace("_", " ").title(),
                "path": str(child.relative_to(root)),
                "project_json": _load_project_manifest(manifest) if manifest.exists() else None,
                "is_default": False,
            }

    return list(workspaces.values())


def _load_project_manifest(manifest_path: pathlib.Path) -> dict[str, Any] | None:
    """Load and return a project.json manifest, or None on read/parse failure."""
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def load_project(repo_root: pathlib.Path, slug: str = DEFAULT_PROJECT_SLUG) -> dict[str, Any]:
    """Load a single project manifest by slug, defaulting to ``default``."""
    root = repo_root.resolve()
    manifest = root / PROJECTS_DIR / slug / PROJECT_MANIFEST
    data = _load_project_manifest(manifest)
    if data is None:
        return {
            "slug": slug,
            "name": slug.replace("-", " ").replace("_", " ").title(),
            "path": f"{PROJECTS_DIR}/{slug}",
            "project_json": None,
            "is_default": slug == DEFAULT_PROJECT_SLUG,
        }
    data["slug"] = slug
    data["path"] = f"{PROJECTS_DIR}/{slug}"
    data["is_default"] = slug == DEFAULT_PROJECT_SLUG
    return data


def write_project_manifest(
    repo_root: pathlib.Path, slug: str, manifest: dict[str, Any]
) -> pathlib.Path:
    """Write a project.json manifest under projects/<slug>/project.json."""
    root = repo_root.resolve()
    project_dir = root / PROJECTS_DIR / slug
    project_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = project_dir / PROJECT_MANIFEST
    manifest_path.write_text(
        json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n"
    )
    return manifest_path
