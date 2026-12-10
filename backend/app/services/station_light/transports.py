"""Byte transports to the station-light board: USB serial, Wi-Fi TCP, and a simulator.

All transports share one small interface so the controller does not care how the board
is reached. ``read`` returns ``b""`` on a quiet timeout and raises ``TransportError``
when the link is gone.
"""

from __future__ import annotations

import queue
import socket
import threading
import time
from typing import Protocol

from app.services.station_light.fake_device import FakeStationLight
from app.services.station_light.protocol import (
    BAUDRATE,
    TCP_PORT,
    LightColor,
    encode_command,
    is_valid_auth_token,
)


class TransportError(RuntimeError):
    pass


class Transport(Protocol):
    kind: str
    simulated: bool
    # Wi-Fi firmware drops a silent client after 10 s; reconnect when replies stop.
    reconnect_on_silence: bool

    @property
    def description(self) -> str: ...

    def open(self) -> None: ...

    def close(self) -> None: ...

    def write_line(self, command: str) -> None: ...

    def read(self, timeout: float) -> bytes: ...


# ---- USB serial ---------------------------------------------------------------------

_USB_SERIAL_KEYWORDS = (
    "ch340",
    "ch341",
    "cp210",
    "usb serial",
    "usb-serial",
    "usb2.0-serial",
    "esp32",
)


def list_serial_ports() -> list[dict[str, str | bool]]:
    try:
        from serial.tools import list_ports
    except ImportError:  # pragma: no cover - pyserial is a declared dependency
        return []
    ports = []
    for port in list_ports.comports():
        label = f"{port.description} {port.manufacturer or ''}".strip()
        ports.append(
            {
                "device": port.device,
                "description": label,
                "likely_esp32": any(word in label.lower() for word in _USB_SERIAL_KEYWORDS),
            }
        )
    return ports


def detect_serial_port() -> str | None:
    """Return the single USB-serial adapter that looks like the board, if unambiguous."""

    candidates = [port["device"] for port in list_serial_ports() if port["likely_esp32"]]
    return str(candidates[0]) if len(candidates) == 1 else None


class SerialTransport:
    kind = "serial"
    simulated = False
    reconnect_on_silence = False

    def __init__(self, port: str | None, baudrate: int = BAUDRATE) -> None:
        self.configured_port = (port or "").strip() or None
        self.baudrate = baudrate
        self._port_in_use: str | None = None
        self._serial = None
        self._write_lock = threading.Lock()

    @property
    def description(self) -> str:
        port = self._port_in_use or self.configured_port or "auto"
        return f"USB {port} @ {self.baudrate}"

    def open(self) -> None:
        try:
            import serial
        except ImportError as exc:  # pragma: no cover - declared dependency
            raise TransportError("pyserial no está instalado (uv sync).") from exc
        port = self.configured_port or detect_serial_port()
        if not port:
            raise TransportError(
                "No se encontró un único adaptador USB-serie. Configura STATION_LIGHT_SERIAL_PORT "
                "(por ejemplo COM5)."
            )
        try:
            # Configure DTR/RTS low *before* opening: on ESP32 dev boards those lines
            # drive EN/IO0 through the auto-reset circuit, and a pulse resets the board.
            handle = serial.Serial(port=None, baudrate=self.baudrate, timeout=0.1, write_timeout=0.5)
            handle.dtr = False
            handle.rts = False
            handle.port = port
            handle.open()
        except (serial.SerialException, OSError, ValueError) as exc:
            raise TransportError(
                f"No se pudo abrir {port}. Comprueba que exista y que ninguna otra aplicación "
                f"(Monitor Serie, dashboard del prototipo) lo esté usando. {exc}"
            ) from exc
        self._serial = handle
        self._port_in_use = port

    def close(self) -> None:
        handle, self._serial = self._serial, None
        if handle is not None:
            try:
                handle.close()
            except Exception:  # pragma: no cover - closing a dead port
                pass

    def write_line(self, command: str) -> None:
        payload = encode_command(command)
        handle = self._serial
        if handle is None:
            raise TransportError("Puerto serie cerrado")
        try:
            with self._write_lock:
                written = handle.write(payload)
        except Exception as exc:
            raise TransportError(f"Error al escribir en {self._port_in_use}: {exc}") from exc
        if written != len(payload):
            raise TransportError("Escritura incompleta en el puerto serie")

    def read(self, timeout: float) -> bytes:
        handle = self._serial
        if handle is None:
            raise TransportError("Puerto serie cerrado")
        try:
            return handle.read(256) or b""
        except Exception as exc:
            raise TransportError(f"Se perdió el puerto {self._port_in_use}: {exc}") from exc


# ---- Wi-Fi TCP ----------------------------------------------------------------------


