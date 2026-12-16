"""Controller regression tests. No network or installed HA instance required."""
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from openpool import server as app


def sensor(value, unit="W"):
    return {"state": str(value), "attributes": {"unit_of_measurement": unit}}


class ControllerTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.now = app.clock_to_day_ts("14:12", time.time())
        for key, value in {
            "STATE_PATH": Path(directory.name) / "state.json",
            "OPTIONS_PATH": Path(directory.name) / "options.json",
            "now_ts": lambda: self.now,
        }.items():
            replacement = patch.object(app, key, value)
            replacement.start()
            self.addCleanup(replacement.stop)
        self.ha = Mock()
        self.ha.auth_status.return_value = "mock"
        self.cfg = {
            "energy": {
                "battery_charge_sensor": "sensor.charge",
                "battery_discharge_sensor": "sensor.discharge",
                "prefer_battery_charging": True,
            },
            "thresholds": {"pv_start_stable_minutes": 0},
        }
        self.c = app.OpenPoolController(self.ha)
        self.c.options = lambda: self.cfg
        self.c.connected = True
        self.state = self.c.state
        self.readings = self.c.ha_states
        self.readings.update(
            pump_switch=sensor("on"), heater_climate=sensor("off"),
            grid_import=sensor(0), pv_export=sensor(2000), pv_generation=sensor("4,5", "kW"),
            battery_discharge=sensor(0), battery_charge=sensor(1500),
        )

    def services(self):
        return [call.args[:2] for call in self.ha.service.call_args_list]

    def heating(self):
        self.readings.update(heater_climate=sensor("heat"), heater_power=sensor(1760))
        self.c._track_runtime(self.readings)

    def test_house_load_and_protected_charging(self):
        energy = self.c.snapshot()["energy"]
        self.assertEqual(energy["house_w"], 1000)
        self.assertEqual(energy["available_w"], 2000)
        self.c._apply_control_rules()
        self.assertIn(("climate", "set_hvac_mode"), self.services())

    def test_charging_is_not_surplus(self):
        self.readings["pv_export"] = sensor(1400)
        self.c._apply_control_rules()
        self.assertEqual(self.services(), [])
        self.cfg["energy"]["prefer_battery_charging"] = False
        self.assertEqual(self.c._energy_snapshot()["available_w"], 2900)

    def test_idle_battery_does_not_require_soc(self):
        self.readings["battery_charge"] = sensor(0)
        self.c._apply_control_rules()
        self.assertIn(("climate", "set_hvac_mode"), self.services())

    def test_simultaneous_discharge_and_export_blocks_start(self):
        self.readings.update(battery_discharge=sensor(96), battery_charge=sensor(0))
        self.c._apply_control_rules()
        self.assertTrue(self.c.snapshot()["energy"]["blocked"])
        self.assertEqual(self.services(), [])
        self.assertIsNone(self.state["pv_above_since"])

    def test_96w_discharge_stops_immediately(self):
        self.heating()
        self.readings.update(battery_discharge=sensor(96), battery_charge=sensor(0),
                             grid_import=sensor(8), pv_export=sensor(0), pv_generation=sensor(2550))
        self.c._apply_control_rules()
        self.assertEqual(self.services(), [("climate", "turn_off")])
        self.assertEqual(self.c.snapshot()["energy"]["house_w"], 2654)

    def test_short_peak_recovers_but_sustained_discharge_stops(self):
        self.heating()
        self.readings.update(battery_discharge=sensor(50), battery_charge=sensor(0), pv_export=sensor(0))
        self.c._apply_control_rules()
        self.now += 59
        self.readings["battery_discharge"] = sensor(0)
        self.c._apply_control_rules()
        self.assertIsNone(self.state["pv_below_since"])
        self.readings["battery_discharge"] = sensor(30)
        self.c._apply_control_rules()
        self.assertEqual(self.services(), [])
        self.now += 60
        self.c._apply_control_rules()
        self.assertEqual(self.services(), [("climate", "turn_off")])

    def test_invalid_inputs_block_release(self):
        for reading in (sensor("NaN"), sensor("unknown"), sensor("inf"), sensor(0, "kWh"), sensor(-500), None):
            with self.subTest(reading=reading):
                self.readings["battery_discharge"] = reading
                self.c._apply_control_rules()
                self.assertIsNone(self.c._energy_snapshot()["available_w"])
        self.cfg["energy"].pop("battery_discharge_sensor")
        self.c._apply_control_rules()
        self.assertEqual(self.services(), [])

    def test_combined_meters_both_signs(self):
        self.cfg["energy"].update(one_grid_sensor_for_import_and_export=True,
                                   one_battery_sensor_for_charge_and_discharge=True,
                                   shared_battery_power_sensor="sensor.battery")
        for positive in (True, False):
            self.cfg["energy"].update(positive_grid_value_is_import=positive,
                                       positive_battery_value_is_charge=positive)
            self.readings.update(grid_power=sensor(-2 if positive else 2, "kW"),
                                 battery_power=sensor(100 if positive else -100))
            self.assertEqual(self.c._grid_import_export_watts(), (0, 2000))
            self.assertEqual(self.c._battery_charge_discharge_watts(), (100, 0))

    def test_disabled_features(self):
        self.cfg["features"] = dict.fromkeys(app.FEATURE_DEFAULTS, False)
        self.readings["battery_discharge"] = sensor("unavailable")
        self.c._apply_control_rules()
        self.assertFalse(set(self.c.entities()) & (app.BATTERY_ENTITY_KEYS | app.HEATER_ENTITY_KEYS | {"weather"}))
        self.assertEqual(self.c._energy_snapshot()["available_w"], 2000)
        self.assertEqual(self.services(), [])

    def test_manual_heat_and_night_swim_override_priority(self):
        self.readings["battery_discharge"] = sensor(2000)
        self.c.handle_action({"type": "heater_mode", "mode": "Ein"})
        self.assertIn(("climate", "set_hvac_mode"), self.services())
        self.ha.reset_mock()
        self.state["heater_mode"] = "Aus"
        self.c.handle_action({"type": "pump_mode", "mode": "Nachtbaden"})
        self.assertIn(("climate", "set_hvac_mode"), self.services())

    def test_flow_loss_restarts_stability_window(self):
        self.cfg["thresholds"]["pv_start_stable_minutes"] = 1
        self.c._apply_control_rules()
        self.assertEqual(self.c.snapshot()["next_event"]["at"], self.now + 60)
        self.now += 50
        self.readings["pump_switch"] = sensor("unavailable")
        self.c._apply_control_rules()
        self.now += 30
        self.readings["pump_switch"] = sensor("on")
        self.c._apply_control_rules()
        self.assertEqual(self.services(), [])
        self.now += 60
        self.c._apply_control_rules()
        self.assertIn(("climate", "set_hvac_mode"), self.services())

    def test_restart_does_not_reuse_pv_timer(self):
        self.state["pv_above_since"] = self.now - 600
        self.state["heater_start_mode"] = "Silent Heat"
        self.c._save_state()
        restored = app.OpenPoolController(self.ha)
        self.assertIsNone(restored.state["pv_above_since"])
        self.assertEqual(restored.state["heater_start_mode"], "Silent Heat")

    def test_pump_stop_has_run_on_and_cannot_be_interrupted_by_pulse(self):
        self.heating()
        self.c.handle_action({"type": "pump_mode", "mode": "Aus"})
        self.assertEqual(self.state["pending_job"]["type"], "pump_run_on")
        with self.assertRaises(ValueError):
            self.c.handle_action({"type": "restart_pulse"})
        self.assertEqual(self.services(), [("climate", "turn_off")])
        self.readings.update(heater_climate=sensor("off"), heater_power=sensor(0))
        self.c._track_runtime(self.readings)
        self.now += 300
        self.c._apply_jobs()
        self.c._apply_control_rules()
        self.assertIn(("switch", "turn_off"), self.services())

    def test_overnight_profile_and_runtime(self):
        self.cfg["profiles"] = {"pump_start": "22:00", "pump_end": "02:00"}
        midnight = app.clock_to_day_ts("00:00", self.now, 1)
        self.now = midnight - 1800
        self.c._track_runtime(self.readings)
        self.assertEqual(self.c._profile_end_ts("Badebetrieb", self.now), midnight + 7200)
        self.now = midnight + 300
        self.c._track_runtime(self.readings)
        runtime = self.c.snapshot()["runtime"]
        self.assertEqual(runtime["pump_runtime_today_s"], 300)
        self.assertEqual(runtime["pump_runtime_total_s"], 2100)
        self.assertFalse(self.c._pump_should_run_at("Badebetrieb", midnight + 7200))

    def test_weather_failure_is_throttled_and_does_not_replace_profile(self):
        self.ha.service.side_effect = RuntimeError("offline")
        self.c._refresh_weather_forecast_if_needed()
        self.c._refresh_weather_forecast_if_needed()
        self.assertEqual(self.services(), [("weather", "get_forecasts")])
        self.state["weather_mode"] = "Automatik"
        self.c._apply_weather_pump_mode()
        self.assertEqual(self.state["pump_mode"], "Badebetrieb")

    def test_weather_automation_and_manual_override(self):
        self.c._store_weather_forecast([{"condition": "rainy"}], self.now)
        self.c.handle_action({"type": "weather_mode", "mode": "Automatik"})
        self.assertEqual(self.state["pump_mode"], "Schlechtwetter")
        self.c.handle_action({"type": "pump_mode", "mode": "Dauerbetrieb"})
        self.assertEqual(self.state["weather_mode"], "Empfehlung")

    def test_only_one_entity_needed_and_weather_not_polled(self):
        self.cfg["features"] = {"weather_control": False}
        self.ha.json_request.side_effect = lambda method, path: sensor("on") if "switch." in path else None
        self.c.poll_home_assistant()
        self.assertTrue(self.c.connected)
        self.assertNotIn("weather.", str(self.ha.json_request.call_args_list))
        self.now += 120
        self.assertFalse(self.c.snapshot()["connected"])
        with self.assertRaises(ValueError):
            self.c.handle_action({"type": "pump_mode", "mode": "Nachtbaden"})

    def test_reject_invalid_actions_and_do_not_save_failed_target(self):
        for action in (None, [], {"type": "master", "enabled": "false"},
                       {"type": "pump_mode", "mode": "invalid"}, {"type": "heater_mode"},
                       {"type": "target_temp", "value": 55}, {"type": "target_temp", "value": float("nan")}):
            with self.assertRaises(ValueError):
                self.c.handle_action(action)
        self.assertEqual(self.services(), [])
        self.ha.service.side_effect = RuntimeError("offline")
        with self.assertRaises(RuntimeError):
            self.c.handle_action({"type": "target_temp", "value": 26.5})
        self.assertEqual(self.state["heater_target_temp"], 28)

    def test_snapshot_redacts_token_and_handles_malformed_pulses(self):
        self.cfg["connection"] = {"access_token": "private-token"}
        self.cfg["restart_pulses"] = {"pulse_1": ["broken"], "pulse_2": {"enabled": "false"}}
        snapshot = self.c.snapshot()
        self.assertNotIn("private-token", json.dumps(snapshot))
        self.assertEqual(self.cfg["connection"]["access_token"], "private-token")
        self.assertFalse(snapshot["restart_pulses"][1]["enabled"])

    def test_small_discharge_only_tolerated_during_operation(self):
        self.readings.update(battery_discharge=sensor(25), battery_charge=sensor(0))
        self.c._apply_control_rules()
        self.assertTrue(self.c.snapshot()["energy"]["blocked"])
        self.assertEqual(self.services(), [])

    def test_pre_stop_window_prevents_restart(self):
        self.cfg["profiles"] = {"pump_end": "14:15"}
        self.heating()
        self.c._apply_control_rules()
        self.assertEqual(self.services(), [("climate", "turn_off")])
        with self.assertRaises(ValueError):
            self.c.handle_action({"type": "restart_pulse"})

    def test_pulse_and_restore_wait_for_pump_confirmation(self):
        self.c.handle_action({"type": "restart_pulse"})
        self.readings["pump_switch"] = sensor("off")
        self.now += 3
        self.c._apply_jobs()
        self.c._apply_control_rules()
        self.assertEqual(self.services(), [("switch", "turn_off"), ("switch", "turn_on")])
        self.assertEqual(self.state["pending_job"]["type"], "restart_pulse_restore")
        self.readings["pump_switch"] = sensor("on")
        self.c._apply_jobs()
        self.c._apply_control_rules()
        self.assertIsNone(self.state["pending_job"])
        self.assertEqual(self.services().count(("climate", "set_hvac_mode")), 1)

    def test_master_off_cancels_pending_restart(self):
        self.c.handle_action({"type": "restart_pulse"})
        self.c.handle_action({"type": "master", "enabled": False})
        self.assertIsNone(self.state["pending_job"])
        with self.assertRaises(ValueError):
            self.c.handle_action({"type": "heater_mode", "mode": "Ein"})
        self.assertNotIn(("switch", "turn_on"), self.services())
