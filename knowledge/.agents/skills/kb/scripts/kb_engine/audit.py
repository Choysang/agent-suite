"""Deterministic dual-reader audit: route drift, priority review, and source check sample."""
from __future__ import annotations
import datetime as dt
from pathlib import Path
from . import governance as rsi
from .model import STALE_DAYS, UNROUTED, Card
from .repository import WIKILINK, load, load_taxonomy, to_date
from .routing import expected_projection, projection_drift, stamp

SUMMARY_MAX_CHARS = 120
BUDGET_WARN_RATIO = 0.85
AUDIT_NOTICE = "清单仅按客观元数据与复用记录排序；原子事实是否失真、推断与原文是否混写须回原文核对。"


def _raw_links(card: Card) -> list[str]:
    found: list[str] = []
    for target in WIKILINK.findall(card.body):
        norm = target.strip().replace("\\", "/")
        lower = norm.lower()
        if lower.startswith(("30.wiki/raw/", "raw/")) or "/raw/" in lower:
            if norm not in found:
                found.append(norm)
    for item in card.items("source"):
        norm = item.strip().replace("\\", "/")
        if norm.lower().startswith(("30.wiki/raw/", "raw/")) and norm not in found:
            found.append(norm)
    return found


def _near_budget(card: Card) -> bool:
    text = rsi.current_body(card.body)
    default_lines = 60 if card.kind == "lesson" else 120
    default_chars = 6000 if card.kind == "lesson" else 12000
    max_lines = card.meta.get("max_lines", default_lines)
    max_chars = card.meta.get("max_chars", default_chars)
    lines = sum(bool(line.strip()) for line in text.splitlines())
    return (isinstance(max_lines, int) and max_lines > 0 and lines >= int(max_lines * BUDGET_WARN_RATIO)) or (
        isinstance(max_chars, int) and max_chars > 0 and len(text) >= int(max_chars * BUDGET_WARN_RATIO)
    )


def _date_key(card: Card) -> dt.date:
    return to_date(stamp(card)) or dt.date.min


def audit(vault: Path, today: dt.date, limit: int = 10) -> dict:
    """Return read-only governance priorities and source verification candidates."""
    if limit < 1:
        raise ValueError("audit --limit 必须大于 0")
    vault = vault.resolve()
    taxonomy = load_taxonomy(vault)
    cards, errors, _ = load(vault)
    if errors:
        raise ValueError("; ".join(errors))
    pages, router, _, _ = expected_projection(vault, taxonomy, cards)
    drifted = projection_drift(vault, pages, router)

    counts = {
        "total": len(cards), "routed": 0, "stale": 0, "conflict": 0,
        "missing_not_when": 0, "long_summary": 0, "unverified_over_180d": 0,
        "missing_timestamp": 0, "near_budget": 0, "with_feedback": 0,
        "route_drift": len(drifted),
    }
    review_items: list[tuple[tuple, dict]] = []
    derived_source_items: list[tuple[tuple, dict]] = []
    high_use_source_items: list[tuple[tuple, dict]] = []

    for card in cards:
        if (card.kind, card.state) in UNROUTED:
            continue
        signal = rsi.summary(card.meta, card.body)
        routed = signal["rsi_status"] != "stale"
        if routed:
            counts["routed"] += 1
        feedback_events = len(card.meta.get("feedback_log") or [])
        if feedback_events:
            counts["with_feedback"] += 1

        risks: list[str] = []
        if signal["rsi_status"] == "stale":
            risks.append("stale")
            counts["stale"] += 1
        if card.state == "conflict":
            risks.append("conflict")
            counts["conflict"] += 1
        if not any(v.strip() for v in card.items("not_when")):
            risks.append("missing_not_when")
            counts["missing_not_when"] += 1
        if len(card.text("summary").strip()) > SUMMARY_MAX_CHARS:
            risks.append("long_summary")
            counts["long_summary"] += 1
        verified = to_date(card.meta.get("verified"))
        if card.kind == "lesson" and routed and verified and (today - verified).days > STALE_DAYS:
            risks.append("unverified_over_180d")
            counts["unverified_over_180d"] += 1
        if card.kind in ("source", "note", "tool") and routed and not (card.text("updated") or card.text("verified")):
            risks.append("missing_timestamp")
            counts["missing_timestamp"] += 1
        if _near_budget(card):
            risks.append("near_budget")
            counts["near_budget"] += 1

        date_str = stamp(card)
        date_val = _date_key(card)
        if risks:
            urgent = "stale" in risks or "conflict" in risks
            key = (
                not urgent,
                feedback_events == 0,
                "missing_not_when" not in risks,
                -len(risks),
                -feedback_events,
                date_val,
                card.path,
            )
            review_items.append((key, {
                "path": f"{card.path}.md", "kind": card.kind, "title": card.text("title"),
                "signals": risks, "feedback_events": feedback_events, "date": date_str,
            }))

        if routed and card.kind in ("source", "lesson", "note"):
            raw = _raw_links(card)
            sources = [s.strip() for s in card.items("source") if s.strip()]
            if raw or sources:
                record = {
                    "path": f"{card.path}.md", "kind": card.kind, "title": card.text("title"),
                    "summary": card.text("summary"), "not_when": card.items("not_when"),
                    "evidence": card.text("evidence"), "date": date_str,
                    "feedback_events": feedback_events, "raw_links": raw, "source": sources,
                }
                if raw or card.kind == "source":
                    derived_source_items.append(((0 if raw else 1, -feedback_events, date_val, card.path), record))
                high_use_source_items.append(((-feedback_events, 0 if raw else 1, date_val, card.path), record))

    review_items.sort(key=lambda item: item[0])
    derived_source_items.sort(key=lambda item: item[0])
    high_use_source_items.sort(key=lambda item: item[0])

    # Balance source-check sample: reserve up to half for raw/source-derived cards, fill rest by reuse frequency.
    sample: list[dict] = []
    seen: set[str] = set()
    derived_quota = max(1, limit // 2) if limit > 1 else 1
    for _, item in derived_source_items[:derived_quota]:
        sample.append(item)
        seen.add(item["path"])
    for _, item in high_use_source_items:
        if len(sample) >= limit:
            break
        if item["path"] not in seen:
            sample.append(item)
            seen.add(item["path"])
    for _, item in derived_source_items:
        if len(sample) >= limit:
            break
        if item["path"] not in seen:
            sample.append(item)
            seen.add(item["path"])

    return {
        "counts": counts,
        "route_drift": drifted,
        "priority_review": [item for _, item in review_items[:limit]],
        "source_check_sample": sample,
        "notice": AUDIT_NOTICE,
    }