class TcpTransport:
    """Wi-Fi firmware link: TCP 8765, ``AUTH:<64 hex>`` handshake, one client at a time."""

    kind = "tcp"
    simulated = False
    reconnect_on_silence = True

    def __init__(self, host: str, token: str, port: int = TCP_PORT, connect_timeout: float = 2.0) -> None:
        self.host = (host or "").strip()
        self.token = (token or "").strip()
        self.port = port
        self.connect_timeout = connect_timeout
        self._socket: socket.socket | None = None
        self._initial = b""
        self._write_lock = threading.Lock()

    @property
    def description(self) -> str:
        return f"Wi-Fi {self.host or '?'}:{self.port}"

    def open(self) -> None:
        if not self.host:
            raise TransportError("Configura STATION_LIGHT_TCP_HOST con la IP del ESP32.")
        if not is_valid_auth_token(self.token):
            raise TransportError("STATION_LIGHT_TCP_TOKEN debe tener 64 caracteres hexadecimales.")
        candidate: socket.socket | None = None
        try:
            candidate = socket.create_connection((self.host, self.port), timeout=self.connect_timeout)
            candidate.sendall(f"AUTH:{self.token}\n".encode("ascii"))
            pending = bytearray()
            deadline = time.monotonic() + self.connect_timeout
            while b"\n" not in pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TransportError("El ESP32 no respondió a la autenticación.")
                candidate.settimeout(remaining)
                chunk = candidate.recv(256)
                if not chunk:
                    raise TransportError("El ESP32 rechazó la clave del enlace o ya tiene otro cliente.")
                pending.extend(chunk)
                if len(pending) > 4096:
                    raise TransportError("La respuesta no corresponde al firmware Wi-Fi.")
            first, _, rest = bytes(pending).partition(b"\n")
            if first.strip() != b"AUTH:OK":
                raise TransportError("El ESP32 no autorizó la conexión. Revisa la clave del enlace.")
            candidate.settimeout(0.25)
        except TransportError:
            if candidate:
                candidate.close()
            raise
        except OSError as exc:
            if candidate:
                candidate.close()
            raise TransportError(
                f"No se pudo conectar a {self.host}:{self.port}. Revisa alimentación, IP y red. {exc}"
            ) from exc
        self._socket = candidate
        self._initial = rest

    def close(self) -> None:
        handle, self._socket = self._socket, None
        if handle is not None:
            try:
                handle.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            handle.close()

    def write_line(self, command: str) -> None:
        payload = encode_command(command)
        handle = self._socket
        if handle is None:
            raise TransportError("Enlace Wi-Fi cerrado")
        try:
            with self._write_lock:
                handle.sendall(payload)
        except OSError as exc:
            raise TransportError(f"Error al enviar por Wi-Fi: {exc}") from exc

    def read(self, timeout: float) -> bytes:
        if self._initial:
            data, self._initial = self._initial, b""
            return data
        handle = self._socket
        if handle is None:
            raise TransportError("Enlace Wi-Fi cerrado")
        try:
            chunk = handle.recv(256)
        except socket.timeout:
            return b""
        except OSError as exc:
            raise TransportError(f"Se perdió el enlace Wi-Fi: {exc}") from exc
        if not chunk:
            raise TransportError("El ESP32 cerró el enlace Wi-Fi")
        return chunk


# ---- Simulator ----------------------------------------------------------------------


class FakeTransport:
    """Talks to a :class:`FakeStationLight` in memory. Never touches hardware."""

    kind = "fake"
    simulated = True
    reconnect_on_silence = False

    def __init__(
        self,
        device: FakeStationLight | None = None,
        *,
        reply_delay: float = 0.02,
        emit_boot_on_open: bool = False,
    ) -> None:
        self.device = device or FakeStationLight()
        self.reply_delay = reply_delay
        self.emit_boot_on_open = emit_boot_on_open
        # Test hooks: a mute device accepts writes but never answers.
        self.mute = False
        self.fail_writes = False
        # FIFO of (deliver_at, payload). Replies keep the order the device produced them,
        # like a real serial line; one timer per reply could reorder them.
        self._inbox: queue.Queue[tuple[float, bytes]] = queue.Queue()
        self._held: tuple[float, bytes] | None = None
        self._order_lock = threading.Lock()
        self._open = False
        self._disconnect = threading.Event()
        self.written: list[str] = []

    @property
    def description(self) -> str:
        return "Simulador (sin hardware)"

    def open(self) -> None:
        self._open = True
        self._disconnect.clear()
        self._held = None
        while not self._inbox.empty():
            self._inbox.get_nowait()
        if self.emit_boot_on_open:
            self._deliver(self.device.boot())

    def close(self) -> None:
        self._open = False

    def _deliver(self, lines: list[str]) -> None:
        if self.mute or not lines:
            return
        payload = "".join(f"{line}\r\n" for line in lines).encode("ascii")
        self._inbox.put((time.monotonic() + self.reply_delay, payload))

    def write_line(self, command: str) -> None:
        encode_command(command)
        if not self._open:
            raise TransportError("Simulador desconectado")
        if self.fail_writes:
            raise TransportError("Fallo de escritura simulado")
        with self._order_lock:
            self.written.append(command)
            self._deliver(self.device.handle_command(command))

    def read(self, timeout: float) -> bytes:
        if not self._open:
            raise TransportError("Simulador desconectado")
        if self._disconnect.is_set():
            self._open = False
            raise TransportError("Desconexión simulada")
        deadline = time.monotonic() + timeout
        if self._held is None:
            try:
                self._held = self._inbox.get(timeout=timeout)
            except queue.Empty:
                return b""
        deliver_at, payload = self._held
        if deliver_at > deadline:
            time.sleep(max(0.0, deadline - time.monotonic()))
            return b""
        time.sleep(max(0.0, deliver_at - time.monotonic()))
        self._held = None
        return payload

    # ---- simulation controls ----------------------------------------------------

    def press_button(self, color: LightColor) -> None:
        with self._order_lock:
            self._deliver(self.device.press_button(color))

    def reboot_device(self) -> None:
        with self._order_lock:
            self._deliver(self.device.boot())

    def simulate_unplug(self) -> None:
        self._disconnect.set()
