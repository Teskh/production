from __future__ import annotations

import socket
import sys
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path


BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import NullPool

from app.db.base import Base
from app.models.station_light import StationLightIncident
from app.services.station_light import incidents
from app.services.station_light.controller import ControllerTiming, StationLightController
from app.services.station_light.fake_device import FakeStationLight
from app.services.station_light.protocol import (
    EventKind,
    LightColor,
    LineBuffer,
    authorize_green_command,
    encode_command,
    is_valid_command,
    parse_line,
)
from app.services.station_light.service import StationLightService
from app.services.station_light.transports import FakeTransport, TcpTransport, TransportError


FAST = ControllerTiming(
    heartbeat_interval=0.2,
    ready_timeout=0.6,
    confirm_timeout=1.0,
    reconnect_interval=0.1,
    read_timeout=0.05,
    supervisor_tick=0.02,
)
# Flow tests do not exercise heartbeat timing; a wider window avoids flakes under load.
RELAXED = ControllerTiming(
    heartbeat_interval=0.2,
    ready_timeout=3.0,
    confirm_timeout=2.0,
    reconnect_interval=0.1,
    read_timeout=0.05,
    supervisor_tick=0.02,
)


def wait_until(predicate, timeout: float = 2.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


class ProtocolTests(unittest.TestCase):
    def test_parses_status_block_lines(self) -> None:
        self.assertEqual(parse_line("ESTADO:ROJO\r").color, LightColor.RED)
        self.assertEqual(parse_line("estado:verde").color, LightColor.GREEN)
        self.assertEqual(parse_line("CICLO:4294967295").cycle, 4294967295)
        self.assertIs(parse_line("SIRENA:ON").siren_on, True)
        self.assertIs(parse_line("SIRENA:OFF").siren_on, False)
        self.assertEqual(parse_line("SOLICITUD:VERDE").kind, EventKind.GREEN_REQUESTED)
        self.assertEqual(parse_line("BLOQUEADO:CICLO").kind, EventKind.BLOCKED_CYCLE)
        self.assertEqual(parse_line("BLOQUEADO:AMARILLO").kind, EventKind.BLOCKED_YELLOW)
        self.assertEqual(parse_line("LISTO").kind, EventKind.READY)
        self.assertEqual(
            parse_line("FIRMWARE:3_COLORES_SIRENA_IO5_HIGH_V6_SILENCIO_ACTUAL").text,
            "3_COLORES_SIRENA_IO5_HIGH_V6_SILENCIO_ACTUAL",
        )
        self.assertIsNone(parse_line("   "))

    def test_parses_commanded_output_levels(self) -> None:
        event = parse_line("SALIDAS: ROJO(IO23)=1 AMARILLO(IO19)=0 VERDE(IO18)=0 SIRENA(IO5)=1")
        self.assertEqual(event.kind, EventKind.OUTPUTS)
        self.assertEqual(event.outputs.as_dict(), {"red": 1, "yellow": 0, "green": 0, "siren": 1})

    def test_unknown_or_malformed_lines_are_not_states(self) -> None:
        for line in ("ESTADO:AZUL", "CICLO:-1", "CICLO:12345678901", "hello", "SALIDAS: garbage"):
            self.assertEqual(parse_line(line).kind, EventKind.UNKNOWN, line)

    def test_only_protocol_commands_can_be_encoded(self) -> None:
        self.assertEqual(encode_command("ESTADO?"), b"ESTADO?\n")
        self.assertEqual(authorize_green_command(42), "AUTORIZAR:VERDE:42")
        self.assertTrue(is_valid_command("AUTORIZAR:VERDE:0"))
        for bad in ("SET:AZUL", "AUTORIZAR:VERDE:", "AUTORIZAR:VERDE:12a", "CONFIG_WIFI:aa:bb:cc", "ESTADO?\nSET:ROJO"):
            self.assertFalse(is_valid_command(bad), bad)
            with self.assertRaises(ValueError):
                encode_command(bad)
        with self.assertRaises(ValueError):
            authorize_green_command(-1)

    def test_line_buffer_splits_chunks_and_drops_runaway_lines(self) -> None:
        buffer = LineBuffer(max_bytes=32)
        self.assertEqual(buffer.feed(b"CICLO:7\r\nESTA"), ["CICLO:7"])
        self.assertEqual(buffer.feed(b"DO:ROJO\n\n"), ["ESTADO:ROJO"])
        self.assertEqual(buffer.feed(b"x" * 64), [])
        self.assertEqual(buffer.feed(b"LISTO\n"), ["LISTO"])


class FakeFirmwareTests(unittest.TestCase):
    def setUp(self) -> None:
        self.device = FakeStationLight(initial_cycle=10)

    def test_boots_green_with_siren_off(self) -> None:
        self.assertEqual(self.device.boot_lines[0], "LISTO")
        self.assertIn("ESTADO:VERDE", self.device.boot_lines)
        self.assertIn("SIRENA:OFF", self.device.boot_lines)

    def test_red_sounds_siren_and_increments_cycle(self) -> None:
        lines = self.device.handle_command("SET:ROJO")
        self.assertEqual(lines[:3], ["CICLO:11", "ESTADO:ROJO", "SIRENA:ON"])
        self.assertIn("SALIDAS: ROJO(IO23)=1 AMARILLO(IO19)=0 VERDE(IO18)=0 SIRENA(IO5)=1", lines)

    def test_yellow_is_blocked_while_red_but_silences(self) -> None:
        self.device.handle_command("SET:ROJO")
        lines = self.device.handle_command("SET:AMARILLO")
        self.assertEqual(lines[-1], "BLOQUEADO:AMARILLO")
        self.assertIn("ESTADO:ROJO", lines)
        self.assertIn("SIRENA:OFF", lines)
        self.assertEqual(self.device.cycle, 11)

    def test_set_green_only_requests(self) -> None:
        self.device.handle_command("SET:ROJO")
        lines = self.device.handle_command("SET:VERDE")
        self.assertEqual(lines[-1], "SOLICITUD:VERDE")
        self.assertIs(self.device.color, LightColor.RED)

    def test_green_needs_current_cycle(self) -> None:
        self.device.handle_command("SET:ROJO")
        self.assertEqual(self.device.handle_command("AUTORIZAR:VERDE:10")[-1], "BLOQUEADO:CICLO")
        self.assertIs(self.device.color, LightColor.RED)
        lines = self.device.handle_command("AUTORIZAR:VERDE:11")
        self.assertIn("ESTADO:VERDE", lines)
        self.assertEqual(self.device.cycle, 12)

    def test_repeating_red_rearms_siren_without_new_cycle(self) -> None:
        self.device.handle_command("SET:ROJO")
        self.device.handle_command("SILENCIAR:SIRENA")
        self.assertFalse(self.device.siren_on)
        self.device.handle_command("SET:ROJO")
        self.assertTrue(self.device.siren_on)
        self.assertEqual(self.device.cycle, 11)

    def test_unknown_and_overflowing_commands_get_no_reply(self) -> None:
        self.assertEqual(self.device.handle_command("FOO"), [])
        self.assertEqual(self.device.handle_command("ESTADO?" + "x" * 60), [])

    def test_physical_green_while_red_requests_green(self) -> None:
        self.device.press_button(LightColor.RED)
        lines = self.device.press_button(LightColor.GREEN)
        self.assertEqual(lines[-1], "SOLICITUD:VERDE")
        self.assertIs(self.device.color, LightColor.RED)


class ControllerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.transport = FakeTransport(FakeStationLight(initial_cycle=100), reply_delay=0.01)
        self.controller = StationLightController(self.transport, timing=FAST)
        self.confirmed: list[LightColor] = []
        self.green_requests = 0
        self.controller.add_confirmed_state_listener(lambda color, _sim: self.confirmed.append(color))

        def on_request() -> None:
            self.green_requests += 1

        self.controller.add_green_request_listener(on_request)
        self.controller.start()
        self.assertTrue(wait_until(lambda: self.controller.ready), "fake device never became ready")

    def tearDown(self) -> None:
        self.controller.stop()

    def test_connect_reads_initial_state(self) -> None:
        # SALIDAS is the last line of the status block, after ESTADO made us ready.
        self.assertTrue(wait_until(lambda: self.controller.outputs is not None))
        snapshot = self.controller.snapshot()
        self.assertTrue(snapshot["connected"])
        self.assertEqual(snapshot["color"], "VERDE")
        self.assertEqual(snapshot["cycle"], 100)
        self.assertFalse(snapshot["siren_on"])
        self.assertEqual(snapshot["outputs"], {"red": 0, "yellow": 0, "green": 1, "siren": 0})
        self.assertTrue(snapshot["simulated"])

    def test_red_green_yellow_green_sequence_is_confirmed(self) -> None:
        red = self.controller.set_red()
        self.assertTrue(red.ok, red.message)
        self.assertEqual(red.color, LightColor.RED)
        self.assertTrue(self.controller.siren_on)

        green = self.controller.authorize_green()
        self.assertTrue(green.ok, green.message)
        self.assertEqual(green.command, "AUTORIZAR:VERDE:101")
        self.assertIn("ESTADO?", self.transport.written)

        yellow = self.controller.set_yellow()
        self.assertTrue(yellow.ok, yellow.message)
        self.assertFalse(self.controller.siren_on)

        green = self.controller.authorize_green()
        self.assertTrue(green.ok, green.message)
        self.assertEqual(green.command, "AUTORIZAR:VERDE:103")
        self.assertIs(self.transport.device.color, LightColor.GREEN)
        self.assertTrue(wait_until(lambda: len(self.confirmed) >= 5))
        self.assertEqual(
            self.confirmed,
            [LightColor.GREEN, LightColor.RED, LightColor.GREEN, LightColor.YELLOW, LightColor.GREEN],
        )

    def test_authorize_reads_a_fresh_cycle(self) -> None:
        self.controller.set_red()
        # The board changes behind our back (physical buttons): cached cycle is stale.
        self.transport.device.handle_command("SET:AMARILLO")  # blocked, no cycle change
        self.transport.device.handle_command("AUTORIZAR:VERDE:101")
        self.transport.device.handle_command("SET:ROJO")
        self.assertEqual(self.transport.device.cycle, 103)
        result = self.controller.authorize_green()
        self.assertTrue(result.ok, result.message)
        self.assertEqual(result.command, "AUTORIZAR:VERDE:103")

    def test_yellow_while_red_reports_blocked(self) -> None:
        self.controller.set_red()
        result = self.controller.set_yellow()
        self.assertFalse(result.ok)
        self.assertEqual(result.outcome, "blocked")
        self.assertIs(self.transport.device.color, LightColor.RED)

    def test_set_green_is_only_a_request_and_does_not_notify(self) -> None:
        self.controller.set_red()
        result = self.controller.request_green()
        self.assertTrue(result.ok)
        self.assertEqual(result.outcome, "requested")
        self.assertIs(self.controller.color, LightColor.RED)
        time.sleep(0.1)
        self.assertEqual(self.green_requests, 0)

    def test_physical_green_button_notifies_listener(self) -> None:
        self.controller.set_red()
        self.transport.press_button(LightColor.GREEN)
        self.assertTrue(wait_until(lambda: self.green_requests == 1))

    def test_silence_siren_keeps_color(self) -> None:
        self.controller.set_red()
        result = self.controller.silence_siren()
        self.assertTrue(result.ok, result.message)
        self.assertFalse(self.controller.siren_on)
        self.assertIs(self.controller.color, LightColor.RED)

    def test_unanswered_command_times_out_and_heartbeat_marks_not_ready(self) -> None:
        self.transport.mute = True
        result = self.controller.set_red()
        self.assertFalse(result.ok)
        self.assertEqual(result.outcome, "timeout")
        self.assertTrue(wait_until(lambda: not self.controller.ready, timeout=2))
        self.assertTrue(self.controller.connected)  # serial: still open, just silent
        refused = self.controller.set_red()
        self.assertEqual(refused.outcome, "not_ready")
        self.transport.mute = False
        self.assertTrue(wait_until(lambda: self.controller.ready, timeout=2))

    def test_heartbeat_polls_status(self) -> None:
        before = self.transport.written.count("ESTADO?")
        time.sleep(0.5)
        self.assertGreaterEqual(self.transport.written.count("ESTADO?") - before, 2)

    def test_board_reboot_resets_cycle_and_reports_green(self) -> None:
        self.controller.set_red()
        self.transport.device._initial_cycle = 5
        self.transport.reboot_device()
        self.assertTrue(wait_until(lambda: self.controller.cycle == 5 and self.controller.color is LightColor.GREEN))
        self.assertIn("reinici", self.controller.snapshot()["notice"]["message"])

    def test_unplug_disconnects_then_reconnects(self) -> None:
        self.transport.simulate_unplug()
        self.assertTrue(wait_until(lambda: not self.controller.connected, timeout=2))
        failed = self.controller.set_red()
        self.assertEqual(failed.outcome, "not_connected")
        self.assertTrue(wait_until(lambda: self.controller.ready, timeout=2))

    def test_manual_disconnect_stays_down(self) -> None:
        self.controller.disconnect()
        time.sleep(0.3)
        self.assertFalse(self.controller.connected)
        self.controller.connect_now()
        self.assertTrue(wait_until(lambda: self.controller.ready))


class TcpTransportTests(unittest.TestCase):
    TOKEN = "ab" * 32

    def _serve(self, reply_auth: bytes) -> tuple[socket.socket, threading.Thread, list[bytes]]:
        server = socket.socket()
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        received: list[bytes] = []
        device = FakeStationLight(initial_cycle=7)

        def run() -> None:
            conn, _ = server.accept()
            with conn:
                buffer = LineBuffer()
                conn.settimeout(2)
                try:
                    while True:
                        chunk = conn.recv(256)
                        if not chunk:
                            return
                        for line in buffer.feed(chunk):
                            received.append(line.encode())
                            if line.startswith("AUTH:"):
                                conn.sendall(reply_auth)
                                if reply_auth.strip() != b"AUTH:OK":
                                    return
                            else:
                                conn.sendall("".join(f"{x}\n" for x in device.handle_command(line)).encode())
                except OSError:
                    return

        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return server, thread, received

    def test_handshake_then_protocol(self) -> None:
        server, thread, received = self._serve(b"AUTH:OK\n")
        transport = TcpTransport("127.0.0.1", self.TOKEN, server.getsockname()[1])
        controller = StationLightController(transport, timing=FAST)
        try:
            controller.start()
            self.assertTrue(wait_until(lambda: controller.ready))
            self.assertEqual(received[0], f"AUTH:{self.TOKEN}".encode())
            self.assertEqual(controller.cycle, 7)
            self.assertTrue(controller.set_red().ok)
        finally:
            controller.stop()
            server.close()

    def test_rejected_token_raises(self) -> None:
        server, thread, _ = self._serve(b"NO\n")
        transport = TcpTransport("127.0.0.1", self.TOKEN, server.getsockname()[1])
        try:
            with self.assertRaises(TransportError):
                transport.open()
        finally:
            transport.close()
            server.close()

    def test_invalid_token_is_refused_before_connecting(self) -> None:
        with self.assertRaises(TransportError):
            TcpTransport("127.0.0.1", "short", 1).open()


class IncidentTests(unittest.TestCase):
    def setUp(self) -> None:
        self.engine = create_engine("sqlite+pysqlite:///:memory:")
        Base.metadata.create_all(self.engine, tables=[StationLightIncident.__table__])
        self.Session = sessionmaker(bind=self.engine)
        self.db = self.Session()
        self.t0 = datetime(2026, 11, 6, 8, 0, 0)

    def tearDown(self) -> None:
        self.db.close()
        self.engine.dispose()

    def record(self, color: LightColor, minutes: float = 0):
        return incidents.record_confirmed_state(
            self.db, color, station_id=None, station_label="Estación 01", simulated=True,
            now=self.t0 + timedelta(minutes=minutes),
        )

    def test_red_opens_stop_and_repeats_do_not_duplicate(self) -> None:
        first = self.record(LightColor.RED)
        again = self.record(LightColor.RED, 1)
        self.assertEqual(first.id, again.id)
        self.assertEqual(first.event_type, "stop")
        self.assertEqual(first.criticality, "high")
        self.assertEqual(len(incidents.list_incidents(self.db)), 1)

    def test_green_is_blocked_until_reason_saved(self) -> None:
        incident = self.record(LightColor.RED)
        self.assertIsNotNone(incidents.green_blocker(self.db, LightColor.RED))
        with self.assertRaises(incidents.IncidentValidationError):
            incidents.save_reason(self.db, incident.id, reason="Otro", criticality="high", observations="", admin_id=None)
        with self.assertRaises(incidents.IncidentValidationError):
            incidents.save_reason(self.db, incident.id, reason="Inventado", criticality=None, observations=None, admin_id=None)
        self.assertIsNotNone(incidents.green_blocker(self.db, LightColor.RED))
        incidents.save_reason(
            self.db, incident.id, reason="Falla eléctrica", criticality="critical", observations=None, admin_id=None
        )
        self.assertIsNone(incidents.green_blocker(self.db, LightColor.RED))

    def test_green_closes_with_duration(self) -> None:
        incident = self.record(LightColor.RED)
        self.record(LightColor.GREEN, 12.5)
        self.assertEqual(incident.status, "resolved")
        self.assertAlmostEqual(incident.duration_seconds, 750)
        self.assertIsNone(incidents.active_incident(self.db))
        self.assertEqual(incidents.summary(self.db)["stop_minutes"], 12.5)

    def test_yellow_then_red_keeps_each_stretch(self) -> None:
        warning = self.record(LightColor.YELLOW)
        stop = self.record(LightColor.RED, 3)
        self.assertEqual(warning.status, "resolved")
        self.assertEqual(stop.status, "active")
        self.assertEqual(warning.event_type, "warning")
        summary = incidents.summary(self.db)
        self.assertEqual((summary["warnings"], summary["stops"], summary["pending_reason"]), (1, 1, 2))

    def test_red_without_incident_yet_blocks_green(self) -> None:
        self.assertIsNotNone(incidents.green_blocker(self.db, LightColor.RED))
        self.assertIsNone(incidents.green_blocker(self.db, LightColor.GREEN))


class ServiceFlowTests(unittest.TestCase):
    """Controller + incident log together against the fake device."""

    def setUp(self) -> None:
        # A file DB with one connection per session: the incident listener runs on the
        # controller's callback thread, and pysqlite cannot share one connection safely.
        self.tmp = tempfile.TemporaryDirectory()
        self.engine = create_engine(
            f"sqlite+pysqlite:///{Path(self.tmp.name) / 'light.db'}",
            connect_args={"check_same_thread": False},
            poolclass=NullPool,
        )
        Base.metadata.create_all(self.engine, tables=[StationLightIncident.__table__])
        self.Session = sessionmaker(bind=self.engine)

        @contextmanager
        def factory():
            session = self.Session()
            try:
                yield session
            finally:
                session.close()

        self.transport = FakeTransport(FakeStationLight(initial_cycle=1), reply_delay=0.01)
        self.controller = StationLightController(self.transport, timing=RELAXED)
        self.service = StationLightService(self.controller, factory, station_label="Estación 01")
        self.service.start()
        self.assertTrue(wait_until(lambda: self.controller.ready))
        self.db = self.Session()

    def tearDown(self) -> None:
        self.controller.flush_listeners()
        self.service.stop()
        self.db.close()
        self.engine.dispose()
        self.tmp.cleanup()

    def test_dashboard_green_requires_reason_then_closes_incident(self) -> None:
        self.assertTrue(self.controller.set_red().ok)
        self.controller.flush_listeners()
        blocked = self.service.authorize_green(self.db)
        self.assertEqual(blocked.outcome, "reason_required")
        self.assertIs(self.transport.device.color, LightColor.RED)

        incident = incidents.active_incident(self.db)
        incidents.save_reason(self.db, incident.id, reason="Falta de material", criticality=None, observations=None, admin_id=None)
        self.db.commit()
        result = self.service.authorize_green(self.db)
        self.assertTrue(result.ok, result.message)
        self.controller.flush_listeners()
        self.db.expire_all()
        self.assertIsNone(incidents.active_incident(self.db))

    def test_dashboard_yellow_refused_locally_while_red(self) -> None:
        self.controller.set_red()
        written = len(self.transport.written)
        result = self.service.set_yellow()
        self.assertEqual(result.outcome, "blocked")
        self.assertNotIn("SET:AMARILLO", self.transport.written[written:])

    def test_diagnostic_green_labels_incident_instead_of_skipping(self) -> None:
        self.controller.set_red()
        result = self.service.authorize_green_for_diagnostics(self.db, None, "Tester")
        self.assertTrue(result.ok, result.message)
        self.controller.flush_listeners()
        self.db.expire_all()
        [row] = incidents.list_incidents(self.db)
        self.assertEqual(row.reason, incidents.DIAGNOSTIC_REASON)
        self.assertEqual(row.status, "resolved")
        self.assertTrue(row.simulated)

    def test_physical_green_authorizes_only_with_saved_reason(self) -> None:
        self.controller.set_red()
        self.controller.flush_listeners()
        self.transport.press_button(LightColor.GREEN)
        self.assertTrue(wait_until(lambda: (self.controller.notice or {}).get("level") == "error"))
        self.assertIs(self.transport.device.color, LightColor.RED)

        incident = incidents.active_incident(self.db)
        incidents.save_reason(self.db, incident.id, reason="Mantenimiento", criticality=None, observations=None, admin_id=None)
        self.db.commit()
        self.transport.press_button(LightColor.GREEN)
        self.assertTrue(wait_until(lambda: self.transport.device.color is LightColor.GREEN))



class RouteTests(unittest.TestCase):
    """The HTTP endpoints against the simulator, with auth and DB overridden."""

    def setUp(self) -> None:
        from types import SimpleNamespace

        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        from app.api.deps import get_db, require_sysadmin
        from app.api.routes import station_light as routes
        from app.services.station_light import service as service_module

        self.service_module = service_module
        self.tmp = tempfile.TemporaryDirectory()
        self.engine = create_engine(
            f"sqlite+pysqlite:///{Path(self.tmp.name) / 'routes.db'}",
            connect_args={"check_same_thread": False},
            poolclass=NullPool,
        )
        Base.metadata.create_all(self.engine, tables=[StationLightIncident.__table__])
        Session = sessionmaker(bind=self.engine)

        @contextmanager
        def factory():
            session = Session()
            try:
                yield session
            finally:
                session.close()

        def override_db():
            with factory() as session:
                yield session

        self.transport = FakeTransport(FakeStationLight(initial_cycle=50), reply_delay=0.01)
        self.controller = StationLightController(self.transport, timing=RELAXED)
        self.service = StationLightService(self.controller, factory, station_label="Estación 01")
        service_module.set_service_for_tests(self.service)
        self.service.start()
        self.assertTrue(wait_until(lambda: self.controller.ready))

        app = FastAPI()
        app.include_router(routes.router, prefix="/api/station-light")
        app.dependency_overrides[get_db] = override_db
        app.dependency_overrides[require_sysadmin] = lambda: SimpleNamespace(id=None, first_name="Test", last_name="Admin")
        self.client = TestClient(app)

    def tearDown(self) -> None:
        self.controller.flush_listeners()
        self.service.stop()
        self.service_module.set_service_for_tests(None)
        self.engine.dispose()
        self.tmp.cleanup()

    def post(self, path: str) -> dict:
        response = self.client.post(f"/api/station-light{path}")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_status_reports_simulator(self) -> None:
        body = self.client.get("/api/station-light/status").json()
        self.assertTrue(body["enabled"])
        self.assertTrue(body["simulated"])
        self.assertEqual(body["color"], "VERDE")
        self.assertEqual(body["station_label"], "Estación 01")

    def test_diagnostic_sequence_runs_all_four_steps(self) -> None:
        body = self.post("/diagnostics/sequence?dwell_seconds=0")
        self.assertTrue(body["ok"], body)
        self.assertEqual([step["result"]["color"] for step in body["steps"]], ["ROJO", "VERDE", "AMARILLO", "VERDE"])
        self.assertTrue(body["steps"][1]["result"]["command"].startswith("AUTORIZAR:VERDE:"))
        listing = self.client.get("/api/station-light/incidents").json()
        self.assertEqual(len(listing["incidents"]), 2)
        self.assertTrue(all(item["status"] == "resolved" for item in listing["incidents"]))
        self.assertTrue(all(item["reason"] == incidents.DIAGNOSTIC_REASON for item in listing["incidents"]))

    def test_dashboard_flow_with_mandatory_reason(self) -> None:
        self.assertTrue(self.post("/commands/red")["ok"])
        self.assertTrue(self.post("/commands/silence-siren")["ok"])
        self.assertEqual(self.post("/commands/yellow")["outcome"], "blocked")
        blocked = self.post("/commands/green")
        self.assertEqual(blocked["outcome"], "reason_required")
        self.assertIsNotNone(blocked["status"]["green_blocked_reason"])

        incident_id = blocked["status"]["active_incident_id"]
        bad = self.client.put(f"/api/station-light/incidents/{incident_id}/reason", json={"reason": "Otro"})
        self.assertEqual(bad.status_code, 422)
        good = self.client.put(
            f"/api/station-light/incidents/{incident_id}/reason",
            json={"reason": "Falla mecánica", "criticality": "critical", "observations": "Cinta detenida"},
        )
        self.assertEqual(good.status_code, 200, good.text)
        self.assertFalse(good.json()["needs_reason"])

        green = self.post("/commands/green")
        self.assertTrue(green["ok"], green)
        self.assertEqual(green["status"]["color"], "VERDE")

    def test_simulator_button_and_log(self) -> None:
        body = self.post("/diagnostics/simulator/button/ROJO")
        self.assertEqual(body["color"], "ROJO")
        log = self.client.get("/api/station-light/diagnostics/log").json()
        self.assertTrue(any(entry["direction"] == "tx" and entry["line"] == "ESTADO?" for entry in log))
        self.assertTrue(any(entry["direction"] == "rx" and entry["line"] == "ESTADO:ROJO" for entry in log))

    def test_request_green_does_not_change_light(self) -> None:
        self.post("/diagnostics/red")
        body = self.post("/diagnostics/request-green")
        self.assertEqual(body["outcome"], "requested")
        self.assertEqual(body["status"]["color"], "ROJO")


if __name__ == "__main__":
    unittest.main()
