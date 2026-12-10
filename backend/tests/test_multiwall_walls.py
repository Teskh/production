from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

from pydantic import ValidationError

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.api.routes.panel_definitions import update_panel_definition
from app.models.house import PanelDefinition
from app.schemas.panels import PanelDefinitionCreate, PanelDefinitionRead, PanelDefinitionUpdate


class FakeDb:
    def __init__(self, row: SimpleNamespace):
        self.row = row
        self.commits = 0

    def get(self, model: type, row_id: int):
        return self.row if model is PanelDefinition and row_id == self.row.id else None

    def commit(self) -> None:
        self.commits += 1

    def refresh(self, _row: object) -> None:
        pass


def create_payload(**updates):
    data = {"house_type_id": 1, "module_sequence_number": 1, "group": "Multiwalls", "panel_code": "Multiwall 1"}
    return PanelDefinitionCreate(**{**data, **updates})


class MultiwallWallsSchemaTests(unittest.TestCase):
    def test_codes_are_trimmed_upper_cased_and_keep_order(self) -> None:
        payload = create_payload(multiwall_walls=[" t-07 ", "T-06", "", "cs  01"])
        self.assertEqual(payload.multiwall_walls, ["T-07", "T-06", "CS 01"])

    def test_empty_list_means_no_walls(self) -> None:
        self.assertIsNone(create_payload(multiwall_walls=[]).multiwall_walls)
        self.assertIsNone(create_payload(multiwall_walls=["  "]).multiwall_walls)
        self.assertIsNone(create_payload().multiwall_walls)

    def test_rejects_duplicates_too_many_and_long_codes(self) -> None:
        for walls in (["T-06", "t-06"], [f"T-{n:02}" for n in range(21)], ["X" * 41]):
            with self.subTest(walls=walls), self.assertRaises(ValidationError):
                create_payload(multiwall_walls=walls)

    def test_wall_areas_are_cleaned_and_follow_the_walls(self) -> None:
        payload = create_payload(multiwall_walls=["T-07", "T-06"], multiwall_wall_areas={" t-07 ": 6.404, "T-06": None, "T-99": 3})
        self.assertEqual(payload.multiwall_wall_areas, {"T-07": 6.4})
        self.assertIsNone(create_payload(multiwall_walls=["T-07"], multiwall_wall_areas={}).multiwall_wall_areas)
        # Areas sent alone are kept; the walls are not part of that update.
        self.assertEqual(PanelDefinitionUpdate(multiwall_wall_areas={"T-07": 5}).multiwall_wall_areas, {"T-07": 5.0})
        for area in (0, -1):
            with self.subTest(area=area), self.assertRaises(ValidationError):
                create_payload(multiwall_walls=["T-07"], multiwall_wall_areas={"T-07": area})

    def test_read_model_exposes_walls(self) -> None:
        row = SimpleNamespace(
            id=5, house_type_id=1, module_sequence_number=1, sub_type_id=None, group="Multiwalls",
            panel_code="Multiwall 1", panel_area=13.13, panel_length_m=5.45, panel_sequence_number=None,
            applicable_task_ids=None, task_durations_json=None, multiwall_walls=["T-07", "T-06"],
            multiwall_wall_areas={"T-07": 6.4}, archived_at=None, archived_by_user_id=None,
        )
        self.assertEqual(PanelDefinitionRead.model_validate(row).multiwall_walls, ["T-07", "T-06"])


class MultiwallWallsRouteTests(unittest.TestCase):
    def test_update_sets_and_clears_walls(self) -> None:
        panel = SimpleNamespace(id=7, multiwall_walls=None, house_type_id=1)
        db = FakeDb(panel)
        update_panel_definition(7, PanelDefinitionUpdate(multiwall_walls=["f-04", "T-06"]), db, None)
        self.assertEqual(panel.multiwall_walls, ["F-04", "T-06"])
        update_panel_definition(7, PanelDefinitionUpdate(multiwall_walls=[]), db, None)
        self.assertIsNone(panel.multiwall_walls)

    def test_update_without_walls_leaves_them_alone(self) -> None:
        panel = SimpleNamespace(id=7, multiwall_walls=["T-06"], house_type_id=1, panel_area=1)
        update_panel_definition(7, PanelDefinitionUpdate(panel_area=2), FakeDb(panel), None)
        self.assertEqual(panel.multiwall_walls, ["T-06"])


class BackfillTests(unittest.TestCase):
    def setUp(self) -> None:
        from app.scripts import backfill_multiwall_walls as backfill

        self.backfill = backfill
        self.empty = SimpleNamespace(id=1, module_sequence_number=1, panel_code="Multiwall 1", multiwall_walls=None)
        self.filled = SimpleNamespace(id=2, module_sequence_number=1, panel_code="MW 2", multiwall_walls=["T-01"])
        self.twin_a = SimpleNamespace(id=3, module_sequence_number=2, panel_code="MW1", multiwall_walls=None)
        self.twin_b = SimpleNamespace(id=4, module_sequence_number=2, panel_code="MW1", multiwall_walls=None)
        rows = [(self.empty, "2+1", None), (self.filled, "THS", "B"), (self.twin_a, "THS", None), (self.twin_b, "THS", None)]
        self.db = SimpleNamespace(execute=lambda _stmt: SimpleNamespace(all=lambda: rows), get=lambda _m, i: {1: self.empty, 2: self.filled}[i], commit=lambda: None)

    def entry(self, house_type, module, code, walls, sub_type=None):
        return {"house_type": house_type, "sub_type": sub_type, "module": module, "panel_code": code, "walls": walls}

    def test_matches_by_name_key_and_respects_existing_walls(self) -> None:
        entries = [
            self.entry(" 2+1 ", 1, "MULTIWALL 1", ["T-07", "T-06"]),
            self.entry("THS", 1, "mw 2", ["T-01", "T-02"], sub_type="b"),
            self.entry("THS", 2, "MW1", ["F-02"]),
            self.entry("Bosque Mar", 1, "Multiwall 1", ["F-04"]),
        ]
        outcomes = self.backfill.plan(self.db, entries)
        self.assertEqual([o.status for o in outcomes], ["set", "kept", "ambiguous", "missing"])
        self.assertEqual(self.backfill.apply(self.db, outcomes), 1)
        self.assertEqual(self.empty.multiwall_walls, ["T-07", "T-06"])
        self.assertEqual(self.filled.multiwall_walls, ["T-01"])
        self.assertEqual(self.backfill.plan(self.db, entries[:1])[0].status, "unchanged")
        self.assertEqual(self.backfill.plan(self.db, entries[1:2], overwrite=True)[0].status, "set")

    def test_exact_spelling_breaks_case_insensitive_ties(self) -> None:
        self.twin_b.panel_code = "mw1"
        outcome = self.backfill.plan(self.db, [self.entry("THS", 2, "mw1", ["F-02"])])[0]
        self.assertEqual((outcome.status, outcome.panel_id), ("set", 4))


if __name__ == "__main__":
    unittest.main()
