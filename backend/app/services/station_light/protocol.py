"""Line protocol spoken by the ESP32 station-light firmware (ESP32_Dashboard V6).

Every message is one ASCII line terminated by ``\\n``. The board answers ``ESTADO?``
with a block of lines::

    CICLO:<n>
    ESTADO:ROJO|AMARILLO|VERDE
    SIRENA:ON|OFF
    FIRMWARE:<id>
    SALIDAS: ROJO(IO23)=x AMARILLO(IO19)=x VERDE(IO18)=x SIRENA(IO5)=x

``SALIDAS`` reports the GPIO levels the firmware commanded. It does not prove that a
relay switched or that a lamp is lit; there is no electrical feedback on the board.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import Enum


BAUDRATE = 115200
TCP_PORT = 8765
MAX_LINE_BYTES = 4096


class LightColor(str, Enum):
    RED = "ROJO"
    YELLOW = "AMARILLO"
    GREEN = "VERDE"


# Commands understood by the firmware. Anything else is refused before it is written.
CMD_STATUS = "ESTADO?"
CMD_SET_RED = "SET:ROJO"
CMD_SET_YELLOW = "SET:AMARILLO"
CMD_REQUEST_GREEN = "SET:VERDE"
CMD_SILENCE_SIREN = "SILENCIAR:SIRENA"
AUTHORIZE_GREEN_PREFIX = "AUTORIZAR:VERDE:"

_FIXED_COMMANDS = frozenset(
    {CMD_STATUS, CMD_SET_RED, CMD_SET_YELLOW, CMD_REQUEST_GREEN, CMD_SILENCE_SIREN}
)
_AUTHORIZE_RE = re.compile(r"AUTORIZAR:VERDE:[0-9]{1,10}")
_CYCLE_RE = re.compile(r"CICLO:([0-9]{1,10})")
_OUTPUTS_RE = re.compile(
    r"SALIDAS:\s*ROJO\(IO23\)=([01])\s+AMARILLO\(IO19\)=([01])\s+"
    r"VERDE\(IO18\)=([01])\s+SIRENA\(IO5\)=([01])"
)
_AUTH_TOKEN_RE = re.compile(r"[0-9a-fA-F]{64}")


def authorize_green_command(cycle: int) -> str:
    if cycle < 0 or cycle > 0xFFFFFFFF:
        raise ValueError("Cycle out of range for the firmware's uint32 counter")
    return f"{AUTHORIZE_GREEN_PREFIX}{cycle}"


def is_valid_command(text: str) -> bool:
    return text in _FIXED_COMMANDS or bool(_AUTHORIZE_RE.fullmatch(text))


def encode_command(text: str) -> bytes:
    if not is_valid_command(text):
        raise ValueError(f"Command not allowed by the station-light protocol: {text!r}")
    return (text + "\n").encode("ascii")


def is_valid_auth_token(token: str) -> bool:
    return bool(_AUTH_TOKEN_RE.fullmatch(token or ""))


class EventKind(str, Enum):
    STATE = "state"  # ESTADO:<color>
    CYCLE = "cycle"  # CICLO:<n>
    SIREN = "siren"  # SIRENA:ON|OFF
    OUTPUTS = "outputs"  # SALIDAS: ... (commanded GPIO levels)
    FIRMWARE = "firmware"  # FIRMWARE:<id>
    GREEN_REQUESTED = "green_requested"  # SOLICITUD:VERDE
    BLOCKED_CYCLE = "blocked_cycle"  # BLOQUEADO:CICLO
    BLOCKED_YELLOW = "blocked_yellow"  # BLOQUEADO:AMARILLO
    READY = "ready"  # LISTO (board just booted)
    BOOT = "boot"  # ARRANQUE:... (boot diagnostics)
    WIFI = "wifi"  # WIFI:<ip>:<port> (Wi-Fi firmware only)
    AUTH_OK = "auth_ok"  # AUTH:OK (Wi-Fi handshake)
    UNKNOWN = "unknown"


@dataclass(frozen=True)
class OutputLevels:
    """Raw GPIO levels reported by the firmware (1 = HIGH)."""

    red: int
    yellow: int
    green: int
    siren: int

    def as_dict(self) -> dict[str, int]:
        return {"red": self.red, "yellow": self.yellow, "green": self.green, "siren": self.siren}


@dataclass(frozen=True)
class DeviceEvent:
    kind: EventKind
    raw: str
    color: LightColor | None = None
    cycle: int | None = None
    siren_on: bool | None = None
    outputs: OutputLevels | None = None
    text: str | None = None
    extra: dict[str, str] = field(default_factory=dict)


def parse_line(raw: str) -> DeviceEvent | None:
    """Parse one received line. Blank lines return ``None``; unrecognised lines are UNKNOWN."""

    line = raw.strip()
    if not line:
        return None
    upper = line.upper()

    if upper.startswith("ESTADO:"):
        value = upper.split(":", 1)[1].strip()
        try:
            return DeviceEvent(EventKind.STATE, line, color=LightColor(value))
        except ValueError:
            return DeviceEvent(EventKind.UNKNOWN, line)
    match = _CYCLE_RE.fullmatch(upper)
    if match:
        return DeviceEvent(EventKind.CYCLE, line, cycle=int(match.group(1)))
    if upper in ("SIRENA:ON", "SIRENA:OFF"):
        return DeviceEvent(EventKind.SIREN, line, siren_on=upper.endswith("ON"))
    match = _OUTPUTS_RE.match(upper)
    if match:
        red, yellow, green, siren = (int(group) for group in match.groups())
        return DeviceEvent(
            EventKind.OUTPUTS, line, outputs=OutputLevels(red, yellow, green, siren)
        )
    if upper.startswith("FIRMWARE:"):
        return DeviceEvent(EventKind.FIRMWARE, line, text=line.split(":", 1)[1].strip())
    if upper == "SOLICITUD:VERDE":
        return DeviceEvent(EventKind.GREEN_REQUESTED, line)
    if upper == "BLOQUEADO:CICLO":
        return DeviceEvent(EventKind.BLOCKED_CYCLE, line)
    if upper == "BLOQUEADO:AMARILLO":
        return DeviceEvent(EventKind.BLOCKED_YELLOW, line)
    if upper == "LISTO":
        return DeviceEvent(EventKind.READY, line)
    if upper.startswith("ARRANQUE:"):
        return DeviceEvent(EventKind.BOOT, line, text=line.split(":", 1)[1].strip())
    if upper.startswith("WIFI:"):
        return DeviceEvent(EventKind.WIFI, line, text=line.split(":", 1)[1].strip())
    if upper == "AUTH:OK":
        return DeviceEvent(EventKind.AUTH_OK, line)
    return DeviceEvent(EventKind.UNKNOWN, line)


class LineBuffer:
    """Accumulates received bytes and yields complete decoded lines."""

    def __init__(self, max_bytes: int = MAX_LINE_BYTES) -> None:
        self._pending = bytearray()
        self._max_bytes = max_bytes

    def feed(self, chunk: bytes) -> list[str]:
        self._pending.extend(chunk)
        lines: list[str] = []
        while b"\n" in self._pending:
            raw, _, rest = self._pending.partition(b"\n")
            self._pending = bytearray(rest)
            text = raw.decode("utf-8", errors="ignore").strip()
            if text:
                lines.append(text)
        if len(self._pending) > self._max_bytes:
            # A line this long is noise (wrong baud rate, wrong firmware); drop it.
            self._pending.clear()
        return lines
