'use strict';

const $ = id => document.getElementById(id);
const all = selector => document.querySelectorAll(selector);
const text = (id, value) => {
  if ($(id).textContent !== value) $(id).textContent = value;
};
const themes = { system: ['SunMoon', 'System'], light: ['Sun', 'Hell'], dark: ['Moon', 'Dunkel'] };
const dark = matchMedia('(prefers-color-scheme: dark)');
let theme = 'system';
try { theme = localStorage.getItem('openpool.theme') || theme; } catch {}
if (!Object.hasOwn(themes, theme)) theme = 'system';

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('data-icon', name);
  use.setAttribute('href', 'icons/lucide.svg#' + name);
  svg.append(use);
  return svg;
}

function applyTheme() {
  const [symbol, label] = themes[theme];
  document.documentElement.dataset.theme = theme === 'system' ? (dark.matches ? 'dark' : 'light') : theme;
  $('theme').replaceChildren(icon(symbol));
  $('theme').title = 'Farbschema: ' + label;
  $('theme').setAttribute('aria-label', $('theme').title);
}
all('i[data-icon]').forEach(node => node.replaceWith(icon(node.dataset.icon)));
applyTheme();
dark.addEventListener('change', applyTheme);
$('theme').onclick = () => {
  const opposite = dark.matches ? 'light' : 'dark';
  theme = theme === 'system' ? opposite : theme === opposite ? (dark.matches ? 'dark' : 'light') : 'system';
  try { localStorage.setItem('openpool.theme', theme); } catch {}
  applyTheme();
};

