# ESP32 station light (baliza de estación)

The backend owns the link to one ESP32 three-colour beacon (red / yellow / green + siren).
Browsers cannot open COM ports, so the browser talks only to `/api/station-light/*`.
The firmware and protocol come from the student prototype (Martín Riquelme,
`ESP32_Dashboard` V6, firmware id `3_COLORES_SIRENA_IO5_HIGH_V6_SILENCIO_ACTUAL`).

- Dashboard: Admin > Configuración > **Baliza de estación** (`/admin/station-light`).
  It shows the confirmed state, the red/yellow/green controls, siren silence, the
  mandatory-reason form and the incident history.
- Test buttons: **Diagnóstico y pruebas** (`/admin/station-light/diagnostics`). The page
  is marked as test mode. It sends raw commands, runs the red → green → yellow → green
  sequence and shows the protocol log. Under the simulator it also emulates the physical
  buttons and a board reboot.
- Both pages are SysAdmin-only for now.

Code: `backend/app/services/station_light/` (`protocol.py`, `transports.py`,
`fake_device.py`, `controller.py`, `incidents.py`, `service.py`), routes in
`backend/app/api/routes/station_light.py`, tests in `backend/tests/test_station_light.py`.

## Configuration

Set these in the ignored root `.env` or `backend/.env`, then restart the backend. With no
`STATION_LIGHT_TRANSPORT` the feature is off and the pages show how to enable it.

```dotenv
# Simulator, no hardware. Incidents are stored with simulated=true.
STATION_LIGHT_TRANSPORT=fake

# Real board over USB
STATION_LIGHT_TRANSPORT=serial
STATION_LIGHT_SERIAL_PORT=COM5          # empty = auto-detect a single CH340/CP210x adapter
STATION_LIGHT_BAUDRATE=115200

# Optional: link incidents to an existing station
STATION_LIGHT_STATION_ID=12
STATION_LIGHT_STATION_LABEL=Estación 01  # used when no station id is set
```

Apply migration `0054_station_light_incidents` before the first start:

```bash
PYTHONPATH=backend uv run alembic -c backend/alembic.ini upgrade head
```

Only one process can hold a serial port. Run a single Uvicorn worker while this feature is
on, and close the Arduino Serial Monitor and the prototype's Tkinter dashboard first.

### Pointing it at the real board

1. Flash `ESP32_Dashboard.ino` from the prototype with the Arduino IDE (ESP32 Dev Module,
   115200). This app never flashes firmware.
2. Close the Arduino IDE Serial Monitor.
3. Find the port: Windows Device Manager > Ports (COM & LPT), or the **Buscar** button on
   the diagnostics page (it lists the server's serial ports). Set
   `STATION_LIGHT_TRANSPORT=serial` and `STATION_LIGHT_SERIAL_PORT=COMn`, then restart the backend.
4. Open the diagnostics page and check that the chip says **ESP32 listo** and the
   firmware id is shown. Then run **Leer estado**, and the test buttons or the sequence.

The port opens with DTR and RTS held low. On these boards those lines drive EN and IO0, and
a pulse resets the board. Some USB drivers still pulse on open. If the log shows
`LISTO` right after you connect, the board reset, and its state and cycle start over (green).

### Wi-Fi (phase 2, already wired)

`STATION_LIGHT_TRANSPORT=tcp` uses the Wi-Fi firmware (`ESP32_Dashboard_WiFi`): TCP port
8765, `AUTH:<64-hex token>` → `AUTH:OK`, one client at a time. The heartbeat keeps the
link alive, and the board drops a client after 10 s of silence. When replies stop for 6 s
the backend reconnects.

```dotenv
STATION_LIGHT_TRANSPORT=tcp
STATION_LIGHT_TCP_HOST=10.0.10.xx       # reserve the address in DHCP
STATION_LIGHT_TCP_PORT=8765
STATION_LIGHT_TCP_TOKEN=<64 hex chars>
```

Provisioning (`CONFIG_WIFI:<hex ssid>:<hex pass>:<token>` and `WIFI?` over USB) is not
implemented here. Use the prototype's `configurar_esp32_wifi.py` once, over USB, from a
trusted machine. The TCP link is plain text on the LAN, and only the token protects it.

## Protocol and behaviour

ASCII lines ending in `\n`. `ESTADO?` returns `CICLO:n`, `ESTADO:<color>`, `SIRENA:ON|OFF`,
`FIRMWARE:…`, and `SALIDAS: ROJO(IO23)=x AMARILLO(IO19)=x VERDE(IO18)=x SIRENA(IO5)=x`.
Only whitelisted commands can be written: `ESTADO?`, `SET:ROJO`, `SET:AMARILLO`, `SET:VERDE`,
`AUTORIZAR:VERDE:<n>` and `SILENCIAR:SIRENA`.

- A command counts only when the board confirms it within 2.5 s, with the matching
  `ESTADO:` (or `BLOQUEADO:*` / `SOLICITUD:VERDE` / `SIRENA:OFF`). The UI and the incident
  log show confirmed state only.
- The heartbeat sends `ESTADO?` every 2 s. With no `ESTADO:` for 6 s the device shows as
  not ready and commands are refused.
- `SET:ROJO` also sounds the siren. Repeating red re-arms the siren without a new incident.
- `SET:AMARILLO` is refused by the firmware while red (`BLOQUEADO:AMARILLO`), and it still
  silences the siren. The dashboard disables yellow while red. The diagnostics button sends
  it anyway, so you can watch the refusal.
- `SET:VERDE` only *requests* green (`SOLICITUD:VERDE`), and the light does not change. Green
  is reached with `ESTADO?`, then the fresh `CICLO:n`, then `AUTORIZAR:VERDE:n`. A stale cycle
  gets `BLOQUEADO:CICLO`.
- Physical green button while red or yellow: the board sends `SOLICITUD:VERDE`. The backend
  authorizes green only if the active incident already has a saved reason. Otherwise the
  light stays and a notice asks for the reason.
- Incidents: red opens a *Detención* (high) and yellow an *Advertencia* (medium). Green
  closes them with their duration. The dashboard's green needs a saved reason (`Otro`
  requires a description). The diagnostics green fills `Prueba de diagnóstico` instead of
  skipping the record.

## Hardware safety

- **Run the first tests with the 220 V side disconnected.** Check only the relay-module
  LEDs: IN1/IO23 red, IN2/IO19 yellow, IN3/IO18 green, IN4/IO5 siren. Red must click only
  the IO23 channel. If the other channels switch instead, the jumpers (HIGH) and the
  firmware polarity flags do not match.
- The relay module must accept 3.3 V logic. The lamp wires go on COM/NO, not NC. An NC wire
  inverts a lamp and must not be fixed by changing the firmware polarity.
- "Confirmed" means the firmware set the GPIO level. Nothing measures the relay contact or
  the lamp. `SALIDAS` shows commanded levels, not proof that a lamp is lit.
- IO5 (siren) is a boot-strapping pin with a pull-up during reset. With the channel jumper
  on HIGH, the siren can chirp briefly at power-up or reset, before the firmware runs. Check
  this with 220 V disconnected. If it is not acceptable, the circuit or the pin must change.
- The firmware boots green and does not remember its state across power loss. A reboot
  therefore shows as a confirmed green, which closes the active incident.
- The 220 V wiring must be enclosed, protected, and installed or reviewed by a qualified
  electrician.
