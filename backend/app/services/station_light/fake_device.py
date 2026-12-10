"""In-memory simulator of the ESP32_Dashboard V6 firmware.

It reproduces the firmware's rules line for line (see ``ESP32_Dashboard.ino`` in the
reference prototype) so the backend and UI can be exercised with no board attached:

* ``SET:ROJO`` turns red on and sounds the siren (repeating it re-arms the siren).
* ``SET:AMARILLO`` is refused while red (``BLOQUEADO:AMARILLO``) but still silences.
* ``SET:VERDE`` only *requests* green (``SOLICITUD:VERDE``); nothing changes.
* ``AUTORIZAR:VERDE:<n>`` switches to green only when ``n`` equals the current cycle.
* Every colour change increments the cycle; the cycle starts random at boot.
* Unknown commands are ignored without a reply, like the firmware.
"""

from __future__ import annotations

import random
import threading

from app.services.station_light.protocol import AUTHORIZE_GREEN_PREFIX, LightColor


FIRMWARE_ID = "3_COLORES_SIRENA_IO5_HIGH_V6_SILENCIO_ACTUAL"
_COMMAND_BUFFER = 48  # firmware: char comando[48]


class FakeStationLight:
    def __init__(self, *, initial_cycle: int | None = None, seed: int | None = None) -> None:
        self._lock = threading.Lock()
        self._random = random.Random(seed)
        self.color = LightColor.GREEN
        self.siren_on = False
        self.cycle = 0
        self._initial_cycle = initial_cycle
        self.boot_lines = self.boot()

    # ---- firmware internals -------------------------------------------------------

    def _outputs(self) -> tuple[int, int, int, int]:
        return (
            int(self.color is LightColor.RED),
            int(self.color is LightColor.YELLOW),
            int(self.color is LightColor.GREEN),
            int(self.siren_on),
        )

    def _report(self) -> list[str]:
        red, yellow, green, siren = self._outputs()
        return [
            f"CICLO:{self.cycle}",
            f"ESTADO:{self.color.value}",
            "SIRENA:ON" if self.siren_on else "SIRENA:OFF",
            f"FIRMWARE:{FIRMWARE_ID}",
            f"SALIDAS: ROJO(IO23)={red} AMARILLO(IO19)={yellow} "
            f"VERDE(IO18)={green} SIRENA(IO5)={siren}",
        ]

    def _change_mode(self, new: LightColor) -> list[str]:
        if new is not LightColor.RED:
            self.siren_on = False
        if self.color is LightColor.RED and new is LightColor.YELLOW:
            return [*self._report(), "BLOQUEADO:AMARILLO"]
        if self.color is not new:
            self.cycle = (self.cycle + 1) & 0xFFFFFFFF
            self.color = new
        self.siren_on = new is LightColor.RED
        return self._report()

    def _request_green(self) -> list[str]:
        self.siren_on = False
        return [*self._report(), "SOLICITUD:VERDE"]

    # ---- public API ---------------------------------------------------------------

    def boot(self) -> list[str]:
        """Power-on/reset: green, siren off, random cycle. Returns the boot banner."""

        with self._lock:
            self.color = LightColor.GREEN
            self.siren_on = False
            self.cycle = (
                self._initial_cycle
                if self._initial_cycle is not None
                else self._random.randrange(0, 0xFFFFFFFF)
            )
            return [
                "LISTO",
                "ARRANQUE:VERDE BOTONES: ROJO(IO27)=1 AMARILLO(IO16)=1 VERDE(IO17)=1",
                *self._report(),
            ]

    def handle_command(self, command: str) -> list[str]:
        command = command.replace("\r", "")
        if len(command) > _COMMAND_BUFFER - 1:
            return []  # firmware discards overflowing lines
        with self._lock:
            if command == "SILENCIAR:SIRENA":
                self.siren_on = False
                return ["SIRENA:OFF"]
            if command == "SET:ROJO":
                return self._change_mode(LightColor.RED)
            if command == "SET:AMARILLO":
                return self._change_mode(LightColor.YELLOW)
            if command == "SET:VERDE":
                return self._request_green()
            if command.startswith(AUTHORIZE_GREEN_PREFIX):
                value = command[len(AUTHORIZE_GREEN_PREFIX):]
                if value.isdigit() and value.isascii() and int(value) == self.cycle:
                    return self._change_mode(LightColor.GREEN)
                return [*self._report(), "BLOQUEADO:CICLO"]
            if command == "ESTADO?":
                return self._report()
            return []

    def press_button(self, color: LightColor) -> list[str]:
        """Simulate a physical button press (IO27 red, IO16 yellow, IO17 green)."""

        with self._lock:
            if color is LightColor.RED:
                return self._change_mode(LightColor.RED)
            if self.color is LightColor.RED and color is LightColor.GREEN:
                return self._request_green()
            if color is LightColor.YELLOW:
                return self._change_mode(LightColor.YELLOW)
            return self._request_green()