function show(view) {
  all('main > section').forEach(section => { section.hidden = section.id !== view; });
  all('[data-view]').forEach(button => {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  window.scrollTo(0, 0);
}
all('[data-view], [data-go]').forEach(button => {
  button.onclick = () => show(button.dataset.view || button.dataset.go);
});

let snapshot;
let online = false;
let sending = false;
let sliding = false;
const slider = $('slider');
const select = $('start-mode');
const dash = '–';
const decimal = (n, digits = 1) => n.toFixed(digits).replace('.', ',');
const temp = n => Number.isFinite(n) ? decimal(n) + ' °C' : dash;
const clock = seconds => new Date(seconds * 1000).toLocaleTimeString('de-AT', {hour:'2-digit', minute:'2-digit'});
const duration = s => Math.floor(s / 3600) + ' h ' + String(Math.floor(s / 60) % 60).padStart(2, '0') + ' min';
function power(n) {
  if (!Number.isFinite(n)) return dash;
  return Math.abs(n) >= 1000 ? decimal(n / 1000, 2) + ' kW' : Math.round(n) + ' W';
}
function number(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number(String(raw).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
function state(key) { return snapshot.ha_states['entity-' + key]; }
function watts(key) {
  const sensor = state(key);
  const unit = (sensor?.attributes?.unit_of_measurement || 'W').trim().toLowerCase();
  const n = number(sensor?.state);
  return n === null || !['kw','w'].includes(unit) ? null : unit === 'kw' ? n * 1000 : n;
}
function reading(key, fallback, digits = 0) {
  const sensor = state(key);
  const n = number(sensor?.state);
  return n === null ? dash : decimal(n, digits) + ' ' + (sensor.attributes?.unit_of_measurement || fallback);
}
function status(id, on) {
  text(id, on == null ? dash : on ? 'Ein' : 'Aus');
  $(id).dataset.on = String(on);
}
function heatSource() {
  const e = snapshot.energy;
  if (!snapshot.heater_active || e.import_w == null || e.discharge_w == null || e.pv_w == null) return dash;
  const sources = [];
  if (e.pv_w > 50) sources.push('PV');
  if (e.discharge_w > 0) sources.push('Akku');
  if (e.import_w > 50) sources.push('Netz');
  return sources.join(' + ') || dash;
}

function renderReadings() {
  const e = snapshot.energy;
  const entities = snapshot.entities;
  const pump = state('pump-switch')?.state;
  const heater = state('heater-climate');
  const pumpPower = watts('pump-power');
  const t = snapshot.thresholds;
  status('pump-status', ['on','off'].includes(pump) ? pump === 'on' : null);
  const threshold = Math.max(t.pump_power_without_chlorinator_w, t.pump_power_with_chlorinator_w);
  status('chlor-status', pump === 'off' ? false : pumpPower == null ? null : pumpPower > 50 && pumpPower >= threshold);
  const known = ![undefined, null, '', 'unknown', 'unavailable'].includes(heater?.state);
  status('heat-status', known || snapshot.heater_active ? snapshot.heater_active : null);
  text('source', heatSource());
  text('pv-now', power(e.pv_w));
  text('home-now', power(e.house_w));
  text('grid-label', e.export_w > 0 ? 'Einspeisung' : 'Netzbezug');
  text('grid-now', power(e.export_w > 0 ? e.export_w : e.import_w));
  $('battery-now').hidden = !(entities.battery_soc || entities.battery_charge || entities.battery_discharge || entities.battery_power);
  text('battery-label', e.discharge_w > 0 ? 'Entladung' : entities.battery_soc ? 'Batterie' : 'Ladung');
  text('charge-now', e.discharge_w > 0 ? power(e.discharge_w) : entities.battery_soc ? reading('battery-soc', '%') : power(e.charge_w));
  text('today', duration(snapshot.runtime.pump_runtime_today_s));
  const water = known ? number(heater.attributes?.current_temperature) : null;
  text('water', temp(water ?? number(state('heater-water-in')?.state)));
  text('air', reading('heater-ambient', '°C', 1));
  text('sample', 'Stand ' + clock(snapshot.controller.updated_at) + ' Uhr');
  renderList('pump-list', [
    ['Leistung', power(pumpPower)], ['Strom', reading('pump-current', 'A', 1)],
    ['Spannung', reading('pump-voltage', 'V')], ['Signal', reading('pump-signal', 'dBm')],
    ['Chlorinator', $('chlor-status').textContent], ['Laufzeit heute', $('today').textContent],
    ['Laufzeit gesamt', duration(snapshot.runtime.pump_runtime_total_s)]
  ]);
  renderList('heat-list', [
    ['Leistung', power(watts('heater-power'))], ['Quellen im Haus', heatSource()],
    ['Netzstrom', reading('heater-current', 'A', 1)], ['Netzspannung', reading('heater-voltage', 'V')],
    ['Lüfter', reading('heater-fan', 'RPM')], ['Außenluft', $('air').textContent],
    ['Wasser Eingang', reading('heater-water-in', '°C', 1)], ['Wasser Ausgang', reading('heater-water-out', '°C', 1)]
  ]);
  renderList('energy-list', [
    ['PV-Erzeugung', power(e.pv_w)], ['Hausverbrauch', power(e.house_w)],
    ['Netzeinspeisung', power(e.export_w)], ['Netzbezug', power(e.import_w)],
    ...(snapshot.features.heat_pump_control ? [
      ['Für Heizung verfügbar', e.blocked ? 'Gesperrt' : power(e.available_w)],
      ['PV-Start', power(e.limits.start_w)], ['PV-Stopp', power(e.limits.stop_w)]
    ] : [])
  ]);
  $('battery-panel').hidden = !snapshot.features.battery_logic ||
    !(entities.battery_soc || entities.battery_charge || entities.battery_discharge || entities.battery_power || e.priority);
  renderList('battery-list', [
    ['Ladezustand', reading('battery-soc', '%')],
    ['Ladung', entities.battery_charge || entities.battery_power ? power(e.charge_w) : dash],
    ['Entladung', entities.battery_discharge || entities.battery_power ? power(e.discharge_w) : dash],
    ['Ladepriorität', e.priority ? 'Ein' : 'Aus']
  ]);
}

function renderList(id, pairs) {
  const list = $(id);
  if (list.children.length !== pairs.length) {
    list.replaceChildren(...pairs.map(([label]) => {
      const row = document.createElement('div');
      const dt = document.createElement('dt');
      dt.textContent = label;
      row.append(dt, document.createElement('dd'));
      return row;
    }));
  }
  pairs.forEach(([,value], i) => {
    const cell = list.children[i].lastChild;
    if (cell.textContent !== value) cell.textContent = value;
  });
}

function pumpInfo() {
  const { controller: c, profiles: p } = snapshot;
  if (!c.master_enabled) return 'Gesperrt';
  if (c.pending_job) return c.pending_job.type === 'pump_run_on' ? 'Nachlauf' : 'Neustart';
  switch (c.pump_mode) {
    case 'Badebetrieb': return p.pump_start + ' – ' + p.pump_end;
    case 'Schlechtwetter': return p.bad_weather_start + ' – ' + p.bad_weather_end;
    case 'Nachtbaden': return 'Bis ' + clock(c.pump_mode_started_at + p.night_swim_duration_minutes * 60) + ' Uhr';
    case 'Dauerbetrieb': return 'Durchgehend';
    default: return 'Aus';
  }
}

function heatReason() {
  const { controller: c, energy: e } = snapshot;
  if (!online) return 'Keine aktuellen Daten';
  if (!c.master_enabled) return 'Hauptfreigabe aus';
  if (c.pending_job?.type === 'pump_run_on') return 'Pumpennachlauf aktiv';
  if (!snapshot.pump_scheduled) return c.pump_mode === 'Aus' ? 'Pumpe ausgeschaltet' : 'Außerhalb der Pumpenzeit';
  if (snapshot.pre_stop) return 'Pumpenstopp steht bevor';
  if (c.pending_job) return 'Chlor-Neustart läuft';
  if (state('pump-switch')?.state !== 'on') return 'Warte auf Pumpenstart';
  if (c.pump_mode === 'Nachtbaden') return 'Nachtbaden · Heizung ohne PV-Limit';
  if (c.heater_mode === 'Aus') return 'Heizung ausgeschaltet';
  if (c.heater_mode === 'Ein') return e.priority ? 'Manuell · Batterieschutz aus' : 'Manuell · ohne PV-Limit';
  if (e.blocked) return 'Batterieschutz · ' + power(e.discharge_w) + ' Entladung';
  if (e.available_w == null) return e.priority && e.discharge_w == null ? 'Batteriesignal fehlt' : 'Leistungsdaten fehlen';
  if (c.pv_below_since) return 'PV-Stopp wird geprüft';
  if (c.pv_above_since) return 'PV-Start wird geprüft';
  if (snapshot.heater_active) return 'PV-Betrieb · ' + power(e.available_w) + ' verfügbar';
  return 'PV-Freigabe · ' + power(Math.max(0, e.available_w)) + ' von ' + power(e.limits.start_w);
}

function renderControls() {
  const {controller: c, features, thresholds: t, entities, weather_recommendation: weather} = snapshot;
  all('[data-heat]').forEach(node => { node.hidden = !features.heat_pump_control; });
  all('[data-weather]').forEach(node => { node.hidden = !features.weather_control; });
  all('[data-ambient]').forEach(node => { node.hidden = !entities.heater_ambient; });
  const locked = !online || sending;
  const pumpLocked = locked || !c.master_enabled;
  const heatLocked = pumpLocked || c.pump_mode === 'Aus' || !entities.heater_climate;
  const night = c.pump_mode === 'Nachtbaden';
  $('master').disabled = locked;
  $('master').setAttribute('aria-checked', c.master_enabled);
  all('[data-pump]').forEach(button => {
    button.setAttribute('aria-pressed', button.dataset.pump === c.pump_mode);
    button.disabled = pumpLocked;
  });
  $('restart').disabled = pumpLocked || !snapshot.pump_scheduled || snapshot.pre_stop || !!c.pending_job || state('pump-switch')?.state !== 'on';
  const automatic = c.weather_mode === 'Automatik';
  $('weather').setAttribute('aria-checked', automatic);
  $('weather').disabled = pumpLocked || (!automatic && weather.category === 'unknown');
  text('forecast', weather.category === 'unknown' ? 'Keine Vorhersage' :
    (automatic ? 'Aktiv: ' : 'Empfehlung: ') + weather.pump_mode);
  text('pump-info', pumpInfo());
  if (!features.heat_pump_control) return;
  all('[data-heat-mode]').forEach(button => {
    button.setAttribute('aria-pressed', button.dataset.heatMode === (night ? 'Ein' : c.heater_mode));
    button.disabled = heatLocked || night;
  });
  text('heat-info', night ? 'Nachtbaden' : power(watts('heater-power')));
  text('reason', heatReason());
  $('start-row').hidden = !entities.heater_operation_mode;
  select.disabled = heatLocked;
  const options = snapshot.heater_start_modes;
  if (JSON.stringify(options) !== select.dataset.options) {
    select.replaceChildren(...options.map(mode => new Option(mode, mode)));
    select.dataset.options = JSON.stringify(options);
  }
  if (select.value !== c.heater_start_mode) select.value = c.heater_start_mode;
  $('temperature').hidden = !entities.heater_climate?.startsWith('climate.');
  slider.disabled = heatLocked;
  if (heatLocked) sliding = false;
  if (!sliding) {
    slider.min = t.heater_temp_min;
    slider.max = t.heater_temp_max;
    slider.value = c.heater_target_temp;
    previewTemperature();
  }
}

function previewTemperature() {
  const value = Number(slider.value);
  const fraction = (value - slider.min) / (slider.max - slider.min);
  slider.style.setProperty('--fill', fraction * 100 + '%');
  text('target', temp(value));
  slider.setAttribute('aria-valuetext', temp(value));
  $('minus').disabled = slider.disabled || value <= Number(slider.min);
  $('plus').disabled = slider.disabled || value >= Number(slider.max);
}

let logKey;
function renderHistory() {
  const {controller: c, next_event: task, now} = snapshot;
  let next = 'Keine Aufgabe geplant';
  if (task) {
    const date = new Date(task.at * 1000);
    const today = new Date(now * 1000);
    const day = date.toDateString() === today.toDateString() ? 'heute' : 'morgen';
    const remaining = Math.ceil(task.at - now);
    const time = remaining <= 0 ? 'jetzt' : remaining < 300 ? 'in ' + remaining + ' s' : day + ', ' + clock(task.at) + ' Uhr';
    next = task.title + ' · ' + time;
  }
  text('next', next);
  text('event', next);
  const key = JSON.stringify(c.command_log);
  if (logKey === key) return;
  logKey = key;
  $('log').replaceChildren(...c.command_log.map(entry => {
    const row = document.createElement('li');
    const time = document.createElement('time');
    const title = document.createElement('div');
    const detail = document.createElement('small');
    time.textContent = entry.ts ? new Date(entry.ts * 1000).toLocaleString('de-AT', {
      day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit'
    }) : entry.time;
    title.textContent = entry.title;
    detail.textContent = entry.detail;
    title.append(detail);
    row.append(time, title);
    return row;
  }));
}

function render() {
  $('connection').dataset.on = String(online);
  text('connection', online ? 'Verbunden' : 'Offline');
  let message = '';
  if (!online) message = 'Keine Verbindung zu Home Assistant. Angezeigte Werte können veraltet sein.';
  else if (!['on', 'off'].includes(state('pump-switch')?.state)) message = 'Pumpenschalter nicht erreichbar.';
  else if (snapshot.last_error) message = 'Home Assistant meldet einen Fehler. Geräte und Entitäten prüfen.';
  else if (!snapshot.controller.master_enabled) message = 'Hauptfreigabe aus. Die Steuerung ist gesperrt.';
  $('notice').hidden = !message;
  text('notice', message);
  if (!snapshot) return;
  renderReadings();
  renderControls();
  renderHistory();
}

// Relative URLs keep every request inside the current HA Ingress mount.
const api = 'api/openpool/';
let stream;
let received = 0;
let refreshing = false;
function accept(data) {
  if (!data?.controller || !data.energy) throw new Error('Ungültige Antwort von OpenPool.');
  if (document.hidden) return;
  if (snapshot && data.now < snapshot.now && Date.now() - received < 10000) return;
  received = Date.now();
  snapshot = data;
  online = data.connected;
  render();
}

async function request(path, action) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(api + path, {
      method: action ? 'POST' : 'GET', cache: 'no-store', signal: controller.signal,
      headers: {'Content-Type': 'application/json'}, body: action ? JSON.stringify(action) : undefined
    });
    if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('OpenPool nicht erreichbar.');
    const data = await response.json();
    if (!response.ok) throw new Error(response.status === 400 ? data.error : 'Home Assistant hat den Befehl nicht bestätigt.');
    return data;
  } finally { clearTimeout(timeout); }
}

async function refresh() {
  if (refreshing || sending || document.hidden) return;
  refreshing = true;
  try {
    const data = await request('state');
    if (!sending && !document.hidden) accept(data);
  } catch {
    online = false;
    render();
  } finally { refreshing = false; }
}

function connect() {
  stream?.close();
  if (document.hidden) return;
  refresh();
  if (!window.EventSource) return;
  stream = new EventSource(api + 'events');
  stream.onmessage = event => {
    if (sending || document.hidden || event.target !== stream) return;
    try { accept(JSON.parse(event.data)); } catch { refresh(); }
  };
  stream.onerror = () => refresh();
}

async function send(action) {
  if (sending || !online) return;
  sending = true;
  $('error').hidden = true;
  renderControls();
  try {
    const data = await request('action', action);
    sending = false;
    accept(data);
    renderControls();
  } catch (error) {
    sending = false;
    $('error').firstElementChild.textContent = error.name === 'AbortError' ? 'Keine Bestätigung erhalten.' : error.message;
    $('error').hidden = false;
    renderControls();
    refresh();
  }
}

function confirmAction(title, detail, label, action) {
  const dialog = $('confirm');
  text('confirm-title', title);
  text('confirm-detail', detail);
  text('confirm-yes', label);
  dialog.returnValue = 'cancel';
  dialog.onclose = () => {
    if (dialog.returnValue === 'yes') send(action);
  };
  dialog.showModal();
}

$('error').lastElementChild.onclick = () => { $('error').hidden = true; };
$('master').onclick = () => {
  const action = {type:'master', enabled: !snapshot.controller.master_enabled};
  if (action.enabled) send(action);
  else confirmAction('Hauptfreigabe ausschalten?', 'Alle aktiven Geräte werden sofort abgeschaltet.', 'Ausschalten', action);
};
$('weather').onclick = () => send({type:'weather_mode', mode: snapshot.controller.weather_mode === 'Automatik' ? 'Empfehlung' : 'Automatik'});
$('restart').onclick = () => confirmAction('Chlorsystem neu starten?',
  'Die Pumpe wird für ' + snapshot.restart_pulses[0].duration_s + ' Sekunden ausgeschaltet.', 'Neu starten', {type:'restart_pulse'});
all('[data-pump]').forEach(button => button.onclick = () => {
  const mode = button.dataset.pump;
  if (mode === snapshot.controller.pump_mode && snapshot.controller.weather_mode !== 'Automatik') return;
  const action = {type:'pump_mode', mode};
  if (mode === 'Nachtbaden' && snapshot.features.heat_pump_control) {
    confirmAction('Nachtbaden starten?', 'Pumpe und Heizung laufen bis zu ' +
      duration(snapshot.profiles.night_swim_duration_minutes * 60) + ' unabhängig von PV und Batterie.', 'Starten', action);
  } else send(action);
});
all('[data-heat-mode]').forEach(button => button.onclick = () => {
  const mode = button.dataset.heatMode;
  if (mode !== snapshot.controller.heater_mode) send({type:'heater_mode', mode});
});
select.onchange = () => send({type:'heater_start_mode', mode:select.value});
slider.oninput = () => { sliding = true; previewTemperature(); };
slider.onchange = () => {
  sliding = false;
  send({type:'target_temp', value:Number(slider.value)});
};
slider.onpointercancel = () => { sliding = false; renderControls(); };
$('minus').onclick = () => { slider.stepDown(); slider.onchange(); };
$('plus').onclick = () => { slider.stepUp(); slider.onchange(); };

document.addEventListener('visibilitychange', () => {
  sliding = false;
  if (document.hidden) {
    stream?.close();
    received = 0;
    online = false;
    $('confirm').close('cancel');
    render();
  } else connect();
});
window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
window.addEventListener('online', connect);
window.addEventListener('offline', () => { online = false; render(); });
setInterval(() => {
  if (document.hidden || sending) return;
  const age = Date.now() - received;
  if (age > Math.max(10000, 3000 * (snapshot?.poll_interval_s || 1)) && online) {
    online = false;
    render();
  }
  if (age > Math.max(3000, 1500 * (snapshot?.poll_interval_s || 1))) refresh();
}, 2000);
connect();
