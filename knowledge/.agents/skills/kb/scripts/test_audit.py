"""Tests for deterministic dual-reader audit, route drift, and explicit boundary checks."""
import datetime as dt
import json
import subprocess
import sys
from pathlib import Path

import pytest

import kb
import kb_rsi as rsi
from test_kb import LESSON, TAXONOMY, TOOL, write

TODAY = dt.date(2026, 12, 17)


def cli(vault: Path, *args: str):
    return subprocess.run(
        [sys.executable, "-B", kb.__file__, "--vault", str(vault), *args],
        capture_output=True, text=True, encoding="utf-8", timeout=15,
    )


def test_check_detects_route_drift_and_ignores_crlf_only_differences(tmp_path):
    write(tmp_path / kb.TAXONOMY, TAXONOMY)
    write(tmp_path / kb.WIKI / "lessons/prod-pull.md", LESSON)
    # Before first build: check does not write or falsely report drift.
    initial = kb.build(tmp_path, TODAY, write=False)
    assert initial.errors == []
    assert not any("路由投影" in w for w in initial.warnings)

    assert kb.build(tmp_path, TODAY, write=True).errors == []
    assert not any("路由投影" in w for w in kb.build(tmp_path, TODAY, write=False).warnings)

    # CRLF line endings on Windows must not trigger false drift.
    router = tmp_path / "ROUTER.md"
    router.write_bytes(router.read_bytes().replace(b"\n", b"\r\n"))
    assert not any("路由投影" in w for w in kb.build(tmp_path, TODAY, write=False).warnings)

    # Hand-editing a generated route triggers a drift warning without mutating disk.
    router.write_text(router.read_text(encoding="utf-8") + "\n<!-- manual edit -->\n", encoding="utf-8")
    drifted = kb.build(tmp_path, TODAY, write=False)
    assert drifted.errors == []
    assert any("路由投影与当前卡片不一致" in w and "ROUTER.md" in w for w in drifted.warnings)

    # Rebuilding clears the drift.
    assert kb.build(tmp_path, TODAY, write=True).errors == []
    assert not any("路由投影" in w for w in kb.build(tmp_path, TODAY, write=False).warnings)


def test_audit_prioritizes_risk_and_reuse_and_balances_source_check_sample(tmp_path):
    write(tmp_path / kb.TAXONOMY, TAXONOMY)

    # 1. Active lesson with high reuse and a long summary
    high_use = LESSON.replace(
        "summary: 生产机只 pull 不 build",
        "summary: " + "生产机严禁现场构建镜像，必须先在构建机打包并校验哈希再拉取运行。" * 5,
    ).replace("verified: 2026-10-07", "verified: 2026-12-01")
    meta, body = kb.parse(high_use)
    for task in ("t1", "t2"):
        meta, _ = rsi.feedback(meta, body, task=task, outcome="helpful", reason="reused",
                               evidence=f"log:{task}", expected_revision=rsi.revision(meta, body), today=TODAY)
    import yaml
    high_use_text = f"---\n{yaml.safe_dump(meta, allow_unicode=True, sort_keys=False)}---\n{body}"
    write(tmp_path / kb.WIKI / "lessons/high-use.md", high_use_text)

    # 2. Legacy tool without not_when or updated timestamp
    write(tmp_path / kb.WIKI / "tools/trivy.md", TOOL)

    # 3. Conflict lesson (should be highest urgency)
    write(tmp_path / kb.WIKI / "lessons/conflict-card.md",
          LESSON.replace("status: active", "status: conflict").replace("verified: 2026-10-07", "verified: 2026-12-01"))

    # 4. Source card backed by local raw clip
    write(tmp_path / kb.RAW_CLIPS / "spec.md", "# Raw spec\n")
    write(tmp_path / kb.WIKI / "sources/spec-card.md", """---
kind: source
title: 规格文档摘要
summary: 低温环境需更换密封件
tags: [ops/发布部署]
when: [查低温工况规格]
not_when: [常温默认部署]
source: https://example.com/spec
created: 2026-10-01
updated: 2026-10-01
---

## 核心要点

原文要点。

## 原文

[[30.Wiki/raw/clips/spec]]
""")

    assert kb.build(tmp_path, TODAY, write=True).errors == []
    # Modify a generated route to verify audit also reports drift
    tools_route = tmp_path / kb.ROUTES / "tools.md"
    tools_route.write_text(tools_route.read_text(encoding="utf-8") + "\nextra\n", encoding="utf-8")

    result = cli(tmp_path, "audit", "--limit", "4", "--json")
    assert result.returncode == 0, result.stderr
    report = json.loads(result.stdout)
    assert report["route_drift"] == ["30.Wiki/routes/tools.md"]
    assert report["counts"]["conflict"] == 1
    assert report["counts"]["missing_not_when"] == 1
    assert report["counts"]["long_summary"] == 1
    assert report["counts"]["missing_timestamp"] == 1
    assert report["counts"]["with_feedback"] == 1

    # Conflict comes first, then reused risk card, then un-reused missing_not_when card
    review_paths = [item["path"] for item in report["priority_review"]]
    assert review_paths[0] == "30.Wiki/lessons/conflict-card.md"
    assert review_paths[1] == "30.Wiki/lessons/high-use.md"
    assert "30.Wiki/tools/trivy.md" in review_paths

    # Source check sample includes both the raw-backed source card and the high-reuse lesson
    sample_paths = [item["path"] for item in report["source_check_sample"]]
    assert "30.Wiki/sources/spec-card.md" in sample_paths
    assert "30.Wiki/lessons/high-use.md" in sample_paths
    spec_item = next(item for item in report["source_check_sample"] if item["path"] == "30.Wiki/sources/spec-card.md")
    assert spec_item["raw_links"] == ["30.Wiki/raw/clips/spec"]


def test_audit_rejects_invalid_limit_and_broken_cards(tmp_path):
    write(tmp_path / kb.TAXONOMY, TAXONOMY)
    assert cli(tmp_path, "audit", "--limit", "0").returncode == 2
    write(tmp_path / kb.WIKI / "notes/broken.md", "---\nkind: note\ntags: [\n---\n")
    broken = cli(tmp_path, "audit", "--json")
    assert broken.returncode == 1 and broken.stdout == "" and "broken.md" in broken.stderr
