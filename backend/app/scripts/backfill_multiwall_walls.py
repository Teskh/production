"""Fill `PanelDefinition.multiwall_walls` from the researched WUP wall lists.

The data file `multiwall_walls_backfill.json` (next to this script) lists one entry per
catalogue multiwall, keyed by house type, subtype, module and panel code, with the
walls in WUP (ELN) order and the WUP file they came from. Entries are matched by that
key, not by id, so the same file can be applied to any copy of the catalogue.

The script only reports by default. `--apply` writes. Panels that already have walls
are left alone unless `--overwrite` is given.

Usage:
    python -m app.scripts.backfill_multiwall_walls
    python -m app.scripts.backfill_multiwall_walls --apply
"""

from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.session import SessionLocal
from app.models.house import HouseSubType, HouseType, PanelDefinition
from app.schemas.panels import normalize_multiwall_walls

DATA_FILE = Path(__file__).with_name("multiwall_walls_backfill.json")


@dataclass
class Outcome:
    entry: dict
    status: str  # set, unchanged, kept, missing, ambiguous
    panel_id: int | None = None
    previous: list[str] | None = None


def _key(house_type: str, sub_type: str | None, module: int, panel_code: str) -> tuple:
    clean = lambda value: " ".join((value or "").split()).casefold()  # noqa: E731
    return clean(house_type), clean(sub_type), int(module), clean(panel_code)


def load_entries(path: Path = DATA_FILE) -> list[dict]:
    entries = json.loads(path.read_text(encoding="utf-8"))
    for entry in entries:
        entry["walls"] = normalize_multiwall_walls(entry["walls"])
        if not entry["walls"]:
            raise ValueError(f"Entry without walls: {entry}")
    return entries


def plan(db: Session, entries: list[dict], overwrite: bool = False) -> list[Outcome]:
    rows = db.execute(
        select(PanelDefinition, HouseType.name, HouseSubType.name)
        .join(HouseType, HouseType.id == PanelDefinition.house_type_id)
        .outerjoin(HouseSubType, HouseSubType.id == PanelDefinition.sub_type_id)
        .where(PanelDefinition.archived_at.is_(None))
    ).all()
    panels: dict[tuple, list[PanelDefinition]] = {}
    for panel, house_type, sub_type in rows:
        key = _key(house_type, sub_type, panel.module_sequence_number, panel.panel_code)
        panels.setdefault(key, []).append(panel)

    outcomes = []
    for entry in entries:
        matches = panels.get(_key(entry["house_type"], entry.get("sub_type"), entry["module"], entry["panel_code"]), [])
        if len(matches) > 1:
            # Some modules hold both "Multiwall 1" and "MULTIWALL 1"; the exact spelling decides.
            matches = [panel for panel in matches if panel.panel_code.strip() == entry["panel_code"].strip()] or matches
        if not matches:
            outcomes.append(Outcome(entry, "missing"))
            continue
        if len(matches) > 1:
            outcomes.append(Outcome(entry, "ambiguous"))
            continue
        panel = matches[0]
        current = panel.multiwall_walls or None
        if current == entry["walls"]:
            status = "unchanged"
        elif current and not overwrite:
            status = "kept"
        else:
            status = "set"
        outcomes.append(Outcome(entry, status, panel.id, current))
    return outcomes


def apply(db: Session, outcomes: list[Outcome]) -> int:
    changed = 0
    for outcome in outcomes:
        if outcome.status == "set":
            db.get(PanelDefinition, outcome.panel_id).multiwall_walls = outcome.entry["walls"]
            changed += 1
    db.commit()
    return changed


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apply", action="store_true", help="write the changes")
    parser.add_argument("--overwrite", action="store_true", help="replace walls already recorded")
    parser.add_argument("--data", type=Path, default=DATA_FILE)
    args = parser.parse_args()

    entries = load_entries(args.data)
    with SessionLocal() as db:
        outcomes = plan(db, entries, overwrite=args.overwrite)
        for outcome in outcomes:
            entry = outcome.entry
            label = f"{entry['house_type']} {entry.get('sub_type') or ''} MD{entry['module']} {entry['panel_code']}".replace("  ", " ")
            detail = " + ".join(entry["walls"])
            if outcome.status == "kept":
                detail += f"  (has {' + '.join(outcome.previous)}; use --overwrite)"
            print(f"{outcome.status:9} #{outcome.panel_id or '-':<5} {label}: {detail}")
        counts = {status: sum(o.status == status for o in outcomes) for status in ("set", "unchanged", "kept", "missing", "ambiguous")}
        print(", ".join(f"{status} {count}" for status, count in counts.items()))
        if args.apply:
            print(f"Applied {apply(db, outcomes)} change(s).")
        else:
            print("Dry run; pass --apply to write.")


if __name__ == "__main__":
    main()
